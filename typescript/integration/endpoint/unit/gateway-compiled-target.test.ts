import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "vitest";

import {
  TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
  type CompiledAuthenticationResolver,
} from "@tokedex/engine";
import { VERTEX_GENERATE_CONTENT_HOST } from "@tokedex/provider-configuration/vertex-hosts";

import {
  catalogueSlugs,
  ASTRA_SLUG,
  GEMINI_WITNESS_SLUGS,
} from "../matrix/cells.ts";
import { ROUTER_SLUGS } from "../matrix/router-coverage.ts";
import { readAdmissionLog } from "../run/model-group-admissions.ts";
import { runPreflight } from "../run/preflight.ts";
import { openRequestBudget } from "../run/request-budget.ts";
import { compiledAddress, targetFromEnvironment } from "../run/target.ts";
import { VIRTUAL_KEY_BEARER, mintDeveloperBearer } from "../targets/bearer.ts";
import { TYPESCRIPT_ROOT } from "../config/paths.ts";
import {
  assertGatewayDistCurrent,
  gatewayDistIdentity,
} from "../targets/gateway-build.ts";
import { replayUnready } from "../targets/compiled-route.ts";
import {
  loopbackProviderFetch,
  placeholderTokenResolver,
} from "../targets/gateway-compiled.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import { startTarget } from "../targets/index.ts";
import {
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  targetSlugBindings,
} from "../targets/slug-bindings.ts";
import { fixtureValue } from "./fixture-values.ts";
import { listedHostDirectAddresses } from "./preflight-compiled-fixtures.ts";
import { LOCAL_PLACEHOLDER, parsePathTags } from "@tokedex/llm-replay";
import { inspectAdmittedRouterRankings } from "../../../packages/engine/src/loading/group-loading.ts";
import { getInstalledRouterPlan } from "@tokedex/provider-runtime-assets/trusted-composition";

const COMMIT = "c".repeat(40);
const AUTHORITY = (
  await targetSlugBindings("gateway-compiled", await catalogueSlugs(), {})
).authority;

// A listed Group with one deployment, picked by its client and provider
// dialects, with the upstream path the loopback double sees for it: the
// origin's host and path, then the provider's own wire path.
function singleDeploymentGroup(
  clientDialectId: string,
  providerDialectId: string,
  providerId: string,
) {
  const grouped = new Set(
    (AUTHORITY.modelGroups ?? []).map((group) => group.publicModelId),
  );
  for (const group of AUTHORITY.deploymentGroups) {
    if (
      !group.enabled ||
      group.discovery?.listed !== true ||
      grouped.has(group.publicModelId)
    )
      continue;
    if (
      group.clientDialectId !== clientDialectId ||
      group.operations.some(
        (slice) => slice.providerDialectId !== providerDialectId,
      )
    )
      continue;
    if (group.deploymentIds.length !== 1) continue;
    const deployment = AUTHORITY.deployments.find(
      (entry) => entry.deploymentId === group.deploymentIds[0],
    );
    if (
      deployment === undefined ||
      !deployment.enabled ||
      deployment.providerId !== providerId
    )
      continue;
    const origin = new URL(
      fixtureValue(
        (deployment as { providerApiOrigin?: string }).providerApiOrigin,
      ),
    );
    const upstream = `/_upstream/${origin.host}${origin.pathname.replace(/\/+$/u, "")}`;
    return { group, deployment, upstream };
  }
  throw new Error(
    `no single-deployment ${providerId} Group from ${clientDialectId} to ${providerDialectId}`,
  );
}
// Nothing listens here: a target under test must never reach a provider.
const DEAD_PROXY = "http://127.0.0.1:9";

test("the compiled gateway target passes the compiled preflight", async () => {
  const target = await startTarget("gateway-compiled", {
    commitSha: COMMIT,
    providerProxyOrigin: DEAD_PROXY,
  });
  try {
    assert.equal(target.kind, "gateway-compiled");
    // A virtual key, so public tool custody engages as it does for tenants.
    assert.match(target.bearer, VIRTUAL_KEY_BEARER);
    assert.equal(target.providerMode, "proxy");
    const { authority, bindings } = await targetSlugBindings(
      "gateway-compiled",
      await catalogueSlugs(),
      {},
    );
    const preflight = await runPreflight({
      apiKey: target.bearer,
      authority,
      bindings,
      target: fixtureValue(
        targetFromEnvironment({
          AA_ROUTER_INTEGRATION_BASE_URL: target.baseUrl,
          AA_ROUTER_INTEGRATION_TARGET_KIND: "gateway-compiled",
        }),
      ),
    });
    assert.deepEqual(preflight.errors, [], preflight.errors.join("\n"));
    assert.deepEqual(preflight.release, {
      commit_sha: COMMIT,
      environment: "local",
    });
    // Canonical and ranked routes serve every matrix protocol. Direct routes
    // advertise the dialects listed by their compiled Groups.
    const allDialects = [
      ...ROUTER_SLUGS,
      "anthropic/claude-haiku-5.5",
      "google/gemini-3.8-flash",
      ...GEMINI_WITNESS_SLUGS,
      ASTRA_SLUG,
      "openai/gpt-6-luna",
      "x-ai/grok-4.7",
    ].flatMap((slug) =>
      Object.keys(CLIENT_DIALECT_IDS_BY_PROTOCOL).map((protocol) =>
        compiledAddress(slug, protocol),
      ),
    );
    const expected = new Set([
      ...allDialects,
      ...listedHostDirectAddresses(authority),
    ]);
    assert.deepEqual(
      [...(preflight.availableAddresses ?? [])].sort(),
      [...expected].sort(),
    );
    const forged = await fetch(`${target.baseUrl}/v1/responses`, {
      body: JSON.stringify({ input: "hi", model: "fixture-model" }),
      headers: {
        authorization: `Bearer ${mintDeveloperBearer()}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(forged.status, 401);
    assert.equal(
      ((await forged.json()) as { error: { code: string } }).error.code,
      "invalid_api_key",
    );
  } finally {
    await target.stop();
  }
});

const generateContentReply = {
  candidates: [
    {
      content: { parts: [{ text: "STUB" }], role: "model" },
      finishReason: "STOP",
    },
  ],
  usageMetadata: {
    candidatesTokenCount: 1,
    promptTokenCount: 1,
    totalTokenCount: 2,
  },
};

test("compiled provider traffic reaches the loopback double through the fetch seam", async () => {
  const seen: {
    path: string;
    headers: Record<string, unknown>;
    body: unknown;
  }[] = [];
  const provider = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ body, headers: request.headers, path: request.url ?? "" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          request.url?.includes("/v1beta/")
            ? generateContentReply
            : {
                content: [{ text: "STUB", type: "text" }],
                id: "msg_stub",
                model: body.model,
                role: "assistant",
                stop_reason: "end_turn",
                stop_sequence: null,
                type: "message",
                usage: { input_tokens: 1, output_tokens: 1 },
              },
        ),
      );
    });
  });
  const origin = await listenLoopback(provider);
  const target = await startTarget("gateway-compiled", {
    commitSha: COMMIT,
    providerProxyOrigin: origin,
  });
  try {
    const call = (path: string, body: unknown) =>
      fetch(`${target.baseUrl}${path}`, {
        body: JSON.stringify(body),
        headers: {
          "anthropic-version": "2023-06-01",
          authorization: `Bearer ${target.bearer}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
    const anthropic = singleDeploymentGroup(
      "anthropic.messages",
      "anthropic.messages",
      "anthropic",
    );
    const google = singleDeploymentGroup(
      "openai.chat-completions",
      "google.generate-content",
      "google",
    );
    const messages = await call("/v1/messages", {
      max_tokens: 16,
      messages: [{ content: "hi", role: "user" }],
      model: anthropic.group.publicModelId,
    });
    assert.equal(messages.status, 200, await messages.clone().text());
    const chat = await call("/v1/chat/completions", {
      messages: [{ content: "hi", role: "user" }],
      model: google.group.publicModelId,
    });
    assert.equal(chat.status, 200, await chat.clone().text());
    assert.deepEqual(
      seen.map(({ path }) => path),
      [
        `${anthropic.upstream}/v1/messages`,
        `${google.upstream}/v1beta/models/${encodeURIComponent(google.deployment.upstreamModelId)}:generateContent`,
      ],
    );
    // Placeholder credentials only: the recorder swaps real keys outside.
    assert.equal(seen[0]?.headers["x-api-key"], "local-provider-stub");
    assert.equal(seen[1]?.headers["x-goog-api-key"], "local-provider-stub");
    assert.equal(
      (seen[0]?.body as { model?: string }).model,
      anthropic.deployment.upstreamModelId,
    );
  } finally {
    await target.stop();
    await closeServer(provider);
  }
});

test("an isolated Vertex replay binds a synthetic project without a token exchange", async ({
  onTestFinished,
}) => {
  const { group, deployment } = singleDeploymentGroup(
    "openai.chat-completions",
    VERTEX_GENERATE_CONTENT_HOST.providerDialectId,
    VERTEX_GENERATE_CONTENT_HOST.providerId,
  );
  const selected = new Set([deployment.deploymentId]);
  assert.ok(
    replayUnready(deployment, selected),
    "ordinary replay stays unready",
  );
  const seen: object[] = [];
  const provider = createServer((request, response) => {
    request.resume();
    seen.push({
      path: request.url,
      deployment: request.headers["x-replay-deployment"],
      authorized: request.headers.authorization !== undefined,
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(generateContentReply));
  });
  const origin = await listenLoopback(provider);
  onTestFinished(() => closeServer(provider));
  const target = await startTarget("gateway-compiled", {
    providerProxyOrigin: origin,
    environment: {},
    replayOnly: true,
    isolatedReplayDeployments: selected,
    replayReady: selected,
  });
  onTestFinished(() => target.stop());
  const answer = await fetch(`${target.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${target.bearer}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: group.publicModelId,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.deepEqual(seen, [
    {
      path: `/_upstream/aiplatform.googleapis.com/v1/projects/synthetic-resource/locations/global/publishers/google/models/${encodeURIComponent(deployment.upstreamModelId)}:generateContent`,
      deployment: deployment.deploymentId,
      authorized: false,
    },
  ]);
});

test("a fault run's compiled requests name the deployment that sent them", async () => {
  const seen: { path: string; key: unknown }[] = [];
  const provider = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push({ key: request.headers["x-api-key"], path: request.url ?? "" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          content: [{ text: "STUB", type: "text" }],
          id: "msg_stub",
          model: "fixture-stub-model",
          role: "assistant",
          stop_reason: "end_turn",
          stop_sequence: null,
          type: "message",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  const origin = await listenLoopback(provider);
  const target = await startTarget("gateway-compiled", {
    commitSha: COMMIT,
    providerProxyOrigin: origin,
    tagDeployments: true,
  });
  const anthropic = singleDeploymentGroup(
    "anthropic.messages",
    "anthropic.messages",
    "anthropic",
  );
  try {
    const response = await fetch(`${target.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ content: "hi", role: "user" }],
        model: anthropic.group.publicModelId,
      }),
      headers: {
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(response.status, 200, await response.clone().text());
    // The tag names the member; the provider still sees the placeholder.
    assert.deepEqual(seen, [
      {
        key: "local-provider-stub",
        path: `/_deployment/${anthropic.deployment.deploymentId}${anthropic.upstream}/v1/messages`,
      },
    ]);
  } finally {
    await target.stop();
    await closeServer(provider);
  }
  await assert.rejects(
    () =>
      startTarget("gateway-compiled", {
        commitSha: COMMIT,
        live: true,
        tagDeployments: true,
      }),
    /never live/u,
  );
  // A tagged seam refuses a request whose credential names no member.
  const seam = loopbackProviderFetch(
    "http://127.0.0.1:4999",
    async () => new Response("{}"),
    { tagDeployments: true },
  );
  await assert.rejects(
    () =>
      seam("https://api.anthropic.com/v1/messages", {
        headers: { "x-api-key": "local-provider-stub" },
        method: "POST",
      }),
    /names no deployment/u,
  );
});

test("a fault run fails over through a member whose deployment id contains a slash", async () => {
  // Catalogue ids may contain `/`; the tag must still name the member, or
  // its request never reaches the double and the Group cannot fail over.
  const group = AUTHORITY.deploymentGroups.find(
    (entry) =>
      entry.enabled &&
      entry.discovery?.listed === true &&
      entry.clientDialectId === "openai.chat-completions" &&
      entry.operations.length === 1 &&
      singleWireOperation(entry).providerDialectId ===
        "openai.chat-completions" &&
      entry.deploymentIds.length >= 2 &&
      entry.deploymentIds.every((id) =>
        AUTHORITY.deployments.some(
          (member) =>
            member.deploymentId === id &&
            member.enabled &&
            !replayUnready(member),
        ),
      ) &&
      entry.deploymentIds.some((id) => id.includes("/")),
  );
  assert.ok(group, "the catalogue needs a Chat Group with a slashed member");
  const seen: (string | undefined)[] = [];
  const provider = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push(
        parsePathTags(new URL(request.url ?? "", "http://x").pathname)
          .deployment,
      );
      if (seen.length === 1) {
        response.writeHead(429, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { code: "rate_limit_exceeded", message: "injected" },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              index: 0,
              message: { content: "STUB", role: "assistant" },
            },
          ],
          created: 1,
          id: "chatcmpl_stub",
          model: "fixture-stub-model",
          object: "chat.completion",
          usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  const origin = await listenLoopback(provider);
  const target = await startTarget("gateway-compiled", {
    commitSha: COMMIT,
    providerProxyOrigin: origin,
    tagDeployments: true,
  });
  try {
    const response = await fetch(`${target.baseUrl}/v1/chat/completions`, {
      body: JSON.stringify({
        messages: [{ content: "hi", role: "user" }],
        model: group.publicModelId,
      }),
      headers: {
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(seen.length, 2);
    assert.equal(new Set(seen).size, 2);
    for (const id of seen)
      assert.ok(group.deploymentIds.includes(id!), String(id));
    assert.ok(seen.some((id) => id!.includes("/")));
  } finally {
    await target.stop();
    await closeServer(provider);
  }
});

test("an upgrade-shaped request is refused without a provider call", async () => {
  // Codex may try a WebSocket before HTTP. Each cell's request budget counts
  // and forwards such an attempt, so the gateway has to answer it without
  // starting a provider call.
  let providerRequests = 0;
  const provider = createServer((_request, response) => {
    providerRequests += 1;
    response.writeHead(500);
    response.end();
  });
  const origin = await listenLoopback(provider);
  const target = await startTarget("gateway-compiled", {
    commitSha: COMMIT,
    providerProxyOrigin: origin,
  });
  const upgrade = (method: string) =>
    new Promise<number>((resolveStatus, reject) => {
      const outgoing = httpRequest(`${target.baseUrl}/v1/responses`, {
        headers: {
          authorization: `Bearer ${target.bearer}`,
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          upgrade: "websocket",
        },
        method,
      });
      outgoing.on("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error(`${method} was upgraded`));
      });
      outgoing.on("response", (response) => {
        response.resume();
        resolveStatus(response.statusCode ?? 0);
      });
      outgoing.on("error", reject);
      outgoing.end();
    });
  try {
    assert.equal(await upgrade("GET"), 404);
    assert.equal(providerRequests, 0);
    const post = await upgrade("POST");
    assert.equal(providerRequests, 0);
    assert.ok(post >= 400 && post < 500, `bodiless POST answered ${post}`);
  } finally {
    await target.stop();
    await closeServer(provider);
  }
});

test("the fetch seam refuses an origin the loopback double does not front", async () => {
  const requested: string[] = [];
  const seam = loopbackProviderFetch("http://127.0.0.1:4999", async (input) => {
    requested.push(String(input));
    return new Response("{}");
  });
  await seam("https://api.openai.com/v1/responses?stream=true", {
    method: "POST",
  });
  assert.deepEqual(requested, [
    "http://127.0.0.1:4999/_upstream/api.openai.com/v1/responses?stream=true",
  ]);
  await assert.rejects(
    () =>
      seam("https://api.together.xyz/v1/chat/completions", { method: "POST" }),
    /no loopback provider double fronts https:\/\/api\.together\.xyz/u,
  );
});

test("the compiled gateway target refuses a built gateway older than its sources", async () => {
  const report = (lines: string[]) => async () => ({
    stdout: lines.join("\n\n"),
  });
  await assertGatewayDistCurrent(async (file, args) => {
    assert.equal(file, process.execPath);
    const manifest = new URL(
      import.meta.resolve("@typescript/native/package.json"),
    );
    const compiler = JSON.parse(await readFile(manifest, "utf8"));
    assert.deepEqual(args, [
      fileURLToPath(new URL(compiler.bin.tsc, manifest)),
      "-b",
      "--dry",
      "packages/gateway",
    ]);
    return { stdout: "" };
  });
  await assertGatewayDistCurrent(
    report([
      "Project 'packages/gateway/tsconfig.json' is up to date",
      // Same content, newer timestamp: nothing to rebuild.
      "A non-dry build would update timestamps for output of project 'packages/engine/tsconfig.json'",
    ]),
  );
  await assert.rejects(
    () =>
      assertGatewayDistCurrent(
        report([
          `A non-dry build would build project '${join(TYPESCRIPT_ROOT, "packages", "engine", "tsconfig.json")}'`,
        ]),
      ),
    /older than its sources \(packages\/engine\/tsconfig\.json\); run pnpm build:refs/u,
  );
  const root = await mkdtemp(join(tmpdir(), "aa-gateway-dist-"));
  try {
    await mkdir(join(root, "compiled"));
    await writeFile(join(root, "index.js"), "export {};\n");
    await writeFile(join(root, "compiled", "app.js"), "export {};\n");
    await writeFile(join(root, "index.d.ts"), "export {};\n");
    const identity = await gatewayDistIdentity(root);
    assert.match(identity, /^sha256:[0-9a-f]{64}$/u);
    // Declarations are not what the target runs.
    await writeFile(join(root, "index.d.ts"), "export type X = 1;\n");
    assert.equal(await gatewayDistIdentity(root), identity);
    await writeFile(join(root, "compiled", "app.js"), "export const x = 1;\n");
    assert.notEqual(await gatewayDistIdentity(root), identity);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the default compiler runner isolates synthetic parent and env-file provider keys from its actual child", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-compiler-environment-"));
  try {
    const probe = join(root, "observe-compiler.mjs");
    const result = join(root, "observation.json");
    const driver = join(root, "driver.mjs");
    const envFile = join(root, "synthetic.fixture");
    await writeFile(
      envFile,
      "ANTHROPIC_API_KEY=synthetic-env-file-provider-key\n",
    );
    await writeFile(
      probe,
      `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(result)}, JSON.stringify({
        parentKeyPresent: Object.hasOwn(process.env, "OPENAI_API_KEY"),
        envFileKeyPresent: Object.hasOwn(process.env, "ANTHROPIC_API_KEY"),
        entrypoint: process.argv[1],
      }));
    `,
    );
    // Only add a command-line observer. The default runner's options pass
    // through unchanged, and its real Node executable/installed compiler run.
    await writeFile(
      driver,
      `
      import childProcess from "node:child_process";
      import { readFile } from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const original = childProcess.execFile;
      const observed = (file, args, options, callback) =>
        original(file, ["--import", ${JSON.stringify(pathToFileURL(probe).href)}, ...args], options, callback);
      observed[promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
        observed(file, args, options, (error, stdout, stderr) => {
          if (error) reject(error);
          else resolve({ stdout, stderr });
        });
      });
      childProcess.execFile = observed;
      syncBuiltinESMExports();
      const { assertGatewayDistCurrent } = await import(${JSON.stringify(new URL("../targets/gateway-build.ts", import.meta.url).href)});
      await assertGatewayDistCurrent();
      const isolated = JSON.parse(await readFile(${JSON.stringify(result)}, "utf8"));
      // The same observer must see both synthetic keys if inheritance is enabled.
      await promisify(original)(process.execPath, [
        "--import", ${JSON.stringify(pathToFileURL(probe).href)}, isolated.entrypoint,
        "-b", "--dry", "packages/gateway",
      ], { cwd: ${JSON.stringify(TYPESCRIPT_ROOT)} });
      const inheritedControl = JSON.parse(await readFile(${JSON.stringify(result)}, "utf8"));
      console.log(JSON.stringify({
        parentSentinelLoaded: process.env.OPENAI_API_KEY === "synthetic-parent-provider-key",
        envFileSentinelLoaded: process.env.ANTHROPIC_API_KEY === "synthetic-env-file-provider-key",
        isolated, inheritedControl,
      }));
    `,
    );
    const child = spawnSync(process.execPath, ["--env-file", envFile, driver], {
      cwd: TYPESCRIPT_ROOT,
      env: { OPENAI_API_KEY: "synthetic-parent-provider-key" },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    const observation = JSON.parse(child.stdout);
    assert.equal(observation.parentSentinelLoaded, true);
    assert.equal(observation.envFileSentinelLoaded, true);
    const manifest = new URL(
      import.meta.resolve("@typescript/native/package.json"),
    );
    const compiler = JSON.parse(await readFile(manifest, "utf8"));
    const entrypoint = fileURLToPath(new URL(compiler.bin.tsc, manifest));
    assert.deepEqual(
      observation.inheritedControl,
      {
        parentKeyPresent: true,
        envFileKeyPresent: true,
        entrypoint,
      },
      "the real compiler-child observer must detect inherited synthetic provider keys",
    );
    assert.deepEqual(
      observation.isolated,
      {
        parentKeyPresent: false,
        envFileKeyPresent: false,
        entrypoint,
      },
      "the actual default compiler runner must not pass parent or env-file provider keys to its child",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the compiled gateway target logs the admission digest the budget proxy computes, and each policy is its own request", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-router-admission-log-"));
  const provider = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          request.url?.includes("/v1beta/")
            ? {
                candidates: [
                  {
                    content: { parts: [{ text: "STUB" }], role: "model" },
                    finishReason: "STOP",
                  },
                ],
                usageMetadata: {
                  candidatesTokenCount: 1,
                  promptTokenCount: 1,
                  totalTokenCount: 2,
                },
              }
            : request.url?.includes("anthropic")
              ? {
                  content: [{ text: "STUB", type: "text" }],
                  id: "msg_stub",
                  model: "fixture-stub-model",
                  role: "assistant",
                  stop_reason: "end_turn",
                  stop_sequence: null,
                  type: "message",
                  usage: { input_tokens: 1, output_tokens: 1 },
                }
              : {
                  choices: [
                    {
                      finish_reason: "stop",
                      index: 0,
                      message: { content: "STUB", role: "assistant" },
                    },
                  ],
                  created: 1,
                  id: "chatcmpl_stub",
                  model: "fixture-stub-model",
                  object: "chat.completion",
                  usage: {
                    completion_tokens: 1,
                    prompt_tokens: 1,
                    total_tokens: 2,
                  },
                },
        ),
      );
    });
  });
  const origin = await listenLoopback(provider);
  const admissionLogPath = join(root, "admissions.jsonl");
  await writeFile(admissionLogPath, "");
  const target = await startTarget("gateway-compiled", {
    admissionLogPath,
    commitSha: COMMIT,
    providerProxyOrigin: origin,
  });
  const budget = await openRequestBudget(target.baseUrl, 4);
  try {
    // The shared admissions request on a listed ModelGroup with both strict
    // and best-effort candidates. Its exact bytes are sent through the proxy.
    const model = "aa/fastest";
    const body = `{\n  "model": "${model}",\n  "messages": [{ "role": "user", "content": "Weather?" }],\n  "tools": [{ "type": "function", "function": { "name": "weather", "parameters": { "type": "object", "properties": {} } } }]\n}`;
    const served = new Map<string, string | null>();
    for (const policy of ["strict", "best_effort"]) {
      const response = await fetch(`${budget.baseUrl}/v1/chat/completions`, {
        body,
        headers: {
          authorization: `Bearer ${target.bearer}`,
          "content-type": "application/json",
          "x-tokedex-fidelity-policy": policy,
        },
        method: "POST",
      });
      assert.equal(response.status, 200, await response.clone().text());
      served.set(policy, response.headers.get("x-tokedex-deployment"));
      await response.text();
    }
    const sent = budget.sent().map((request) => request.digest);
    const logged = await readAdmissionLog(admissionLogPath);
    assert.deepEqual(
      logged.map((record) => record.requestDigest),
      sent,
      "the gateway's digest is the proxy's, request for request",
    );
    assert.notEqual(sent[0], sent[1]);
    // A candidate without function tools refuses the request at either
    // policy. Tools on a candidate whose every reasoning-effort domain is
    // just ["none"] need that effort stated, so strict refuses the unstated
    // request and best effort admits it; every other candidate admits both.
    // The log keeps the gateway's own candidate order, not the declared one.
    // The router ranks each member per effort, so a request without one
    // reaches only the members its effortless ranking holds.
    const router = fixtureValue(
      AUTHORITY.modelGroups?.find((group) => group.publicModelId === model),
    );
    const ranking = fixtureValue(
      inspectAdmittedRouterRankings(getInstalledRouterPlan()).find(
        (entry) =>
          entry.modelGroupId === router.modelGroupId &&
          entry.id === "openai.chat-completions",
      ),
    );
    const ranked = new Set(ranking.ranking.order);
    // At best effort the router sends each candidate the effort it ranked it
    // at, and that effort binds: a Group that pins effort none for tools can
    // degrade a caller's stated effort, but not the router's, so it refuses a
    // tool request ranked at any other effort and the request moves on.
    const sends = new Map(
      (ranking.efforts?.best.sends ?? []).map(
        ({ modelId, effort }) => [modelId, effort] as const,
      ),
    );
    const modelOf = new Map(
      fixtureValue(
        router.clientDialects.find(
          (dialect) => dialect.clientDialectId === "openai.chat-completions",
        ),
      ).candidates.map(({ groupId, modelId }) => [groupId, modelId] as const),
    );
    const refusesRankedEffort = (group: (typeof candidates)[number]) => {
      const effort = sends.get(fixtureValue(modelOf.get(group.groupId)));
      return pinsTools(group) && effort !== undefined && effort !== "none";
    };
    const candidates = fixtureValue(
      router.clientDialects.find(
        (dialect) => dialect.clientDialectId === "openai.chat-completions",
      ),
    )
      .candidates.filter(({ modelId }) => ranked.has(modelId))
      .map(({ groupId }) =>
        fixtureValue(
          AUTHORITY.deploymentGroups.find((group) => group.groupId === groupId),
        ),
      );
    // A tool request without a stated effort is refused under strict only by
    // a Group that pins effort none for tools.
    const pinsTools = (group: (typeof candidates)[number]) =>
      group.operations.some((slice) =>
        slice.fidelityAdmission?.degradationDecisions?.some(
          (decision) =>
            decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
        ),
      );
    const toolless = (group: (typeof candidates)[number]) =>
      group.capabilities?.includes("tools.function-roundtrip") !== true;
    // No shipped Chat Group pins effort none for tools since OpenAI's run
    // over its Responses members; the expectation still holds one that does.
    const byGroup = <T extends { groupId: string }>(entries: readonly T[]) =>
      [...entries].sort((a, b) => a.groupId.localeCompare(b.groupId));
    for (const [index, policy] of ["strict", "best_effort"].entries()) {
      assert.deepEqual(
        byGroup(fixtureValue(logged[index]).admissions),
        byGroup(
          candidates.map((group) =>
            toolless(group)
              ? {
                  groupId: group.groupId,
                  admitted: false,
                  code: "capability-unadmitted",
                }
              : pinsTools(group) && policy === "strict"
                ? {
                    groupId: group.groupId,
                    admitted: false,
                    code: "fidelity_unsupported",
                  }
                : refusesRankedEffort(group) && policy === "best_effort"
                  ? {
                      groupId: group.groupId,
                      admitted: false,
                      code: "unsupported_request",
                    }
                  : { groupId: group.groupId, admitted: true },
          ),
        ),
        policy,
      );
      // The request is served by a candidate that admitted it, never failed
      // by one that refused its ranked effort.
      const admittedGroups = fixtureValue(logged[index])
        .admissions.filter((entry) => entry.admitted)
        .map((entry) => entry.groupId);
      const servedDeployment = fixtureValue(served.get(policy));
      assert.ok(
        candidates.some(
          (group) =>
            admittedGroups.includes(group.groupId) &&
            group.deploymentIds.includes(servedDeployment),
        ),
        `${policy} served ${servedDeployment}`,
      );
    }
  } finally {
    await budget.close();
    await target.stop();
    await closeServer(provider);
    await rm(root, { force: true, recursive: true });
  }
});

test("a record run that names hosts gives only their deployments a credential, so the named member serves", async () => {
  // A listed Chat Group whose members sit on different hosts, neither of which
  // needs an origin slot (an Azure resource, a Bedrock region) the target leaves unset.
  const members = (group: (typeof AUTHORITY.deploymentGroups)[number]) =>
    group.deploymentIds.map((id) =>
      AUTHORITY.deployments.find((entry) => entry.deploymentId === id)!,
    );
  const group = AUTHORITY.deploymentGroups.find(
    (candidate) =>
      candidate.enabled &&
      candidate.discovery?.listed === true &&
      candidate.clientDialectId === "openai.chat-completions" &&
      candidate.operations.length === 1 &&
      singleWireOperation(candidate).providerDialectId ===
        "openai.chat-completions" &&
      candidate.deploymentIds.length === 2 &&
      new Set(members(candidate).map((member) => member.providerId)).size ===
        2 &&
      members(candidate).every(
        (member) =>
          (member as { slotResolverRefs?: object }).slotResolverRefs ===
          undefined,
      ),
  );
  assert.ok(group, "no listed Chat Group with members on two hosts");
  const [first, second] = members(group);
  const secondOrigin = new URL(
    fixtureValue((second as { providerApiOrigin?: string }).providerApiOrigin),
  );
  const upstreamPaths: string[] = [];
  const provider = createServer((request, response) => {
    upstreamPaths.push(request.url ?? "");
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-stub",
          object: "chat.completion",
          created: 1,
          model: "stub",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "OK" },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  const origin = await listenLoopback(provider);
  const served = async (credentialHosts?: readonly string[]) => {
    const target = await startTarget("gateway-compiled", {
      commitSha: COMMIT,
      providerProxyOrigin: origin,
      ...(credentialHosts === undefined ? {} : { credentialHosts }),
    });
    try {
      const response = await fetch(`${target.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: group.publicModelId,
          messages: [{ role: "user", content: "Say OK." }],
        }),
      });
      await response.text();
      assert.equal(response.status, 200);
      return response.headers.get("x-tokedex-deployment");
    } finally {
      await target.stop();
    }
  };
  try {
    // Unnamed: every member has a credential, and an idle Group starts with its first member.
    assert.equal(await served(), first!.deploymentId);
    assert.equal(await served([second!.providerId]), second!.deploymentId);
    assert.ok(
      upstreamPaths.at(-1)?.includes(secondOrigin.host),
      upstreamPaths.at(-1),
    );
    // With a proxy origin too, so only the live half of the guard refuses;
    // a target that starts anyway is stopped and fails the assertion.
    await assert.rejects(
      startTarget("gateway-compiled", {
        commitSha: COMMIT,
        live: true,
        providerProxyOrigin: origin,
        credentialHosts: [second!.providerId],
      }).then((target) => target.stop()),
      /credential hosts are for record runs through the provider proxy/u,
    );
  } finally {
    await closeServer(provider);
  }
});

test("in proxy mode a member that exchanges its key for a token presents the placeholder bearer token, and every other member authorizes as it serves", async () => {
  const served = async () => ({ "x-api-key": "fixture-served" });
  const resolver = {
    isReady: () => true,
    resolve: () => served,
  } as unknown as CompiledAuthenticationResolver;
  const wrapped = placeholderTokenResolver(resolver);
  const request = {
    method: "POST",
    url: "https://fixture-host.invalid/v1/fixture",
    headers: {
      "content-type": "application/json",
      Authorization: "Bearer fixture-dropped",
    },
    body: "{}",
  };
  const context = {
    signal: AbortSignal.timeout(1_000),
    registerSensitiveValues: () => undefined,
  };
  const exchanged = wrapped.resolve(
    {} as never,
    {
      authProfileId: "fixture.exchange",
      authProfile: { type: "oauth2-jwt-bearer" },
    } as never,
  );
  assert.deepEqual(await exchanged(request, context), {
    "content-type": "application/json",
    authorization: `Bearer ${LOCAL_PLACEHOLDER}`,
  });
  const keyed = wrapped.resolve(
    {} as never,
    {
      authProfileId: "fixture.key",
      authProfile: { type: "api-key", header: "x-api-key" },
    } as never,
  );
  assert.deepEqual(await keyed(request, context), {
    "x-api-key": "fixture-served",
  });
});
