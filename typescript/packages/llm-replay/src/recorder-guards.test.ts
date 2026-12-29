import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished, test, vi } from "vitest";

import type { JsonRecord } from "./json.js";
import { awsEventStreamToSse, sseToAwsEventStream, awsEventStreamToConverse, converseToAwsEventStream } from "./aws-event-stream.js";
import { startMockProxy, type MockProxyOptions } from "./server.js";
import { synthesizeStream } from "./sse.js";
import { createRequestAuthorizerRegistry } from "@tokedex/core/provider-utils";
import { BEDROCK_MESSAGES_HOST } from "@tokedex/provider-configuration/messages-hosts";
import { BEDROCK_CONVERSE_HOST } from "@tokedex/provider-configuration/bedrock-hosts";
import { LOCAL_PLACEHOLDER_ACCESS_KEY_ID, PROVIDER_WIRES, matchProviderWire, type ProviderWireEntry } from "./wires.js";

const body = { model: "synthetic-model", input: "READY" };
const path = "/_upstream/api.openai.com/v1/responses?synthetic=1";
const hostile =
  "synthetic-secret https://user:password@private.invalid/path?key=secret";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function upstreamServer(listener: RequestListener) {
  const server = createServer(listener);
  let connections = 0;
  server.on("connection", () => {
    connections++;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    connectionCount: () => connections,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function recorder(overrides: Partial<MockProxyOptions> = {}) {
  return startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    recordingPath: "/dev/null",
    classify: () => "only",
    serve: () => undefined,
    appendRecording: async () => undefined,
    ...overrides,
  });
}

function post(origin: string, signal = AbortSignal.timeout(2000)) {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: { authorization: "Bearer local-provider-stub" },
    body: JSON.stringify(body),
    signal,
  });
}

test("beforeForward refuses safely before spend and upstream, and passes exact coordinates", async () => {
  let connections = 0;
  let reserved = 0;
  const upstream = await upstreamServer((request, response) => {
    connections++;
    request.resume();
    response.end("{}");
  });
  try {
    for (const code of [
      "assigned-parameters-changed",
      "coordinates-changed",
      "",
      "A",
      "a\n",
      "a".repeat(65),
      hostile,
      undefined,
    ]) {
      const seen: unknown[] = [];
      const proxy = await recorder({
        upstreamBases: { openai: upstream.origin },
        beforeForward: (exchange) => {
          seen.push(exchange);
          if (code === undefined) throw new Error(hostile);
          return { refuse: code };
        },
        spend: {
          reserve: async () => {
            reserved++;
            return { refused: "unexpected" };
          },
        },
      });
      try {
        const response = await post(proxy.origin);
        const expected =
          code === "assigned-parameters-changed" ||
          code === "coordinates-changed"
            ? code
            : "before-forward-error";
        assert.equal(response.status, 500);
        assert.equal(response.headers.get("x-tokedex-recorder-refusal"), expected);
        assert.deepEqual(await response.json(), {
          error: {
            code: "mock_provider_error",
            message: expected,
            type: "server_error",
          },
        });
        assert.deepEqual(proxy.takeRecordRefusals(), [expected]);
        assert.deepEqual(proxy.takeRecordRefusals(), []);
        assert.deepEqual(seen, [
          {
            provider: "openai",
            wire: "responses",
            requestModel: body.model,
            host: "api.openai.com",
            path: "/v1/responses",
            body,
          },
        ]);
        assert.equal(reserved, 0);
        assert.equal(connections, 0);
        assert.equal(upstream.connectionCount(), 0);
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await upstream.close();
  }
});

test("missing requestModel is explicitly undefined and hostile spend refusal stays fixed", async () => {
  const upstream = await upstreamServer((_request, response) =>
    response.end("{}"),
  );
  let seen: unknown;
  const proxy = await recorder({
    upstreamBases: { openai: upstream.origin },
    beforeForward: (exchange) => {
      seen = exchange;
      return undefined;
    },
    spend: { reserve: async () => ({ refused: hostile }) },
  });
  try {
    const response = await fetch(`${proxy.origin}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer local-provider-stub" },
      body: JSON.stringify({ input: "READY" }),
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-tokedex-recorder-refusal"), "spend-stop");
    assert.deepEqual(await response.json(), {
      error: {
        code: "mock_provider_error",
        message: "spend-stop",
        type: "server_error",
      },
    });
    await proxy.drain();
    assert.deepEqual(proxy.takeRecordRefusals(), ["spend-stop"]);
    assert.deepEqual(proxy.takeRecordRefusals(), []);
    assert.equal(Object.hasOwn(seen as object, "requestModel"), true);
    assert.equal((seen as { requestModel: unknown }).requestModel, undefined);
    assert.equal(upstream.connectionCount(), 0);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("streaming body failures record one fixed code after headers without a new header", async () => {
  const upstream = await upstreamServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: {}\n\n");
  });
  const proxy = await recorder({
    upstreamBases: { openai: upstream.origin },
    upstreamTimeoutMs: 50,
  });
  try {
    const response = await fetch(`${proxy.origin}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer local-provider-stub" },
      body: JSON.stringify({ ...body, stream: true }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-tokedex-recorder-refusal"), null);
    await assert.rejects(response.text());
    await proxy.drain();
    assert.deepEqual(proxy.takeRecordRefusals(), ["recorder-deadline"]);
    assert.deepEqual(proxy.takeRecordRefusals(), []);
  } finally {
    await upstream.close();
    await proxy.close();
  }
});

test("beforeForward is ignored in replay mode", async () => {
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: {},
    classify: () => undefined,
    serve: () => undefined,
    beforeForward: () => {
      throw new Error("must not run");
    },
  });
  try {
    const response = await post(proxy.origin);
    assert.equal(response.status, 501);
    assert.equal(response.headers.get("x-tokedex-recorder-refusal"), null);
    assert.deepEqual(proxy.takeRecordRefusals(), []);
  } finally {
    await proxy.close();
  }
});

test(
  "record deadlines abort never-answering headers and bodies",
  async () => {
    for (const stall of ["headers", "body", "headers-settle", "body-settle"]) {
      const upstream = await upstreamServer((request, response) => {
        request.resume();
        if (stall.startsWith("body")) {
          response.writeHead(200);
          response.write("{");
        }
      });
      const settlements: unknown[] = [];
      const rows: JsonRecord[] = [];
      const proxy = await recorder({
        upstreamBases: { openai: upstream.origin },
        upstreamTimeoutMs: 50,
        appendRecording: async (_destination, row) => {
          rows.push(row);
        },
        spend: {
          reserve: async () => ({
            settle: async (...args) => {
              settlements.push(args);
              if (stall.endsWith("settle")) throw new Error(hostile);
            },
          }),
        },
      });
      try {
        const response = await post(proxy.origin, AbortSignal.timeout(500));
        assert.equal(response.status, stall.startsWith("headers") ? 502 : 500);
        assert.equal(
          response.headers.get("x-tokedex-recorder-refusal"),
          "recorder-deadline",
        );
        assert.equal(
          ((await response.json()) as { error: { message: string } }).error
            .message,
          stall.startsWith("headers")
            ? "upstream-transport-failure"
            : "recorder-exchange-failure",
        );
        await proxy.drain();
        assert.deepEqual(proxy.takeRecordRefusals(), ["recorder-deadline"]);
        assert.deepEqual(proxy.takeRecordRefusals(), []);
        assert.equal(settlements.length, 1);
        assert.deepEqual(rows, []);
      } finally {
        await upstream.close();
        await proxy.close();
      }
    }
  },
);

test("recording denies upstream redirects without contacting the redirect target", async () => {
  let followed = 0;
  const target = await upstreamServer((request, response) => {
    followed++;
    request.resume();
    response.end("{}");
  });
  const upstream = await upstreamServer((request, response) => {
    request.resume();
    response.writeHead(307, { location: target.origin });
    response.end("{}");
  });
  const rows: JsonRecord[] = [];
  const proxy = await recorder({
    upstreamBases: { openai: upstream.origin },
    appendRecording: async (_destination, row) => {
      rows.push(row);
    },
  });
  try {
    const response = await post(proxy.origin);
    assert.equal(response.status, 307);
    await response.text();
    await proxy.drain();
    assert.equal(followed, 0);
    assert.equal(rows[0]?.response_status, 307);
    assert.equal(rows[0]?.effective_upstream_origin, upstream.origin);
  } finally {
    await proxy.close();
    await upstream.close();
    await target.close();
  }
});

test("drain waits for an abandoned client's upstream exchange and serialized row", async () => {
  const entered = deferred();
  const release = deferred();
  const appending = deferred();
  const written = deferred();
  const upstream = await upstreamServer((request, response) => {
    request.resume();
    entered.resolve();
    void release.promise.then(() => response.end("{}"));
  });
  const rows: JsonRecord[] = [];
  const proxy = await recorder({
    upstreamBases: { openai: upstream.origin },
    appendRecording: async (_destination, row) => {
      appending.resolve();
      await written.promise;
      rows.push(row);
    },
  });
  try {
    const controller = new AbortController();
    const pending = post(proxy.origin, controller.signal);
    await entered.promise;
    controller.abort();
    await assert.rejects(pending);
    let drained = false;
    const drain = proxy.drain().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      drained,
      false,
      "must await upstream, not just the current recording chain",
    );
    release.resolve();
    await appending.promise;
    assert.equal(drained, false);
    written.resolve();
    await drain;
    assert.equal(rows.length, 1);
  } finally {
    release.resolve();
    written.resolve();
    await upstream.close();
    await proxy.close();
  }
});

test("append and settlement failures settle once and expose only fixed exchange text", async () => {
  const upstream = await upstreamServer((request, response) => {
    request.resume();
    response.end("{}");
  });
  try {
    for (const failure of ["append", "settle"]) {
      const settlements: unknown[] = [];
      const proxy = await recorder({
        upstreamBases: { openai: upstream.origin },
        appendRecording: async () => {
          if (failure === "append") throw new Error(hostile);
        },
        spend: {
          reserve: async () => ({
            settle: async (...args) => {
              settlements.push(args);
              if (failure === "settle") throw new Error(hostile);
            },
          }),
        },
      });
      try {
        const response = await post(proxy.origin);
        assert.equal(response.status, 500);
        assert.equal(
          ((await response.json()) as { error: { message: string } }).error
            .message,
          "recorder-exchange-failure",
        );
        await proxy.drain();
        assert.deepEqual(settlements, [[200, {}]]);
        assert.equal(
          response.headers.get("x-tokedex-recorder-refusal"),
          "recorder-exchange-failure",
        );
        assert.deepEqual(proxy.takeRecordRefusals(), [
          "recorder-exchange-failure",
        ]);
        assert.deepEqual(proxy.takeRecordRefusals(), []);
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await upstream.close();
  }
});

for (const failure of [
  "transport",
  "transport-settle",
  "body-cleanup",
  "settle",
  "append",
]) {
  test(`post-upstream latency preserves ${failure} classification`, async () => {
    const realFetch = globalThis.fetch;
    let signal: AbortSignal;
    const afterDeadline = async () => {
      if (!signal.aborted) await once(signal, "abort");
    };
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).startsWith("http://127.0.0.1"))
          return realFetch(input, init);
        assert.ok(init?.signal);
        signal = init.signal;
        if (failure.startsWith("transport")) throw new Error(hostile);
        const response = new Response("{}");
        if (failure === "body-cleanup") {
          response.text = async () => {
            throw new Error(hostile);
          };
        }
        return response;
      });
    const settlements: unknown[] = [];
    const proxy = await recorder({
      upstreamTimeoutMs: 25,
      appendRecording: async () => {
        if (failure === "append") {
          await afterDeadline();
          throw new Error(hostile);
        }
      },
      spend: {
        reserve: async () => ({
          settle: async (...args) => {
            settlements.push(args);
            if (failure !== "append") await afterDeadline();
            if (failure === "transport-settle" || failure === "settle")
              throw new Error(hostile);
          },
        }),
      },
    });
    try {
      const response = await post(proxy.origin);
      const code =
        failure === "transport"
          ? "upstream-transport-failure"
          : "recorder-exchange-failure";
      assert.equal(response.status, failure === "transport" ? 502 : 500);
      assert.equal(response.headers.get("x-tokedex-recorder-refusal"), code);
      assert.deepEqual(await response.json(), {
        error: {
          code: "mock_provider_error",
          message: code,
          type: "server_error",
        },
      });
      await proxy.drain();
      assert.deepEqual(settlements, [
        failure.startsWith("transport")
          ? [502, undefined]
          : [200, failure === "body-cleanup" ? undefined : {}],
      ]);
      assert.deepEqual(proxy.takeRecordRefusals(), [code]);
      assert.deepEqual(proxy.takeRecordRefusals(), []);
    } finally {
      await proxy.close();
    }
  });
}

test("controlled fetch boundary pins fixed transport text, late body check and selected origins", async () => {
  const realFetch = globalThis.fetch;
  let behavior = "transport";
  const calls: string[] = [];
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("127.0.0.1") && !url.includes("/selected/"))
        return realFetch(input, init);
      calls.push(url);
      if (behavior === "transport" || behavior === "transport-settle")
        throw new Error(hostile);
      const response = new Response("{}", {
        headers: { "content-type": "application/json" },
      });
      if (behavior === "body")
        response.text = async () => {
          throw new Error(hostile);
        };
      if (behavior === "late") {
        // Model an implementation whose body resolves after its fetch signal
        // expires, independently of native fetch's cancellation behavior.
        response.text = async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return "{}";
        };
      }
      return response;
    });
  for (const kind of [
    "transport",
    "transport-settle",
    "body",
    "late",
    "default",
    "override",
  ]) {
    behavior = kind;
    const rows: JsonRecord[] = [];
    const proxy = await recorder({
      upstreamTimeoutMs: 30,
      ...(kind === "override"
        ? { upstreamBases: { openai: "http://127.0.0.1:1234/selected/" } }
        : {}),
      appendRecording: async (_destination, row) => {
        rows.push(row);
      },
      ...(kind === "override" ? { beforeForward: () => undefined } : {}),
      ...(kind === "transport-settle"
        ? {
            spend: {
              reserve: async () => ({
                settle: async () => {
                  throw new Error(hostile);
                },
              }),
            },
          }
        : {}),
    });
    try {
      const response = await post(proxy.origin);
      const answer = (await response.json()) as { error?: { message: string } };
      await proxy.drain();
      if (["transport", "transport-settle", "body", "late"].includes(kind)) {
        assert.equal(response.status, kind === "transport" ? 502 : 500);
        assert.equal(
          answer.error?.message,
          kind === "transport"
            ? "upstream-transport-failure"
            : "recorder-exchange-failure",
        );
        assert.deepEqual(rows, []);
        const code =
          kind === "late"
            ? "recorder-deadline"
            : kind === "transport"
              ? "upstream-transport-failure"
              : "recorder-exchange-failure";
        assert.equal(response.headers.get("x-tokedex-recorder-refusal"), code);
        assert.deepEqual(proxy.takeRecordRefusals(), [code]);
        assert.deepEqual(proxy.takeRecordRefusals(), []);
      } else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-tokedex-recorder-refusal"), null);
        assert.deepEqual(proxy.takeRecordRefusals(), []);
        assert.equal(rows[0]?.path, "/v1/responses?synthetic=1");
        const expected =
          kind === "override"
            ? "http://127.0.0.1:1234"
            : new URL(
                matchProviderWire(
                  new URL("https://api.openai.com/v1/responses"),
                  "api.openai.com",
                )!.entry.upstreamBase,
              ).origin;
        assert.equal(rows[0]?.effective_upstream_origin, expected);
        assert.equal(new URL(calls.at(-1)!).origin, expected);
      }
    } finally {
      await proxy.close();
    }
  }
});

test("a SigV4 wire forwards only a placeholder-signed request, re-signed with the recorder's key for the bytes it sends", async () => {
  const realFetch = globalThis.fetch;
  const upstreamOrigin = "https://bedrock-runtime.us-east-1.amazonaws.com";
  const bedrock = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_MESSAGES_HOST.providerId && entry.wire === "messages")!;
  const [profile] = Object.values(BEDROCK_MESSAGES_HOST.authProfiles);
  const credentials = { [bedrock.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const forwarded: { url: string; headers: Record<string, string>; body: string }[] = [];
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("127.0.0.1")) return realFetch(input, init);
    forwarded.push({ url, headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  });
  const proxy = await recorder({ credentials, providerWires: [{ ...bedrock, upstreamBase: upstreamOrigin }] });
  const invoke = (keyId: string) => fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/global.fixture-model/invoke`, {
    method: "POST",
    headers: { authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
    body: JSON.stringify({ anthropic_version: "bedrock-2023-05-31", max_tokens: 8, messages: [] }),
  });
  try {
    assert.equal((await invoke(LOCAL_PLACEHOLDER_ACCESS_KEY_ID)).status, 200);
    assert.equal(forwarded.length, 1);
    const [sent] = forwarded;
    assert.equal(sent!.url, `${upstreamOrigin}/model/global.fixture-model/invoke`);
    assert.match(sent!.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDRECORDERFIXTURE\/\d{8}\/us-east-1\/bedrock\/aws4_request, /u);
    // The signature is the gateway authorizer's own, over the exact forwarded bytes at the signing time.
    const signedAt = sent!.headers["x-amz-date"]!.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z");
    const expected = await createRequestAuthorizerRegistry({ kinds: ["aws-sigv4"], now: () => Date.parse(signedAt) })
      .authorizer(profile!, { tenantId: "fixture", providerTenantId: "fixture", reference: bedrock.credential },
        { candidateId: "fixture", read: () => credentials[bedrock.credential]!, readCompanion: (name: string) => credentials[name] })(
        { method: "POST", url: sent!.url, headers: { "content-type": "application/json" }, body: sent!.body },
        { signal: AbortSignal.timeout(2000), registerSensitiveValues: () => undefined });
    assert.deepEqual(sent!.headers, expected);
    // A request signed with any other key id is a real signature: refused before any forward.
    assert.equal((await invoke("AKIDNOTTHEPLACEHOLDER")).status, 500);
    assert.equal(forwarded.length, 1);
  } finally {
    await proxy.close();
  }
});

test("a Converse request is its own SigV4 wire, re-signed for the runtime host with the recorder's key, and a real signature is refused", async () => {
  const realFetch = globalThis.fetch;
  const upstreamOrigin = "https://bedrock-runtime.us-east-1.amazonaws.com";
  const converse = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_CONVERSE_HOST.providerId && entry.wire === "converse")!;
  const [profile] = Object.values(BEDROCK_CONVERSE_HOST.authProfiles);
  assert.deepEqual(matchProviderWire(new URL(`${upstreamOrigin}/model/fixture.converse-model/converse`))?.entry, converse);
  // InvokeModel keeps its own wire on the shared host.
  assert.equal(matchProviderWire(new URL(`${upstreamOrigin}/model/fixture.converse-model/invoke`))?.entry.wire, "messages");
  assert.equal(converse.match(new URL(`${upstreamOrigin}/model/fixture.converse-model/converse-stream`))?.streaming, true);
  const credentials = { [converse.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const forwarded: { url: string; headers: Record<string, string>; body: string }[] = [];
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("127.0.0.1")) return realFetch(input, init);
    forwarded.push({ url, headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  });
  const proxy = await recorder({ credentials, providerWires: [{ ...converse, upstreamBase: upstreamOrigin }] });
  const send = (keyId: string) => fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/fixture.converse-model/converse`, {
    method: "POST",
    headers: { authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ text: "READY" }] }], inferenceConfig: { maxTokens: 8 } }),
  });
  try {
    assert.equal((await send(LOCAL_PLACEHOLDER_ACCESS_KEY_ID)).status, 200);
    assert.equal(forwarded.length, 1);
    const [sent] = forwarded;
    assert.equal(sent!.url, `${upstreamOrigin}/model/fixture.converse-model/converse`);
    const signedAt = sent!.headers["x-amz-date"]!.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z");
    const expected = await createRequestAuthorizerRegistry({ kinds: ["aws-sigv4"], now: () => Date.parse(signedAt) })
      .authorizer(profile!, { tenantId: "fixture", providerTenantId: "fixture", reference: converse.credential },
        { candidateId: "fixture", read: () => credentials[converse.credential]!, readCompanion: (name: string) => credentials[name] })(
        { method: "POST", url: sent!.url, headers: { "content-type": "application/json" }, body: sent!.body },
        { signal: AbortSignal.timeout(2000), registerSensitiveValues: () => undefined });
    assert.deepEqual(sent!.headers, expected);
    assert.equal((await send("AKIDNOTTHEPLACEHOLDER")).status, 500);
    assert.equal(forwarded.length, 1);
  } finally {
    await proxy.close();
  }
});

test("a signing wire's override must be a loopback address, so signed headers never leave the machine", async () => {
  const converse = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_CONVERSE_HOST.providerId && entry.wire === "converse")!;
  for (const override of ["https://bedrock-proxy.example.test", "http://localhost:9", "http://10.0.0.1:9", "http://127.0.0.2:9", "not a url"]) {
    await assert.rejects(recorder({ providerWires: [converse], upstreamBases: { [converse.provider]: override } }), /loopback/u, override);
  }
  for (const override of ["http://127.0.0.1:9", "http://[::1]:9"]) {
    const proxy = await recorder({ providerWires: [converse], upstreamBases: { [converse.provider]: override } });
    await proxy.close();
  }
});

test("each signed forward checks its own override before spend or signing, so a wire installed later or an override changed after startup sends nothing", async () => {
  const converse = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_CONVERSE_HOST.providerId && entry.wire === "converse")!;
  const [profile] = Object.values(BEDROCK_CONVERSE_HOST.authProfiles);
  const credentials = { [converse.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const stub = await upstreamServer((request, response) => {
    request.resume();
    response.end("{}");
  });
  // The stub listens on loopback, but "localhost" is not a loopback literal, so it must never be reached.
  const elsewhere = stub.origin.replace("127.0.0.1", "localhost");
  const send = (origin: string) => fetch(`${origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/fixture.converse-model/converse`, {
    method: "POST",
    headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ text: "READY" }] }], inferenceConfig: { maxTokens: 8 } }),
  });
  let reserved = 0;
  const spend = { reserve: async () => { reserved++; return { refused: "unexpected" }; } } as never;
  const later: ProviderWireEntry[] = [];
  const installedLater = await recorder({ credentials, spend, providerWires: later, upstreamBases: { [converse.provider]: elsewhere } });
  const overrides: Record<string, string> = { [converse.provider]: stub.origin };
  const changedLater = await recorder({ credentials, spend, providerWires: [{ ...converse, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com" }], upstreamBases: overrides });
  try {
    later.push({ ...converse, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com" });
    overrides[converse.provider] = elsewhere;
    for (const proxy of [installedLater, changedLater]) {
      const answer = await send(proxy.origin);
      assert.equal(answer.status, 500);
      assert.match(await answer.text(), /loopback/u);
    }
    assert.equal(reserved, 0);
    assert.equal(stub.connectionCount(), 0);
  } finally {
    await installedLater.close();
    await changedLater.close();
    await stub.close();
  }
});

test("a signer installed on a wire during the spend reservation never signs: the forward keeps the route read before it", async () => {
  const converse = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_CONVERSE_HOST.providerId && entry.wire === "converse")!;
  const [profile] = Object.values(BEDROCK_CONVERSE_HOST.authProfiles);
  const credentials = { [converse.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const authorizations: string[] = [];
  const stub = await upstreamServer((request, response) => {
    authorizations.push(String(request.headers.authorization));
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  // An unsigned wire may go to any override; "localhost" is not a loopback literal.
  const { signUpstream: _signer, ...unsigned } = converse;
  const wire: { -readonly [K in keyof ProviderWireEntry]: ProviderWireEntry[K] } = {
    ...unsigned, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com", authHeaders: () => ({ authorization: "Bearer unsigned-fixture" }),
  };
  let signed = 0;
  const proxy = await recorder({
    credentials,
    providerWires: [wire],
    upstreamBases: { [converse.provider]: stub.origin.replace("127.0.0.1", "localhost") },
    spend: {
      reserve: async () => {
        wire.signUpstream = async () => {
          signed++;
          return { authorization: "AWS4-HMAC-SHA256 Credential=AKIDRECORDERFIXTURE/20260102/us-east-1/bedrock/aws4_request" };
        };
        return { settle: async () => undefined };
      },
    },
  });
  try {
    await fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/fixture.converse-model/converse`, {
      method: "POST",
      headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
      body: JSON.stringify({ messages: [{ role: "user", content: [{ text: "READY" }] }], inferenceConfig: { maxTokens: 8 } }),
    });
    assert.equal(signed, 0);
    assert.deepEqual(authorizations, ["Bearer unsigned-fixture"]);
  } finally {
    await proxy.close();
    await stub.close();
  }
});

test("a Converse request overridden to a loopback stub is signed for its Bedrock host and region, and sent only to the stub", async () => {
  const logical = "https://bedrock-runtime.us-east-1.amazonaws.com";
  const converse = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_CONVERSE_HOST.providerId && entry.wire === "converse")!;
  const [profile] = Object.values(BEDROCK_CONVERSE_HOST.authProfiles);
  const credentials = { [converse.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const received: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const stub = await upstreamServer((request, response) => void (async () => {
    let text = "";
    for await (const chunk of request) text += chunk;
    received.push({ url: request.url ?? "", headers: request.headers, body: text });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "READY" }] } }, stopReason: "end_turn" }));
  })());
  const proxy = await recorder({ credentials, providerWires: [{ ...converse, upstreamBase: logical }], upstreamBases: { [converse.provider]: stub.origin } });
  try {
    const answer = await fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/fixture.converse-model/converse`, {
      method: "POST",
      headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
      body: JSON.stringify({ messages: [{ role: "user", content: [{ text: "READY" }] }], inferenceConfig: { maxTokens: 8 } }),
    });
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(received.length, 1);
    const [sent] = received;
    assert.equal(sent!.url, "/model/fixture.converse-model/converse");
    assert.match(String(sent!.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AKIDRECORDERFIXTURE\/\d{8}\/us-east-1\/bedrock\/aws4_request, /u);
    // The signature is the one for the Bedrock URL itself, over the bytes the stub received.
    const signedAt = String(sent!.headers["x-amz-date"]).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z");
    const expected = await createRequestAuthorizerRegistry({ kinds: ["aws-sigv4"], now: () => Date.parse(signedAt) })
      .authorizer(profile!, { tenantId: "fixture", providerTenantId: "fixture", reference: converse.credential },
        { candidateId: "fixture", read: () => credentials[converse.credential]!, readCompanion: (name: string) => credentials[name] })(
        { method: "POST", url: `${logical}${sent!.url}`, headers: { "content-type": "application/json" }, body: sent!.body },
        { signal: AbortSignal.timeout(2000), registerSensitiveValues: () => undefined });
    assert.equal(sent!.headers.authorization, expected.authorization);
  } finally {
    await proxy.close();
    await stub.close();
  }
});

test("an upstream that echoes its SigV4 request, escaped, percent-encoded or base64, leaks no signing material into the recorded row or the returned body", async () => {
  const realFetch = globalThis.fetch;
  const bedrock = PROVIDER_WIRES.find((entry) => entry.provider === BEDROCK_MESSAGES_HOST.providerId && entry.wire === "messages")!;
  const [profile] = Object.values(BEDROCK_MESSAGES_HOST.authProfiles);
  const credentials = {
    [bedrock.credential]: "fixture-recorder-secret",
    [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE",
    [profile!.sessionTokenReference]: "fixture-recorder-session-token",
  };
  let echoed: Record<string, string> = {};
  let upstreamBody: string | undefined;
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("127.0.0.1")) return realFetch(input, init);
    echoed = init!.headers as Record<string, string>;
    const signature = /Signature=([0-9a-f]+)/u.exec(echoed.authorization!)![1]!;
    // The signature also arrives with its first two characters as JSON Unicode escapes, which a parse restores.
    const escape = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    const escaped = `${escape(signature[0]!)}${escape(signature[1]!)}${signature.slice(2)}`;
    const percent = [...signature].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const base64 = Buffer.from(echoed.authorization!).toString("base64");
    const text = JSON.stringify({ echo: { ...echoed, signature, escaped: "ESCAPED", percent, base64, [signature]: "as a key" } })
      .replace('"ESCAPED"', `"${escaped}"`);
    return new Response(upstreamBody ?? text, { headers: { "content-type": "application/json" } });
  });
  const rows: unknown[] = [];
  const proxy = await recorder({
    credentials,
    providerWires: [{ ...bedrock, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com" }],
    appendRecording: async (_path, row, secrets) => {
      rows.push(JSON.parse(secrets.reduce((text, value) => text.split(value).join("[redacted]"), JSON.stringify(row))));
    },
  });
  try {
    const response = await fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/global.fixture-model/invoke`, {
      method: "POST",
      headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
      body: JSON.stringify({ anthropic_version: "bedrock-2023-05-31", max_tokens: 8, messages: [] }),
    });
    assert.equal(response.status, 200);
    // What the gateway reads is the parsed body, so check the decoded text.
    const returned = JSON.stringify(JSON.parse(await response.text()));
    const signature = /Signature=([0-9a-f]+)/u.exec(echoed.authorization!)![1]!;
    for (const value of [echoed.authorization!, signature, echoed["x-amz-date"]!, echoed["x-amz-security-token"]!, ...Object.values(credentials)]) {
      assert.ok(!returned.includes(value), "the returned body holds signing material");
      assert.ok(!JSON.stringify(rows).includes(value), "the recorded row holds signing material");
    }
    assert.match(returned, /\[redacted\]/u);
    // Encoded echoes are judged after decoding, so they are redacted whole.
    const echo = (JSON.parse(returned) as { echo: Record<string, string> }).echo;
    assert.deepEqual([echo.escaped, echo.percent, echo.base64], ["[redacted]", "[redacted]", "[redacted]"]);
    const row = rows.at(-1) as { response_body: { echo: Record<string, string> } };
    assert.deepEqual([row.response_body.echo.percent, row.response_body.echo.base64], ["[redacted]", "[redacted]"]);
    // A body that is not JSON can't be scrubbed after decoding, so nothing of it is recorded or returned.
    upstreamBody = `not json ${signature}`;
    const recorded = rows.length;
    const refused = await fetch(`${proxy.origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/global.fixture-model/invoke`, {
      method: "POST",
      headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
      body: JSON.stringify({ anthropic_version: "bedrock-2023-05-31", max_tokens: 8, messages: [] }),
    });
    assert.notEqual(refused.status, 200);
    assert.ok(!(await refused.text()).includes("not json"));
    assert.equal(rows.length, recorded);
  } finally {
    await proxy.close();
  }
});

test("a signed stream records as server-sent events, and one that echoes its signing material, in any encoding, records and returns nothing", async () => {
  const realFetch = globalThis.fetch;
  const mantle = PROVIDER_WIRES.find((entry) => entry.provider === "amazon-bedrock" && entry.wire === "chat-completions")!;
  const credentials = { [mantle.credential]: "fixture-recorder-secret", AWS_BEDROCK_ACCESS_KEY_ID: "AKIDRECORDERFIXTURE" };
  let echo: (signature: string) => string = () => "READY";
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("127.0.0.1")) return realFetch(input, init);
    const signature = /Signature=([0-9a-f]+)/u.exec((init!.headers as Record<string, string>).authorization!)![1]!;
    const delta = { choices: [{ index: 0, delta: { role: "assistant", content: echo(signature) } }] };
    const done = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(delta)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const rows: JsonRecord[] = [];
  const proxy = await recorder({
    credentials,
    providerWires: [{ ...mantle, upstreamBase: "https://bedrock-mantle.us-east-1.api.aws" }],
    appendRecording: async (_path, row) => { rows.push(row); },
  });
  const stream = () => fetch(`${proxy.origin}/_upstream/bedrock-mantle.us-east-1.api.aws/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock-mantle/aws4_request, SignedHeaders=host, Signature=00` },
    body: JSON.stringify({ model: "fixture-model", stream: true, messages: [{ role: "user", content: "READY?" }] }),
  });
  try {
    const recorded = await stream();
    assert.equal(recorded.status, 200);
    assert.match(await recorded.text(), /data: \[DONE\]/u);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.streamed, true);
    for (const encode of [
      (signature: string) => signature,
      (signature: string) => [...signature].map((char) => `%${char.charCodeAt(0).toString(16)}`).join(""),
      (signature: string) => Buffer.from(signature).toString("base64"),
      (signature: string) => Buffer.from(signature).toString("base64url"),
    ]) {
      echo = encode;
      const refused = await stream();
      assert.notEqual(refused.status, 200);
      assert.doesNotMatch(await refused.text(), /\[DONE\]/u);
      assert.equal(rows.length, 1);
    }
  } finally {
    await proxy.close();
  }
});

test("a Bedrock stream records the Messages events its frames carry, hands the gateway the frames, and replays in the same framing", () => checkBedrockStream("messages"));

test("a Converse stream records and replays named frames with final metadata on the same Bedrock host", () => checkBedrockStream("converse"));

async function checkBedrockStream(wire: "messages" | "converse") {
  const realFetch = globalThis.fetch;
  const invoke = wire === "messages";
  const host = invoke ? BEDROCK_MESSAGES_HOST : BEDROCK_CONVERSE_HOST;
  const route = invoke ? "invoke-with-response-stream" : "converse-stream";
  const bedrock = PROVIDER_WIRES.find((entry) => entry.provider === host.providerId && entry.wire === wire)!;
  const [profile] = Object.values(host.authProfiles);
  const credentials = { [bedrock.credential]: "fixture-recorder-secret", [profile!.accessKeyIdReference]: "AKIDRECORDERFIXTURE" };
  const message = invoke ? {
    id: "msg_fixture", type: "message", role: "assistant", model: "fixture-model",
    content: [{ type: "text", text: "READY" }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 1 },
  } : {
    output: { message: { role: "assistant", content: [{ text: "READY" }] } },
    stopReason: "end_turn", metrics: { latencyMs: 7 },
    usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
  };
  const frames = (invoke ? sseToAwsEventStream : converseToAwsEventStream)(synthesizeStream(wire, message));
  const forwarded: string[] = [];
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("127.0.0.1")) return realFetch(input, init);
    forwarded.push(String(input));
    return new Response(Buffer.from(frames), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
  });
  const rows: JsonRecord[] = [];
  const proxy = await recorder({
    credentials,
    providerWires: [{ ...bedrock, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com" }],
    appendRecording: async (_path, row) => { rows.push(row); },
  });
  const sendStream = (origin: string) => fetch(`${origin}/_upstream/bedrock-runtime.us-east-1.amazonaws.com/model/global.fixture-model/${route}`, {
    method: "POST",
    headers: { authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_PLACEHOLDER_ACCESS_KEY_ID}/20260102/us-east-1/bedrock/aws4_request, SignedHeaders=host, Signature=00` },
    body: JSON.stringify(invoke ? { anthropic_version: "bedrock-2023-05-31", max_tokens: 8, messages: [{ role: "user", content: "READY?" }] } : { messages: [{ role: "user", content: [{ text: "READY?" }] }] }),
  });
  try {
    const recorded = await sendStream(proxy.origin);
    assert.equal(recorded.status, 200);
    assert.deepEqual(forwarded, [`https://bedrock-runtime.us-east-1.amazonaws.com/model/global.fixture-model/${route}`]);
    assert.deepEqual(new Uint8Array(await recorded.arrayBuffer()), new Uint8Array(frames));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.streamed, true);
    if (invoke) assert.deepEqual((rows[0]!.response_body as { content: unknown }).content, message.content);
    else assert.deepEqual(rows[0]!.response_body, message);
  } finally {
    await proxy.close();
  }
  const replay = await startMockProxy({
    mode: "replay",
    providerWires: [{ ...bedrock, upstreamBase: "https://bedrock-runtime.us-east-1.amazonaws.com" }],
    fixtures: { [`${bedrock.provider}/${wire}/only`]: { key: "only", provider: bedrock.provider, wire, responses: {} } as never },
    classify: () => "only",
    serve: () => ({ status: 200, body: rows[0]!.response_body }),
  });
  try {
    const replayed = await sendStream(replay.origin);
    assert.equal(replayed.headers.get("content-type"), "application/vnd.amazon.eventstream");
    const events = (invoke ? awsEventStreamToSse : awsEventStreamToConverse)(new Uint8Array(await replayed.arrayBuffer()));
    assert.match(events, invoke ? /^event: message_start\n/u : /^event: messageStart\n/u);
    assert.match(events, /"text":"READY"/u);
    assert.match(events, invoke ? /event: message_stop\n/u : /event: metadata\n/u);
  } finally {
    await replay.close();
  }
}
