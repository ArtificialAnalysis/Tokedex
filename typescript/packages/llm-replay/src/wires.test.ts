import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, vi } from "vitest";

import { reassembleStream } from "./reassemble.js";
import { startMockProxy } from "./server.js";
import { synthesizeStream } from "./sse.js";
import { matchProviderWire, PROVIDER_WIRES } from "./wires.js";

// xAI shares OpenAI's Chat and Responses paths, and Fireworks OpenAI's Chat
// wire. Only the upstream-host tag a lane adds tells them apart.

const provider = (path: string, upstreamHost?: string) =>
  matchProviderWire(new URL(path, "http://localhost"), upstreamHost)?.entry.provider;

test("a tagged upstream host selects that host's wire, and only that host's", () => {
  assert.equal(provider("/v1/responses", "api.x.ai"), "xai");
  assert.equal(provider("/v1/chat/completions", "api.openai.com"), "openai");
  assert.equal(provider("/inference/v1/chat/completions", "api.fireworks.ai"), "fireworks");
  assert.equal(provider("/v1/responses", "api.openai.com"), "openai");
  assert.equal(provider("/v1/messages", "api.anthropic.com"), "anthropic");
  assert.equal(provider("/v1/chat/completions", "api.x.ai"), "xai");
  assert.equal(provider("/v1/chat/completions", "api.fireworks.ai"), undefined, "Fireworks is served under /inference");
  assert.equal(provider("/v1/chat/completions", "evil.example.test"), undefined, "an unknown host matches nothing");
});

test("an untagged path keeps path-only matching, so OpenAI's paths stay OpenAI's", () => {
  assert.equal(provider("/v1/chat/completions"), "openai");
  assert.equal(provider("/v1/responses"), "openai");
  assert.equal(provider("/inference/v1/chat/completions"), "fireworks");
  assert.equal(provider("/v1/messages"), "anthropic");
});

test("MiniMax's Messages wire is its own host's, with Anthropic's header forwarding", () => {
  assert.equal(provider("/anthropic/v1/messages", "api.minimax.io"), "minimax");
  assert.equal(provider("/anthropic/v1/messages"), "minimax");
  assert.equal(provider("/v1/messages", "api.minimax.io"), undefined, "MiniMax is served under /anthropic");
  const entry = matchProviderWire(new URL("/anthropic/v1/messages", "http://localhost"), "api.minimax.io")!.entry;
  assert.equal(entry.credential, "MINIMAX_API_KEY");
  assert.equal(entry.wire, "messages");
  assert.deepEqual(entry.authHeaders("fixture-minimax-key", { "anthropic-version": "2023-06-01", "anthropic-beta": "fixture-beta", authorization: "Bearer dropped" }),
    { "x-api-key": "fixture-minimax-key", "anthropic-version": "2023-06-01", "anthropic-beta": "fixture-beta" });
  assert.equal(entry.placeholderPresented({ "x-api-key": "local-provider-stub" }), true);
  assert.equal(entry.credentialLike({ "x-api-key": "local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ "x-api-key": "fixture-credential-shaped-value-0123456789" }), true);
});

test("Z.ai's Messages wire sends the key as a bearer only, and guards a bearer-shaped credential", () => {
  assert.equal(provider("/api/anthropic/v1/messages", "api.z.ai"), "zai");
  assert.equal(provider("/v1/messages", "api.z.ai"), undefined, "Z.ai is served under /api/anthropic");
  const entry = matchProviderWire(new URL("/api/anthropic/v1/messages", "http://localhost"), "api.z.ai")!.entry;
  assert.equal(entry.credential, "ZAI_API_KEY");
  assert.equal(entry.wire, "messages");
  assert.deepEqual(entry.authHeaders("fixture-zai-key", { "anthropic-version": "2023-06-01", "x-api-key": "dropped", authorization: "Bearer dropped" }),
    { authorization: "Bearer fixture-zai-key", "anthropic-version": "2023-06-01" });
  assert.equal(entry.placeholderPresented({ authorization: "Bearer local-provider-stub" }), true);
  assert.equal(entry.placeholderPresented({ "x-api-key": "local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "Bearer local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "Bearer fixture-credential-shaped-value-0123456789" }), true);
});

test("Meta's Messages wire is its own host's, sent a bearer key only, while an untagged /v1/messages stays Anthropic's", () => {
  assert.equal(provider("/v1/messages", "api.meta.ai"), "meta");
  assert.equal(provider("/v1/messages"), "anthropic");
  const entry = matchProviderWire(new URL("/v1/messages", "http://localhost"), "api.meta.ai")!.entry;
  assert.equal(entry.credential, "META_API_KEY");
  assert.equal(entry.wire, "messages");
  assert.deepEqual(entry.authHeaders("fixture-meta-key", { "anthropic-version": "2023-06-01", "x-api-key": "dropped", authorization: "Bearer dropped" }),
    { authorization: "Bearer fixture-meta-key", "anthropic-version": "2023-06-01" });
  assert.equal(entry.credentialLike({ authorization: "Bearer local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "Bearer fixture-credential-shaped-value-0123456789" }), true);
});

test("the Foundry Messages recorder seed requires a resolved runtime wire and preserves x-api-key", () => {
  const entry = PROVIDER_WIRES.find((wire) => wire.provider === "azure")!;
  assert.equal(entry.wire, "messages");
  assert.equal(entry.credential, "AZURE_API_KEY");
  assert.ok(entry.upstreamBase.includes("{resource}"));
  assert.equal(provider("/anthropic/v1/messages", "synthetic-resource.services.ai.azure.com"), undefined);
  assert.deepEqual(entry.authHeaders("synthetic-key-not-a-credential", { "anthropic-version": "2023-06-01", authorization: "Bearer dropped" }),
    { "x-api-key": "synthetic-key-not-a-credential", "anthropic-version": "2023-06-01" });
  assert.equal(entry.placeholderPresented({ "x-api-key": "local-provider-stub" }), true);
  assert.equal(entry.credentialLike({ "x-api-key": "local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ "x-api-key": "short-synthetic-key" }), true);
});

test("the Bedrock Mantle wire replays by its resolved region's host and records by re-signing for bedrock-mantle", async () => {
  const entry = PROVIDER_WIRES.find((wire) => wire.provider === "amazon-bedrock" && wire.wire === "chat-completions")!;
  assert.equal(entry.credential, "AWS_BEDROCK_SECRET_ACCESS_KEY");
  assert.ok(new URL(entry.upstreamBase).host.includes("region"));
  assert.notEqual(entry.match(new URL("https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions")), undefined);
  assert.equal(provider("/v1/chat/completions"), "openai", "an untagged Chat path stays OpenAI's");
  const placeholder = "AWS4-HMAC-SHA256 Credential=AKIDLOCALREPLAYSTUB/20260102/us-east-1/bedrock-mantle/aws4_request, SignedHeaders=host, Signature=00";
  assert.equal(entry.placeholderPresented({ authorization: placeholder }), true);
  assert.equal(entry.credentialLike({ authorization: placeholder }), false);
  assert.equal(entry.placeholderPresented({ authorization: "Bearer local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260102/us-east-1/bedrock-mantle/aws4_request" }), true);
  assert.equal(entry.credentialLike({ "x-amz-security-token": "fixture-token" }), true);
  assert.throws(() => entry.authHeaders("fixture-key", {}), /use signUpstream/u);
  const signed = await entry.signUpstream!(
    { method: "POST", url: "https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions", headers: { "content-type": "application/json" }, body: "{}" },
    { AWS_BEDROCK_SECRET_ACCESS_KEY: "fixture-recorder-secret", AWS_BEDROCK_ACCESS_KEY_ID: "AKIDRECORDERFIXTURE" },
    () => undefined,
  );
  assert.match(signed.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDRECORDERFIXTURE\/\d{8}\/us-east-1\/bedrock-mantle\/aws4_request, /u);
});

test("the Bedrock Runtime OpenAI wires replay under the origin's /openai segment and record by re-signing for bedrock", async () => {
  for (const [wire, path] of [["chat-completions", "/openai/v1/chat/completions"], ["responses", "/openai/v1/responses"]] as const) {
    const entry = PROVIDER_WIRES.find((candidate) => candidate.provider === "amazon-bedrock" && candidate.wire === wire
      && candidate.match(new URL(`https://bedrock-runtime.us-east-1.amazonaws.com${path}`)) !== undefined)!;
    assert.ok(entry, wire);
    assert.equal(entry.credential, "AWS_BEDROCK_SECRET_ACCESS_KEY");
    assert.equal(entry.match(new URL(`https://bedrock-runtime.us-east-1.amazonaws.com${path.replace("/openai", "")}`)), undefined);
    assert.throws(() => entry.authHeaders("fixture-key", {}), /use signUpstream/u);
    const signed = await entry.signUpstream!(
      { method: "POST", url: `https://bedrock-runtime.us-east-1.amazonaws.com${path}`, headers: { "content-type": "application/json" }, body: "{}" },
      { AWS_BEDROCK_SECRET_ACCESS_KEY: "fixture-recorder-secret", AWS_BEDROCK_ACCESS_KEY_ID: "AKIDRECORDERFIXTURE" },
      () => undefined,
    );
    assert.match(signed.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDRECORDERFIXTURE\/\d{8}\/us-east-1\/bedrock\/aws4_request, /u);
  }
});

test("the Snowflake wire replays by its resolved account's host and refuses to record a signed request", () => {
  const entry = PROVIDER_WIRES.find((wire) => wire.provider === "snowflake")!;
  assert.equal(entry.wire, "chat-completions");
  assert.equal(entry.credential, "SNOWFLAKE_PRIVATE_KEY");
  assert.ok(new URL(entry.upstreamBase).host.includes("account"));
  assert.notEqual(entry.match(new URL("https://fixture-account.snowflakecomputing.com/api/v2/cortex/v1/chat/completions")), undefined);
  assert.equal(entry.match(new URL("https://fixture-account.snowflakecomputing.com/api/v2/cortex/v1/responses")), undefined);
  assert.equal(entry.placeholderPresented({ authorization: "Bearer local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "Bearer fixture.signed.jwt" }), true);
  assert.equal(entry.credentialLike({ "x-snowflake-authorization-token-type": "KEYPAIR_JWT" }), true);
  assert.equal(entry.credentialLike({ authorization: "Bearer local-provider-stub" }), false);
  assert.throws(() => entry.authHeaders("fixture-key", {}), /recording it is not supported/u);
});

test("the Databricks wire keeps its workspace instance name templated and serves Chat under /ai-gateway/mlflow/v1 with a bearer key", () => {
  const entry = PROVIDER_WIRES.find((wire) => wire.provider === "databricks")!;
  assert.equal(entry.wire, "chat-completions");
  assert.equal(entry.credential, "DATABRICKS_API_KEY");
  assert.ok(new URL(entry.upstreamBase).host.includes("instance"));
  assert.notEqual(entry.match(new URL("https://fixture-workspace.cloud.databricks.com/ai-gateway/mlflow/v1/chat/completions")), undefined);
  assert.equal(entry.match(new URL("https://fixture-workspace.cloud.databricks.com/serving-endpoints/fixture-endpoint/invocations")), undefined);
  assert.deepEqual(entry.authHeaders("fixture-databricks-token-0123456789", {}), { authorization: "Bearer fixture-databricks-token-0123456789" });
  assert.equal(entry.credentialLike({ authorization: "Bearer local-provider-stub" }), false);
  const messages = PROVIDER_WIRES.find((wire) => wire.provider === "databricks" && wire.wire === "messages")!;
  assert.ok(new URL(messages.upstreamBase).host.includes("instance"));
  assert.notEqual(messages.match(new URL("https://fixture-workspace.cloud.databricks.com/ai-gateway/anthropic/v1/messages")), undefined);
  assert.equal(messages.match(new URL("https://fixture-workspace.cloud.databricks.com/ai-gateway/mlflow/v1/chat/completions")), undefined);
});

const PEM = (der: ArrayBuffer) => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(der).toString("base64")}\n-----END PRIVATE KEY-----\n`;

test("the Vertex wire matches its global address's template path and records by exchanging the recorder's service-account key", async () => {
  const entry = PROVIDER_WIRES.find((wire) => wire.provider === "vertex")!;
  assert.equal(entry.wire, "generate-content");
  assert.equal(entry.credential, "VERTEX_SERVICE_ACCOUNT_JSON");
  assert.equal(entry.upstreamBase, "https://aiplatform.googleapis.com");
  // The compiled recorder turns the resolved project back into its template before matching.
  const model = "https://aiplatform.googleapis.com/v1/projects/%7Bproject%7D/locations/global/publishers/google/models/fixture-model";
  assert.deepEqual(entry.match(new URL(`${model}:generateContent`)), { model: "fixture-model", streaming: false });
  assert.deepEqual(entry.match(new URL(`${model}:streamGenerateContent?alt=sse`)), { model: "fixture-model", streaming: true });
  assert.equal(entry.match(new URL(model.replace("/global/", "/north-east1/") + ":generateContent")), undefined, "only the global address is reviewed");
  assert.equal(provider("/v1beta/models/fixture-model:generateContent"), "google", "a Gemini API path stays Google's");
  assert.equal(entry.placeholderPresented({ authorization: "Bearer local-provider-stub" }), true);
  assert.equal(entry.credentialLike({ authorization: "Bearer local-provider-stub" }), false);
  assert.equal(entry.credentialLike({ authorization: "Bearer fixture-access-token" }), true);
  assert.equal(entry.credentialLike({ "x-goog-api-key": "fixture-gemini-key" }), true);
  assert.throws(() => entry.authHeaders("fixture-key", {}), /use signUpstream/u);
  // A service-account key generated per run; the token endpoint is a stand-in, so nothing leaves the process.
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pem = PEM(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const account = JSON.stringify({ type: "service_account", project_id: "fixture-project", private_key_id: "fixture-key-id", private_key: pem, client_email: "fixture-recorder@fixture-project.iam.gserviceaccount.example", token_uri: "https://token.example.invalid/ignored" });
  const exchanges: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    exchanges.push(String(input));
    return Response.json({ access_token: "fixture-recorder-access-token", token_type: "Bearer", expires_in: 3600 });
  });
  try {
    const sensitive: string[] = [];
    const authorized = await entry.signUpstream!(
      { method: "POST", url: `${model.replace("%7Bproject%7D", "fixture-project")}:generateContent`, headers: { "content-type": "application/json" }, body: "{}" },
      { VERTEX_SERVICE_ACCOUNT_JSON: account },
      (...values) => { sensitive.push(...values); },
    );
    assert.deepEqual(exchanges, ["https://oauth2.googleapis.com/token"]);
    assert.deepEqual(authorized, { "content-type": "application/json", authorization: "Bearer fixture-recorder-access-token" });
    assert.ok(sensitive.includes("fixture-recorder-access-token"), "the issued token is scrubbed from every recorded surface");
  } finally {
    vi.unstubAllGlobals();
  }
});

const COMPLETION = {
  id: "chatcmpl-host",
  object: "chat.completion",
  created: 1,
  model: "host-model",
  choices: [{ index: 0, message: { role: "assistant", content: "Hi", refusal: null }, finish_reason: "stop", logprobs: null }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

test("a tagged request replays the fixture recorded for its own host", async () => {
  const fixture = (host: string, wire = "chat-completions") => ({
    schema: "test", provider: host, wire, key: "only",
    responses: { "host-model": { status: 200, body: { ...COMPLETION, id: `from-${host}` } } },
  });
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: {
      "openai/chat-completions/only": fixture("openai"),
      "xai/chat-completions/only": fixture("xai"),
      "xai/responses/only": fixture("xai", "responses"),
      "openai/responses/only": fixture("openai", "responses"),
      "fireworks/chat-completions/only": fixture("fireworks"),
    },
    classify: () => "only",
    serve: ({ fixture: served }) => served.responses["host-model"],
  });
  try {
    for (const [path, expected] of [
      ["/_upstream/api.x.ai/v1/chat/completions", "from-xai"],
      ["/_upstream/api.x.ai/v1/responses", "from-xai"],
      ["/_deployment/xai-grok-b/_upstream/api.x.ai/v1/responses", "from-xai"],
      ["/v1/responses", "from-openai"],
      ["/_upstream/api.fireworks.ai/inference/v1/chat/completions", "from-fireworks"],
      ["/_upstream/api.openai.com/v1/chat/completions", "from-openai"],
      ["/v1/chat/completions", "from-openai"],
    ] as const) {
      const response = await fetch(`${proxy.origin}${path}`, { method: "POST", body: JSON.stringify({ model: "host-model" }) });
      assert.equal(response.status, 200, path);
      assert.equal(((await response.json()) as { id: string }).id, expected, path);
    }
    const foreign = await fetch(`${proxy.origin}/_upstream/evil.example.test/v1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(foreign.status, 404);
  } finally {
    await proxy.close();
  }
});

test("record mode forwards a tagged request to its host's reviewed upstream, untagged, with the real key swapped in", async () => {
  const seen: { url: string; authorization: string | undefined }[] = [];
  const upstream = createServer((request, response) => {
    seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(COMPLETION));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address !== null && typeof address === "object");
  const rows: unknown[] = [];
  const proxy = await startMockProxy({
    mode: "record",
    recordingPath: "recording.jsonl",
    credentials: { XAI_API_KEY: "xai-real-key", FIREWORKS_API_KEY: "fw_real_key" },
    upstreamBases: { xai: `http://127.0.0.1:${address.port}`, fireworks: `http://127.0.0.1:${address.port}` },
    appendRecording: async (_path, row) => { rows.push(row); },
    classify: () => "only",
    serve: () => undefined,
  });
  try {
    for (const path of ["/_upstream/api.x.ai/v1/responses", "/_upstream/api.fireworks.ai/inference/v1/chat/completions"]) {
      const response = await fetch(`${proxy.origin}${path}`, {
        method: "POST",
        headers: { authorization: "Bearer local-provider-stub", "content-type": "application/json" },
        body: JSON.stringify({ model: "host-model" }),
      });
      assert.equal(response.status, 200, path);
      await response.text();
    }
    assert.deepEqual(seen, [
      { url: "/v1/responses", authorization: "Bearer xai-real-key" },
      { url: "/inference/v1/chat/completions", authorization: "Bearer fw_real_key" },
    ]);
    const refused = await fetch(`${proxy.origin}/_upstream/api.x.ai/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer xai-leaked-key" },
      body: JSON.stringify({ model: "host-model" }),
    });
    assert.equal(refused.status, 500, "a real-looking key at the proxy is never forwarded");
    assert.equal(seen.length, 2);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("a Chat Completions stream keeps reasoning under the name the host used", () => {
  for (const carrier of ["reasoning", "reasoning_content"] as const) {
    const completion = {
      ...COMPLETION,
      choices: [{ index: 0, message: { role: "assistant", content: "Hi", refusal: null, [carrier]: "Greet them." }, finish_reason: "stop", logprobs: null }],
    };
    const stream = synthesizeStream("chat-completions", completion);
    assert.match(stream, new RegExp(`"${carrier}":"Greet them\\."`, "u"));
    assert.deepEqual(reassembleStream("chat-completions", stream), completion, carrier);
  }
});

test("Alibaba's Messages wire is its own host's under /apps/anthropic, sent a bearer key only, beside its Chat wire", () => {
  const host = "dashscope-intl.aliyuncs.com";
  assert.equal(provider("/apps/anthropic/v1/messages", host), "alibaba");
  const entry = matchProviderWire(new URL("/apps/anthropic/v1/messages", "http://localhost"), host)!.entry;
  assert.equal(entry.credential, "DASHSCOPE_API_KEY");
  assert.equal(entry.wire, "messages");
  assert.deepEqual(entry.authHeaders("fixture-alibaba-key", { "anthropic-version": "2023-06-01", "x-api-key": "dropped", authorization: "Bearer dropped" }),
    { authorization: "Bearer fixture-alibaba-key", "anthropic-version": "2023-06-01" });
  assert.equal(matchProviderWire(new URL("/compatible-mode/v1/chat/completions", "http://localhost"), host)!.entry.wire, "chat-completions");
});
