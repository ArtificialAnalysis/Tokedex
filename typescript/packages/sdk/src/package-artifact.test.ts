// The SDK is published with companion @tokedex packages. This test installs
// that complete packed closure into an isolated consumer: it must not resolve
// workspace source, registry metadata, or a live provider.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, it } from "vitest";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { stageSyntheticLineage, syntheticLineage } from "../../../scripts/pack-lineage.fixtures.mjs";
import {
  createPostSdkOfflinePublicRichInventoryV2,
  type PostSdkOfflinePublicRichCellV2,
} from "../../_live-conformance/src/post-sdk/offline-public-rich-inventory-v2.js";
import {
  LIFECYCLE_SCENARIOS,
  lifecycleFixtures,
} from "../../engine/src/serving/stream-lifecycle.fixtures.js";
import { validateCatalogueFile } from "../../provider-configuration/src/catalogue-file.js";
import {
  SDK_SCENARIOS,
  requiredScenarioModels,
} from "./compiled-router-scenarios.fixtures.js";

const run = promisify(execFile);
const PACKAGE_ROOT = dirname(fileURLToPath(new URL("./", import.meta.url)));
const TYPESCRIPT_ROOT = dirname(dirname(PACKAGE_ROOT));
// A standalone pnpm names its binary here, which Node can't run.
const pnpmCli = /\.[cm]?js$/u.test(process.env.npm_execpath ?? "")
  ? process.env.npm_execpath
  : undefined;
const workerPackages = [
  "anthropic",
  "bedrock",
  "codecs",
  "cohere",
  "core",
  "engine",
  "google",
  "openai",
  "openai-compatible",
  "ports",
  "provider-configuration",
  "provider-runtime-assets",
] as const;
const sdkPackages = ["sdk", "custom-models", "local-llm", "stream-utils", "telemetry"] as const;
const externalPackageVersions = {
  "@anthropic-ai/sdk": "0.122.0",
  "@babel/runtime": "7.29.7",
  "@stablelib/base64": "1.0.1",
  "fast-sha256": "1.3.0",
  "json-schema-to-ts": "3.1.1",
  openai: "6.49.0",
  saxes: "6.0.0",
  standardwebhooks: "1.1.1",
  "ts-algebra": "2.0.0",
  ws: "8.23.1",
  xmlchars: "2.2.0",
  zod: "4.6.7",
} as const;

const publicRichFixturePath = join(
  TYPESCRIPT_ROOT,
  "packages",
  "_live-conformance",
  "src",
  "post-sdk",
  "offline-public-rich-gateway-v2.ts",
);
const publicRichStreamFixturePath = join(
  TYPESCRIPT_ROOT,
  "packages",
  "_live-conformance",
  "src",
  "post-sdk",
  "offline-public-rich-stream-v2.ts",
);
// The SDK's lifecycle host and the shared scenarios it imports, transpiled
// to the same relative paths inside the consumer.
const lifecycleFixturePaths = [
  ["sdk/src/compiled-router-scenarios.fixtures.js", join(PACKAGE_ROOT, "src", "compiled-router-scenarios.fixtures.ts")],
  ["engine/src/serving/stream-lifecycle.fixtures.js", join(TYPESCRIPT_ROOT, "packages", "engine", "src", "serving", "stream-lifecycle.fixtures.ts")],
] as const;
const compiledAuthorityPath = join(
  TYPESCRIPT_ROOT,
  "catalogue",
  "production",
  "expected",
  "compiled.v1.json",
);
const COMPILED_PROVIDER_CONFIGURATION = validateCatalogueFile(
  JSON.parse(await readFile(compiledAuthorityPath, "utf8")),
).compiled;

function sdkRichIdentity(
  cell: PostSdkOfflinePublicRichCellV2,
): string {
  return [
    cell.deploymentId,
    cell.operationId,
    cell.canonicalModelId,
    cell.upstreamModelId,
    cell.providerDialectId,
  ].join("\u0000");
}

const packedSdkRichCells = Object.freeze(
  [
    ...new Map(
      createPostSdkOfflinePublicRichInventoryV2(
        COMPILED_PROVIDER_CONFIGURATION,
      )
        // The installed SDK calls each route as a Chat or Responses client, so
        // the Anthropic client places cache breakpoints even on a Messages route.
        .map((cell) => cell.clientDialectId === "anthropic.messages"
          && cell.providerDialectId === "anthropic.messages"
          ? { ...cell, clientDialectId: "openai.chat-completions" as const }
          : cell)
        // The scenario calls each provider's client directly, so no route binds a Chat convention.
        .map((cell) => [sdkRichIdentity(cell), { ...cell, chatConventionIds: [] }]),
    ).values(),
  ],
);

assert.ok(
  packedSdkRichCells.length > 0,
  "the installed-SDK fixture must exercise selected native routes",
);

function deploymentFactsFor(cells: readonly PostSdkOfflinePublicRichCellV2[]) {
  const deploymentIds = new Set(cells.map((cell) => cell.deploymentId));
  return Object.fromEntries(
    COMPILED_PROVIDER_CONFIGURATION.deployments
      .filter((deployment) => deploymentIds.has(deployment.deploymentId))
      .map((deployment) => [
        deployment.deploymentId,
        {
          trustedImplementationId: deployment.trustedImplementationId,
          maxOutputTokens: deployment.limits.maxOutputTokens,
        },
      ]),
  );
}

let temporaryDirectory: string | undefined;

afterAll(async () => {
  if (temporaryDirectory !== undefined)
    await rm(temporaryDirectory, { recursive: true, force: true });
});

async function pnpm(
  args: readonly string[],
  cwd: string,
  env = process.env,
): Promise<void> {
  try {
    await run(
      pnpmCli === undefined ? "pnpm" : process.execPath,
      pnpmCli === undefined ? args : [pnpmCli, ...args],
      {
        cwd,
        env,
        timeout: 180_000,
      },
    );
  } catch (error) {
    const output = error as {
      readonly stdout?: string;
      readonly stderr?: string;
    };
    throw new Error(
      `pnpm ${args.join(" ")} failed:\n${output.stdout ?? ""}${output.stderr ?? ""}`,
    );
  }
}

async function installedPackageDirectory(
  name: string,
  expectedVersion: string,
  from: string,
  external = false,
): Promise<string> {
  let resolved: string;
  try {
    resolved = createRequire(join(from, "package.json")).resolve(name);
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED")
      throw error;
    let nodeModules = from;
    while (
      basename(nodeModules) !== "node_modules" &&
      nodeModules !== dirname(nodeModules)
    )
      nodeModules = dirname(nodeModules);
    if (basename(nodeModules) !== "node_modules") throw error;
    resolved = join(
      await realpath(join(nodeModules, ...name.split("/"))),
      "package.json",
    );
  }
  for (
    let directory = dirname(resolved);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    const manifestPath = join(directory, "package.json");
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (manifest.name !== name) continue;
      assert.equal(
        manifest.version,
        expectedVersion,
        `${name} must use the workspace lockfile version`,
      );
      const installed = await realpath(directory);
      if (external)
        assert.ok(
          !installed.startsWith(join(TYPESCRIPT_ROOT, "packages")),
          `${name} must resolve installed package content`,
        );
      return installed;
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error(`could not find installed package root for ${name}`);
}

async function linkedPackageDirectory(
  name: string,
  expectedVersion: string,
  from: string,
): Promise<string> {
  const directory = await realpath(
    join(from, "node_modules", ...name.split("/")),
  );
  const manifest = JSON.parse(
    await readFile(join(directory, "package.json"), "utf8"),
  ) as { name?: string; version?: string };
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, expectedVersion);
  return directory;
}

function tarball(directory: string, name: string): string {
  if (name === "sdk") return join(directory, "tokedex-0.0.1.tgz");
  return join(directory, `tokedex-${name}-0.0.1.tgz`);
}

const scenario = (richCells: readonly PostSdkOfflinePublicRichCellV2[]) => String.raw`
import assert from 'node:assert/strict';

globalThis.fetch = async () => { throw new Error('unexpected global network access'); };
const { createRouter, respond, streamResponse } = await import('@tokedex/core');
const ir = await import('@tokedex/core/ir');
const { anthropic } = await import('@tokedex/anthropic');
const { openai } = await import('@tokedex/openai');
const { google } = await import('@tokedex/google');
const { openAiCompatible, xai } = await import('@tokedex/openai-compatible');
const { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } = await import('@tokedex/codecs/openai-chat');
const { createCompiledXaiResponsesClient } = await import('@tokedex/openai-compatible');
const { createCompiledRequestGuard } = await import('@tokedex/codecs/internal/compiled-request-guard');
const { assertPublicRichNativeRequestV2, nativeResponseForPublicRichCellV2 } = await import('./offline-public-rich-gateway-v2.mjs');
const richCells = ${JSON.stringify(richCells)};
const deployments = ${JSON.stringify(deploymentFactsFor(richCells))};

const requests = [];
let anthropicCalls = 0;
let googleCalls = 0;
const tool = { type: 'function', name: 'lookup', description: 'Lookup a city', jsonSchema: {
  type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false,
} };
const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const message = (content, stop_reason) => ({
  id: 'msg_' + (++anthropicCalls), type: 'message', role: 'assistant', model: 'claude-sonnet-5', content,
  stop_reason, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 },
});
const toolSse = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_stream","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":0}}}', '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_stream","name":"lookup","input":{}}}', '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"Brisbane\\"}"}}', '',
  'event: content_block_stop', 'data: {"type":"content_block_stop","index":0}', '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":2}}', '',
  'event: message_stop', 'data: {"type":"message_stop"}', '',
].join('\n');
const anthropicProvider = anthropic({ apiKey: 'synthetic-anthropic-key', maxOutputTokens: 128_000, fetch: async (_url, init) => {
  const body = JSON.parse(String(init.body));
  requests.push(body);
  if (body.stream === true) return new Response(toolSse, { headers: { 'content-type': 'text/event-stream' } });
  const toolId = requests.length === 1 ? 'toolu_buffered' : undefined;
  return json(toolId === undefined
    ? message([{ type: 'text', text: 'Brisbane is ready.' }], 'end_turn')
    : message([{ type: 'tool_use', id: toolId, name: 'lookup', input: { city: 'Brisbane' } }], 'tool_use'));
} });
const rejectedGoogle = google({ apiKey: 'synthetic-google-key', fetch: async () => {
  googleCalls += 1;
  throw new Error('continuation lost Anthropic affinity');
} });

// Internal helper projection over the packed core execution path.
const chatProjection = (router, options = {}) => {
  const request = (input, stream) => decodeChatSdkRequest({ ...input, model: router.routes[0].model, ...(stream ? { stream: true } : {}) });
  return {
    create: async (input) => encodeReplayableChatSdkResponse(await respond(router, request(input, false), options)),
    stream: (input) => encodeReplayableChatSdkStream(streamResponse(router, request(input, true), options)),
  };
};
// The public events of one canonical stream.
async function* responseEvents(router, request, options = {}) {
  for await (const wrapped of streamResponse(router, { ...request, stream: true }, options)) yield wrapped.event;
}
const createRouters = () => {
  const continuation = { store: ir.createInMemoryContinuationLeaseStore(), ownerKey: 'consumer', publicModelGroup: 'aa/sonnet' };
  const anthropicRoute = { provider: anthropicProvider, model: 'claude-sonnet-5', deploymentId: 'anthropic-a' };
  const googleRoute = { provider: rejectedGoogle, model: 'gemini-2.5-flash', deploymentId: 'google-a' };
  return {
    store: continuation.store,
    first: chatProjection(createRouter({ routes: [anthropicRoute, googleRoute] }), { continuation }),
    second: chatProjection(createRouter({ routes: [googleRoute, anthropicRoute] }), { continuation }),
  };
};
const secondTurn = (assistant, toolCallId) => ({ messages: [
  { role: 'user', content: 'Find the city.' }, assistant, { role: 'tool', toolCallId, content: 'Brisbane' },
], tools: [tool] });

const bufferedRouters = createRouters();
const buffered = await bufferedRouters.first.create({ messages: [{ role: 'user', content: 'Find the city.' }], tools: [tool] });
assert.ok(buffered.assistant?.replay, 'buffered response must return the appendable assistant carrier');
const bufferedCall = buffered.assistant.toolCalls[0];
assert.ok(bufferedCall);
assert.deepEqual(ir.continuationLookupReferences({ input: [
  { type: 'message', role: 'user', content: 'Find the city.' }, ...buffered.assistant.replay.items,
  { type: 'function_call_output', callId: bufferedCall.id, output: 'Brisbane' },
] }).map((reference) => reference.key), [{ type: 'tool_call', callId: bufferedCall.id }]);
const bufferedLeases = await bufferedRouters.store.resolve({ ownerKey: 'consumer', publicModelGroup: 'aa/sonnet', keys: [{ type: 'tool_call', callId: bufferedCall.id }] });
assert.equal(bufferedLeases.length, 1, 'tool output must reserve an affinity lease');
assert.deepEqual(bufferedLeases[0].target, { originDeploymentId: 'anthropic-a', providerProfileId: 'anthropic:messages', provider: 'anthropic', continuationDomain: 'anthropic-a', model: 'claude-sonnet-5' });
const bufferedFinal = await bufferedRouters.second.create(secondTurn(buffered.assistant, bufferedCall.id));
assert.equal(bufferedFinal.text, 'Brisbane is ready.');
assert.equal(googleCalls, 0, 'buffered continuation must not attempt Google before Anthropic affinity');

const streamRouters = createRouters();
const stream = [];
for await (const delta of streamRouters.first.stream({ messages: [{ role: 'user', content: 'Find the city.' }], tools: [tool] })) stream.push(delta);
const terminal = stream.at(-1);
assert.ok(terminal?.assistant?.replay, 'stream terminal must return the appendable assistant carrier');
const streamedCall = terminal.assistant.toolCalls[0];
assert.ok(streamedCall);
assert.equal((await streamRouters.store.resolve({ ownerKey: 'consumer', publicModelGroup: 'aa/sonnet', keys: [{ type: 'tool_call', callId: streamedCall.id }] })).length, 1, 'streamed tool output must reserve an affinity lease');
const streamedFinal = await streamRouters.second.create(secondTurn(terminal.assistant, streamedCall.id));
assert.equal(streamedFinal.text, 'Brisbane is ready.');
assert.equal(googleCalls, 0, 'streamed continuation must not attempt Google before Anthropic affinity');

assert.equal(requests.length, 4);
for (const request of [requests[1], requests[3]]) {
  assert.deepEqual(request.messages.map((entry) => entry.role), ['user', 'assistant', 'user']);
  assert.equal(request.messages[1].content[0].type, 'tool_use');
  assert.equal(request.messages[2].content[0].type, 'tool_result');
  assert.equal(request.messages[2].content[0].tool_use_id, request.messages[1].content[0].id);
}

const richWeather = 'Weather in Paris?';
const richResult = '{"tempC":22}';
let completedRichMethodRuns = 0;
let richNativeRequests = 0;
const richMethodRuns = { chatCreate: 0, responsesCreate: 0, chatStream: 0, responsesStream: 0 };
const richToolSchema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
const richChatTool = { type: 'function', name: 'get_weather', description: '', jsonSchema: richToolSchema };
const richResponsesTool = { type: 'function', name: 'get_weather', parameters: richToolSchema };

const richProviders = {
  'openai.direct': {
    credential: ['authorization', 'Bearer synthetic-openai-key'],
    create: (cell, fetch) => openai({ api: cell.providerDialectId === 'openai.responses' ? 'responses' : 'chat_completions', apiKey: 'synthetic-openai-key', fetch }),
  },
  'anthropic.direct': {
    credential: ['x-api-key', 'synthetic-anthropic-key'],
    create: (_cell, fetch) => anthropic({ apiKey: 'synthetic-anthropic-key', maxOutputTokens: 128_000, fetch }),
  },
  'google.direct': {
    credential: ['x-goog-api-key', 'synthetic-google-key'],
    create: (_cell, fetch) => google({ apiKey: 'synthetic-google-key', fetch }),
  },
  'xai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-xai-key'],
    create: (_cell, fetch) => xai({ apiKey: 'synthetic-xai-key', capabilities: ['toolCalling'], fetch }),
  },
  'xai.responses': {
    credential: ['authorization', 'Bearer synthetic-xai-key'],
    // This synthetic rich-replay fixture supplies no raw request carriers.
    create: (_cell, fetch) => createCompiledXaiResponsesClient({ baseUrl: 'https://api.x.ai', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-xai-key' }), fetch, requestGuard: createCompiledRequestGuard([]) }),
  },
  'fireworks.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-fireworks-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference', apiKey: 'synthetic-fireworks-key', capabilities: ['toolCalling'], fetch }),
  },
  'reka-ai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-reka-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'reka-ai', baseUrl: 'https://api.reka.ai', pathPrefix: '/v1', apiKey: 'synthetic-reka-key', capabilities: ['toolCalling'], fetch }),
  },
  'deepinfra.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-deepinfra-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'deepinfra', baseUrl: 'https://api.deepinfra.com', pathPrefix: '/v1/openai', apiKey: 'synthetic-deepinfra-key', capabilities: ['toolCalling'], fetch }),
  },
  'deepseek.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-deepseek-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'deepseek', baseUrl: 'https://api.deepseek.com', pathPrefix: '/v1', apiKey: 'synthetic-deepseek-key', capabilities: ['toolCalling'], fetch }),
  },
  'novita.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-novita-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'novita', baseUrl: 'https://api.novita.ai', pathPrefix: '/openai/v1', apiKey: 'synthetic-novita-key', capabilities: ['toolCalling'], fetch }),
  },
  'minimax.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-minimax-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'minimax', baseUrl: 'https://api.minimax.io', pathPrefix: '/v1', apiKey: 'synthetic-minimax-key', capabilities: ['toolCalling'], fetch }),
  },
  'stepfun.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-stepfun-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'stepfun', baseUrl: 'https://api.stepfun.ai', pathPrefix: '/v1', apiKey: 'synthetic-stepfun-key', capabilities: ['toolCalling'], fetch }),
  },
  'coreweave.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-coreweave-key'],
    create: (cell, fetch) => openAiCompatible({ name: 'coreweave', baseUrl: new URL(cell.nativeUrl).origin, pathPrefix: new URL(cell.nativeUrl).pathname.replace(/\/chat\/completions$/, ''), apiKey: 'synthetic-coreweave-key', capabilities: ['toolCalling'], fetch }),
  },
  'kimi.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-moonshot-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'kimi', baseUrl: 'https://api.moonshot.ai', pathPrefix: '/v1', apiKey: 'synthetic-moonshot-key', capabilities: ['toolCalling'], fetch }),
  },
  'zai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-zai-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'zai', baseUrl: 'https://api.z.ai', pathPrefix: '/api/paas/v4', apiKey: 'synthetic-zai-key', capabilities: ['toolCalling'], fetch }),
  },
  'baseten.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-baseten-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'baseten', baseUrl: 'https://inference.baseten.co', pathPrefix: '/v1', apiKey: 'synthetic-baseten-key', capabilities: ['toolCalling'], fetch }),
  },
  'arcee.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-arcee-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'arcee', baseUrl: 'https://api.arcee.ai', pathPrefix: '/api/v1', apiKey: 'synthetic-arcee-key', capabilities: ['toolCalling'], fetch }),
  },
  'wafer.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-wafer-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'wafer', baseUrl: 'https://pass.wafer.ai', pathPrefix: '/v1', apiKey: 'synthetic-wafer-key', capabilities: ['toolCalling'], fetch }),
  },
  'xiaomi.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-xiaomi-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'xiaomi', baseUrl: 'https://api.xiaomimimo.com', pathPrefix: '/v1', apiKey: 'synthetic-xiaomi-key', capabilities: ['toolCalling'], fetch }),
  },
  // A Foundry resource's Messages endpoint, through the public Anthropic factory.
  // A Foundry resource's v1 Responses API: its resource-scoped origin and path come from the cell.
  'azure.responses': {
    credential: ['authorization', 'Bearer synthetic-azure-key'],
    create: (cell, fetch) => openai({ api: 'responses', apiKey: 'synthetic-azure-key', baseUrl: cell.nativeUrl.replace(/\/v1\/responses$/u, ''), fetch }),
  },
  'upstage.responses': {
    credential: ['authorization', 'Bearer synthetic-upstage-key'],
    create: (_cell, fetch) => openai({ api: 'responses', apiKey: 'synthetic-upstage-key', baseUrl: 'https://api.upstage.ai', fetch }),
  },
  'wafer.responses': {
    credential: ['authorization', 'Bearer synthetic-wafer-key'],
    create: (_cell, fetch) => openai({ api: 'responses', apiKey: 'synthetic-wafer-key', baseUrl: 'https://pass.wafer.ai', fetch }),
  },
  'azure.messages': {
    credential: ['x-api-key', 'synthetic-azure-key'],
    // The inventory's invented resource, as the cell's native URL names it. A
    // non-Anthropic base URL defaults to caller placement; the compiled Foundry
    // client places cache breakpoints itself, so this provider does too.
    create: (cell, fetch) => anthropic({ apiKey: 'synthetic-azure-key', baseUrl: cell.nativeUrl.replace(/\/v1\/messages$/u, ''), promptCachePlacement: 'automatic', maxOutputTokens: 128_000, fetch }),
  },
  'minimax.messages': {
    credential: ['x-api-key', 'synthetic-minimax-key'],
    create: (cell, fetch) => anthropic({
      apiKey: 'synthetic-minimax-key',
      baseUrl: 'https://api.minimax.io/anthropic',
      promptCachePlacement: 'automatic',
      maxOutputTokens: deployments[cell.deploymentId].maxOutputTokens,
      fetch,
    }),
  },
  'meta.messages': {
    credential: ['authorization', 'Bearer synthetic-meta-key'],
    // The compiled Messages host client places cache breakpoints itself, so this provider does too.
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.meta.ai', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-meta-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 524_288, fetch }),
  },
  'zai.messages': {
    credential: ['authorization', 'Bearer synthetic-zai-key'],
    // The compiled Messages host client places cache breakpoints itself, so this provider does too.
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.z.ai/api/anthropic', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-zai-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 128_000, fetch }),
  },
  'baseten.messages': {
    credential: ['authorization', 'Bearer synthetic-baseten-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://inference.baseten.co', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-baseten-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_000, fetch }),
  },
  'alibaba.messages': {
    credential: ['authorization', 'Bearer synthetic-dashscope-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://dashscope-intl.aliyuncs.com/apps/anthropic', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-dashscope-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'verda.messages': {
    credential: ['authorization', 'Bearer synthetic-verda-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://inference.verda.com', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-verda-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'gmi.messages': {
    credential: ['authorization', 'Bearer synthetic-gmi-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.gmi-serving.com', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-gmi-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'friendli-ai.messages': {
    credential: ['authorization', 'Bearer synthetic-friendli-ai-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.friendli.ai/serverless', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-friendli-ai-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'novita.messages': {
    credential: ['authorization', 'Bearer synthetic-novita-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.novita.ai/anthropic', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-novita-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'crusoe.messages': {
    credential: ['authorization', 'Bearer synthetic-crusoe-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://managed-inference-api-proxy.crusoecloud.com', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-crusoe-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'databricks.messages': {
    credential: ['authorization', 'Bearer synthetic-databricks-key'],
    create: (cell, fetch) => anthropic({ baseUrl: cell.nativeUrl.replace(/\/v1\/messages$/u, ''), authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-databricks-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 262_144, fetch }),
  },
  'deepinfra.messages': {
    credential: ['authorization', 'Bearer synthetic-deepinfra-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.deepinfra.com/anthropic', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-deepinfra-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'makora.messages': {
    credential: ['authorization', 'Bearer synthetic-makora-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://inference.makora.com', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-makora-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 262_144, fetch }),
  },
  'bitdeer.messages': {
    credential: ['authorization', 'Bearer synthetic-bitdeer-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api-inference.bitdeer.ai', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-bitdeer-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 131_072, fetch }),
  },
  'togetherai.messages': {
    credential: ['authorization', 'Bearer synthetic-togetherai-key'],
    create: (_cell, fetch) => anthropic({ baseUrl: 'https://api.together.ai', authorize: async (request) => ({ ...request.headers, authorization: 'Bearer synthetic-togetherai-key' }), promptCachePlacement: 'automatic', maxOutputTokens: 1_000_000, fetch }),
  },
  'digitalocean.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-digitalocean-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'digitalocean', baseUrl: 'https://inference.do-ai.run', pathPrefix: '/v1', apiKey: 'synthetic-digitalocean-key', capabilities: ['toolCalling'], fetch }),
  },
  'parasail.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-parasail-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'parasail', baseUrl: 'https://api.parasail.io', pathPrefix: '/v1', apiKey: 'synthetic-parasail-key', capabilities: ['toolCalling'], fetch }),
  },
  'gmi.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-gmi-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'gmi', baseUrl: 'https://api.gmi-serving.com', pathPrefix: '/v1', apiKey: 'synthetic-gmi-key', capabilities: ['toolCalling'], fetch }),
  },
  'togetherai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-togetherai-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'togetherai', baseUrl: 'https://api.together.ai', pathPrefix: '/v1', apiKey: 'synthetic-togetherai-key', capabilities: ['toolCalling'], fetch }),
  },
  'nebius.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-nebius-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'nebius', baseUrl: 'https://api.tokenfactory.nebius.com', pathPrefix: '/v1', apiKey: 'synthetic-nebius-key', capabilities: ['toolCalling'], fetch }),
  },
  'makora.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-makora-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'makora', baseUrl: 'https://inference.makora.com', pathPrefix: '/v1', apiKey: 'synthetic-makora-key', capabilities: ['toolCalling'], fetch }),
  },
  'crusoe.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-crusoe-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'crusoe', baseUrl: 'https://managed-inference-api-proxy.crusoecloud.com', pathPrefix: '/v1', apiKey: 'synthetic-crusoe-key', capabilities: ['toolCalling'], fetch }),
  },
  'thinking-machines.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-tinker-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'thinking-machines', baseUrl: 'https://tinker.thinkingmachines.dev', pathPrefix: '/services/tinker-prod/oai/api/v1', apiKey: 'synthetic-tinker-key', capabilities: ['toolCalling'], fetch }),
  },
  'groq.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-groq-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'groq', baseUrl: 'https://api.groq.com', pathPrefix: '/openai/v1', apiKey: 'synthetic-groq-key', capabilities: ['toolCalling'], fetch }),
  },
  'agnes-ng.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-agnes-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'agnes-ng', baseUrl: 'https://apihub.agnes-ai.com', pathPrefix: '/v1', apiKey: 'synthetic-agnes-key', capabilities: ['toolCalling'], fetch }),
  },
  'hyperbolic.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-hyperbolic-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'hyperbolic', baseUrl: 'https://api.hyperbolic.ai', pathPrefix: '/inference/v1', apiKey: 'synthetic-hyperbolic-key', capabilities: ['toolCalling'], fetch }),
  },
  'tencent.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-tencent-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'tencent', baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com', pathPrefix: '/v1', apiKey: 'synthetic-tencent-key', capabilities: ['toolCalling'], fetch }),
  },
  'inco.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-inco-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'inco', baseUrl: 'https://api.inco.ai', pathPrefix: '/v1', apiKey: 'synthetic-inco-key', capabilities: ['toolCalling'], fetch }),
  },
  'friendli-ai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-friendli-ai-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'friendli-ai', baseUrl: 'https://api.friendli.ai', pathPrefix: '/serverless/v1', apiKey: 'synthetic-friendli-ai-key', capabilities: ['toolCalling'], fetch }),
  },
  'multiverse-computing.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-multiverse-computing-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'multiverse-computing', baseUrl: 'https://api.compactif.ai', pathPrefix: '/v1', apiKey: 'synthetic-multiverse-computing-key', capabilities: ['toolCalling'], fetch }),
  },
  'bitdeer.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-bitdeer-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'bitdeer', baseUrl: 'https://api-inference.bitdeer.ai', pathPrefix: '/v1', apiKey: 'synthetic-bitdeer-key', capabilities: ['toolCalling'], fetch }),
  },
  'sambanova.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-sambanova-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'sambanova', baseUrl: 'https://api.sambanova.ai', pathPrefix: '/v1', apiKey: 'synthetic-sambanova-key', capabilities: ['toolCalling'], fetch }),
  },
  'upstage.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-upstage-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'upstage', baseUrl: 'https://api.upstage.ai', pathPrefix: '/v1', apiKey: 'synthetic-upstage-key', capabilities: ['toolCalling'], fetch }),
  },
  'verda.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-verda-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'verda', baseUrl: 'https://inference.verda.com', pathPrefix: '/v1', apiKey: 'synthetic-verda-key', capabilities: ['toolCalling'], fetch }),
  },
  'sarvam.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-sarvam-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'sarvam', baseUrl: 'https://api.sarvam.ai', pathPrefix: '/v1', apiKey: 'synthetic-sarvam-key', capabilities: ['toolCalling'], fetch }),
  },
  'liquid-ai.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-liquid-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'liquid-ai', baseUrl: 'https://api.liquid.ai', pathPrefix: '/openai/v1', apiKey: 'synthetic-liquid-key', capabilities: ['toolCalling'], fetch }),
  },
  'celeris.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-celeris-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'celeris', baseUrl: 'https://inference.celeris.ai', pathPrefix: '/celeris-1/v1', apiKey: 'synthetic-celeris-key', capabilities: ['toolCalling'], fetch }),
  },
  'meta.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-meta-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'meta', baseUrl: 'https://api.meta.ai', pathPrefix: '/v1', apiKey: 'synthetic-meta-key', capabilities: ['toolCalling'], fetch }),
  },
  'cerebras.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-cerebras-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'cerebras', baseUrl: 'https://api.cerebras.ai', pathPrefix: '/v1', apiKey: 'synthetic-cerebras-key', capabilities: ['toolCalling'], fetch }),
  },
  // The workspace-scoped origin comes from the cell, which resolved it with the synthetic workspace.
  'databricks.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-databricks-key'],
    create: (cell, fetch) => openAiCompatible({ name: 'databricks', baseUrl: new URL(cell.nativeUrl).origin, pathPrefix: new URL(cell.nativeUrl).pathname.replace(/\/chat\/completions$/, ''), apiKey: 'synthetic-databricks-key', capabilities: ['toolCalling'], fetch }),
  },
  // The account-scoped origin comes from the cell, which resolved it with the synthetic account.
  'cloudflare.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-cloudflare-key'],
    create: (cell, fetch) => openAiCompatible({ name: 'cloudflare', baseUrl: new URL(cell.nativeUrl).origin, pathPrefix: new URL(cell.nativeUrl).pathname.replace(/\/chat\/completions$/, ''), apiKey: 'synthetic-cloudflare-key', capabilities: ['toolCalling'], fetch }),
  },
  // A Foundry resource's v1 Chat API: its resource-scoped origin comes from the cell, as Cloudflare's does.
  'azure.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-azure-key'],
    create: (cell, fetch) => openAiCompatible({ name: 'azure', baseUrl: new URL(cell.nativeUrl).origin, pathPrefix: new URL(cell.nativeUrl).pathname.replace(/\/chat\/completions$/, ''), apiKey: 'synthetic-azure-key', capabilities: ['toolCalling'], fetch }),
  },
  'siliconflow.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-siliconflow-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'siliconflow', baseUrl: 'https://api.siliconflow.com', pathPrefix: '/v1', apiKey: 'synthetic-siliconflow-key', capabilities: ['toolCalling'], fetch }),
  },
  'alibaba.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-dashscope-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'alibaba', baseUrl: 'https://dashscope-intl.aliyuncs.com', pathPrefix: '/compatible-mode/v1', apiKey: 'synthetic-dashscope-key', capabilities: ['toolCalling'], fetch }),
  },
  'mistral.openai-compatible': {
    credential: ['authorization', 'Bearer synthetic-mistral-key'],
    create: (_cell, fetch) => openAiCompatible({ name: 'mistral', baseUrl: 'https://api.mistral.ai', pathPrefix: '/v1', apiKey: 'synthetic-mistral-key', capabilities: ['toolCalling'], fetch }),
  },
};

function richProvider(cell) {
  const implementation = deployments[cell.deploymentId].trustedImplementationId;
  const provider = richProviders[implementation];
  assert.ok(provider, 'no installed SDK provider for ' + cell.deploymentId + ' (trusted implementation ' + implementation + ')');
  return provider;
}

function sanitizedNativeRequest(cell, input, init) {
  const headers = new Headers(init?.headers);
  const [credentialName, credentialValue] = richProvider(cell).credential;
  for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key']) {
    assert.equal(headers.get(name), name === credentialName ? credentialValue : null, 'provider must send only its expected synthetic credential');
    headers.delete(name);
  }
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return new Request(url, { method: init?.method, headers, body: init?.body });
}

function richHarness(cell, stream, initialResponsesInput) {
  let turn = 0;
  let fixtureError;
  let replayFacts = initialResponsesInput === true ? { initialResponsesInput: 'single_user_message' } : {};
  const fetch = async (input, init) => {
    turn += 1;
    richNativeRequests += 1;
    assert.ok(turn <= 3, 'each installed SDK API completes exactly three native turns');
    try {
      const deployment = deployments[cell.deploymentId];
      if (deployment.trustedImplementationId === 'minimax.messages') {
        assert.equal(JSON.parse(init.body).max_tokens, deployment.maxOutputTokens, 'uncapped MiniMax Messages request must use the compiled output limit');
      }
      await assertPublicRichNativeRequestV2(cell, sanitizedNativeRequest(cell, input, init), turn, replayFacts, stream);
    } catch (error) {
      fixtureError ??= error;
      throw error;
    }
    return nativeResponseForPublicRichCellV2(cell, turn, stream);
  };
  return {
    router: createRouter({ routes: [{ provider: richProvider(cell).create(cell, fetch), model: cell.upstreamModelId, deploymentId: cell.deploymentId }], retries: { maxAttempts: 1 } }),
    mergeReplayFacts(facts) { replayFacts = { ...replayFacts, ...facts }; },
    fixtureError() { return fixtureError; },
    assertComplete() { assert.equal(turn, 3, 'each installed SDK API performs the closed three-turn replay'); },
  };
}

function richContext(cell, method) {
  return method + ' failed for ' + cell.id + ' (group=' + cell.groupId + ', deployment=' + cell.deploymentId + ', operation=' + cell.operationId + ', canonicalModel=' + cell.canonicalModelId + ', upstreamModel=' + cell.upstreamModelId + ', native=' + cell.providerDialectId + ')';
}

async function richCall(harness, cell, method, invoke) {
  try {
    return await invoke();
  } catch (error) {
    const fixtureError = harness.fixtureError();
    if (fixtureError instanceof Error) throw new Error(richContext(cell, method) + ': ' + fixtureError.message, { cause: fixtureError });
    throw error;
  }
}

function assertGoogleState(cell, item) {
  if (cell.providerDialectId === 'google.generate-content') {
    assert.deepEqual(item.providerState, [{ type: 'google.thought_signature', signature: 'U0lHTkVE', encoding: 'base64' }], 'Google fixture preserves its fixed opaque thought signature');
  } else {
    assert.equal(item.providerState, undefined, 'unsigned native fixtures do not invent provider replay state');
  }
}

function assertFixedResponsesItemId(cell, item, expected) {
  if (cell.providerDialectId === 'openai.responses') assert.equal(item.id, expected, 'native Responses fixture preserves its fixed output item ID');
}

function assertPhasedSummary(items) {
  assert.equal(items.length, 2, 'both native phased messages survive in canonical order');
  assert.deepEqual(items.map((item) => item.phase), ['commentary', 'final_answer']);
  assert.deepEqual(items.map((item, index) => {
    assert.equal(item.type, 'message'); assert.equal(item.role, 'assistant'); assert.equal(item.status, 'completed');
    assert.equal(item.id, 'msg-rich-3-' + index); assert.equal(item.content.length, 1); assert.equal(item.content[0]?.type, 'output_text');
    return item.content[0].text;
  }), ['Preparing the summary. ', 'Summary: Paris is 22C.']);
}

function assertResponseOutput(cell, response, turn) {
  assert.equal(response.status, 'completed', 'installed Responses API completes each fixture turn');
  if (cell.providerDialectId === 'openai.responses' && turn === 3) { assertPhasedSummary(response.output); return {}; }
  assert.equal(response.output.length, 1, 'fixture emits one canonical output item per turn');
  const item = response.output[0];
  assert.ok(item);
  if (turn === 1) {
    assert.equal(item.type, 'function_call', 'first installed Responses turn returns the fixed function call');
    assert.equal(item.callId, 'weather_call_1');
    assert.equal(item.name, 'get_weather');
    assert.equal(item.arguments, '{"city":"Paris"}');
    assert.equal(item.status, 'completed');
    assertFixedResponsesItemId(cell, item, 'fc_weather_1');
    assertGoogleState(cell, item);
    return { responsesFunctionCall: { ...(item.id === undefined ? {} : { id: item.id }), call_id: item.callId } };
  }
  assert.equal(item.type, 'message', 'post-tool installed Responses turns return an assistant message');
  assert.equal(item.status, 'completed');
  assert.equal(item.role, 'assistant');
  assert.equal(item.phase, undefined, 'unphased fixture turns do not invent phase metadata');
  assert.equal(item.content.length, 1);
  assert.equal(item.content[0]?.type, 'output_text');
  assert.equal(item.content[0]?.text, turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.');
  assertFixedResponsesItemId(cell, item, turn === 2 ? 'msg-rich-2' : 'msg-rich-3');
  return turn === 2 ? { responsesAssistantMessage: { ...(item.id === undefined ? {} : { id: item.id }), status: item.status } } : {};
}

function assertChatFunction(cell, response) {
  const calls = response.assistant?.toolCalls;
  const call = calls?.[0];
  assert.ok(call, 'first installed Chat turn returns a function call');
  assert.equal(calls.length, 1);
  if (Array.isArray(response.toolCalls)) assert.deepEqual(response.toolCalls, calls, 'buffered Chat convenience tool calls match its replay carrier');
  assert.equal(call.id, 'weather_call_1');
  assert.equal(call.name, 'get_weather');
  assert.deepEqual(call.arguments, { city: 'Paris' });
  const replayItems = response.assistant?.replay?.items.filter((item) => item.type === 'function_call') ?? [];
  assert.equal(replayItems.length, 1, 'Chat first turn has exactly one canonical function replay item');
  const replay = replayItems[0];
  assert.ok(replay && replay.type === 'function_call', 'Chat returns the appendable canonical function replay item');
  assert.equal(replay.callId, 'weather_call_1');
  assert.equal(replay.name, 'get_weather');
  assert.equal(replay.arguments, '{"city":"Paris"}');
  assert.equal(replay.status, 'completed');
  assertFixedResponsesItemId(cell, replay, 'fc_weather_1');
  assertGoogleState(cell, replay);
  return { call, replayFacts: { responsesFunctionCall: { ...(replay.id === undefined ? {} : { id: replay.id }), call_id: replay.callId } } };
}

function assertChatMessage(cell, response, expected, turn) {
  if (cell.providerDialectId === 'openai.responses' && turn === 3) { assertPhasedSummary(response.assistant?.replay?.items ?? []); return {}; }
  const replay = response.assistant?.replay?.items.find((item) => item.type === 'message');
  assert.ok(replay && replay.type === 'message', 'Chat returns an appendable assistant message replay item');
  assert.equal(replay.role, 'assistant');
  assert.equal(replay.phase, undefined, 'unphased Chat replay does not invent phase metadata');
  assert.equal(replay.status, 'completed');
  assert.ok(Array.isArray(replay.content));
  assert.equal(replay.content[0]?.type, 'output_text');
  assert.equal(replay.content[0]?.text, expected);
  assertFixedResponsesItemId(cell, replay, turn === 2 ? 'msg-rich-2' : 'msg-rich-3');
  return { responsesAssistantMessage: { ...(replay.id === undefined ? {} : { id: replay.id }), status: replay.status } };
}

async function completedResponses(stream) {
  const events = [];
  for await (const event of stream) {
    events.push(event);
    assert.equal(event.type === 'error' || event.type === 'response.failed' || event.type === 'response.incomplete', false, 'installed Responses stream has no unsuccessful terminal');
  }
  const terminals = events.filter((event) => event.type === 'response.completed');
  assert.equal(terminals.length, 1, 'installed Responses stream emits one completed terminal');
  const terminalIndex = events.findIndex((event) => event.type === 'response.completed');
  assert.equal(terminalIndex, events.length - 1, 'installed Responses completion is the final event');
  assert.equal(events.slice(terminalIndex + 1).some((event) => event.type === 'response.output_item.done'), false, 'installed Responses stream emits no completed item after completion');
  const terminal = terminals[0].response;
  const done = new Map();
  for (const event of events) {
    if (event.type !== 'response.output_item.done') continue;
    assert.equal(done.has(event.outputIndex), false, 'installed Responses stream has no duplicate completed output index');
    done.set(event.outputIndex, event.item);
  }
  assert.equal(done.size, terminal.output.length, 'installed Responses stream completes every terminal output item');
  assert.deepEqual(terminal.output.map((_item, index) => done.get(index)), terminal.output, 'installed Responses stream preserves terminal output order');
  const call = terminal.output.find((item) => item.type === 'function_call');
  if (call?.type === 'function_call') {
    assert.equal(events.filter((event) => event.type === 'response.function_call_arguments.delta').map((event) => event.delta).join(''), call.arguments, 'installed Responses stream reconstructs function arguments from deltas');
  }
  const messages = terminal.output.flatMap((item, outputIndex) => item.type === 'message' ? [{ item, outputIndex }] : []);
  const expectedText = messages.map(({ item, outputIndex }) => {
    const expected = item.content.filter((part) => part.type === 'output_text').map((part) => part.text).join('');
    assert.equal(events.filter((event) => event.type === 'response.output_text.delta' && event.outputIndex === outputIndex).map((event) => event.delta).join(''), expected, 'installed Responses stream reconstructs each visible message from its own deltas');
    return expected;
  }).join('');
  assert.equal(events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join(''), expectedText, 'installed Responses stream preserves visible text order across messages');
  return terminal;
}

async function completedChat(stream) {
  let terminal;
  const text = [];
  const toolDeltas = [];
  const finishes = [];
  for await (const delta of stream) {
    terminal = delta;
    if (delta.text !== undefined) text.push(delta.text);
    if (delta.toolCallDelta !== undefined) toolDeltas.push(delta.toolCallDelta);
    if (delta.finishReason !== undefined) finishes.push(delta.finishReason);
  }
  assert.ok(terminal, 'installed Chat stream emits a terminal delta');
  assert.equal(finishes.length, 1, 'installed Chat stream emits exactly one finish terminal');
  assert.ok(terminal.finishReason === 'tool_calls' || terminal.finishReason === 'stop', 'installed Chat stream terminates successfully');
  assert.ok(terminal.assistant?.replay, 'installed Chat stream terminal carries an appendable assistant carrier');
  const call = terminal.assistant.toolCalls[0];
  if (call !== undefined) {
    const matching = toolDeltas.filter((delta) => delta.index === 0);
    assert.ok(matching.length > 0, 'installed Chat stream exposes its tool call through deltas');
    assert.equal(matching.find((delta) => delta.id !== undefined)?.id, call.id);
    assert.equal(matching.find((delta) => delta.name !== undefined)?.name, call.name);
    assert.equal(matching.map((delta) => delta.argumentsChunk ?? '').join(''), JSON.stringify(call.arguments), 'installed Chat stream reconstructs tool arguments from deltas');
  }
  return { response: terminal, text: text.join('') };
}

function richToolChoice(cell, firstTurn) {
  return cell.requiresExplicitToolChoice ? { toolChoice: firstTurn ? { type: 'function', name: 'get_weather' } : 'none' } : {};
}

async function runChatRichReplay(cell, stream) {
  const harness = richHarness(cell, stream, true);
  const method = stream ? 'Chat projection stream' : 'Chat projection create';
  const chat = chatProjection(harness.router);
  const firstResult = stream
    ? await richCall(harness, cell, method, () => completedChat(chat.stream({ messages: [{ role: 'user', content: richWeather }], tools: [richChatTool], ...richToolChoice(cell, true) })))
    : { response: await richCall(harness, cell, method, () => chat.create({ messages: [{ role: 'user', content: richWeather }], tools: [richChatTool], ...richToolChoice(cell, true) })) };
  const first = firstResult.response;
  const { call, replayFacts } = assertChatFunction(cell, first);
  harness.mergeReplayFacts(replayFacts);
  assert.ok(first.assistant?.replay, 'installed Chat first turn returns an appendable assistant carrier');
  const secondInput = { messages: [{ role: 'user', content: richWeather }, first.assistant, { role: 'tool', toolCallId: call.id, content: richResult }], tools: [richChatTool], ...richToolChoice(cell, false) };
  const secondResult = stream ? await richCall(harness, cell, method, () => completedChat(chat.stream(secondInput))) : { response: await richCall(harness, cell, method, () => chat.create(secondInput)) };
  const second = secondResult.response;
  assert.equal(stream ? secondResult.text : second.text, 'Paris is 22C.');
  harness.mergeReplayFacts(assertChatMessage(cell, second, 'Paris is 22C.', 2));
  assert.ok(second.assistant?.replay, 'installed Chat second turn returns its appendable assistant carrier');
  const thirdInput = { messages: [{ role: 'user', content: richWeather }, first.assistant, { role: 'tool', toolCallId: call.id, content: richResult }, second.assistant, { role: 'user', content: 'Summarize it' }], tools: [richChatTool], ...richToolChoice(cell, false) };
  const thirdResult = stream ? await richCall(harness, cell, method, () => completedChat(chat.stream(thirdInput))) : { response: await richCall(harness, cell, method, () => chat.create(thirdInput)) };
  const third = thirdResult.response;
  assert.equal(stream ? thirdResult.text : third.text, (cell.providerDialectId === 'openai.responses' ? 'Preparing the summary. ' : '') + 'Summary: Paris is 22C.');
  assertChatMessage(cell, third, 'Summary: Paris is 22C.', 3);
  harness.assertComplete();
  completedRichMethodRuns += 1;
  if (stream) richMethodRuns.chatStream += 1;
  else richMethodRuns.chatCreate += 1;
}

async function runResponsesRichReplay(cell, stream) {
  const harness = richHarness(cell, stream, false);
  const method = stream ? 'streamResponse' : 'respond';
  const create = async (request) => {
    const { responses } = await respond(harness.router, request);
    assert.equal(responses.length, 1, 'installed respond returns one response');
    return responses[0];
  };
  const first = stream
    ? await richCall(harness, cell, method, () => completedResponses(responseEvents(harness.router, { model: cell.upstreamModelId, input: richWeather, tools: [richResponsesTool], ...richToolChoice(cell, true) })))
    : await richCall(harness, cell, method, () => create({ model: cell.upstreamModelId, input: richWeather, tools: [richResponsesTool], ...richToolChoice(cell, true) }));
  const firstFacts = assertResponseOutput(cell, first, 1);
  harness.mergeReplayFacts(firstFacts);
  const firstCall = first.output[0];
  assert.ok(firstCall?.type === 'function_call');
  const secondInput = [{ type: 'message', role: 'user', content: richWeather }, ...first.output, { type: 'function_call_output', callId: firstCall.callId, output: richResult }];
  const second = stream
    ? await richCall(harness, cell, method, () => completedResponses(responseEvents(harness.router, { model: cell.upstreamModelId, input: secondInput, tools: [richResponsesTool], ...richToolChoice(cell, false) })))
    : await richCall(harness, cell, method, () => create({ model: cell.upstreamModelId, input: secondInput, tools: [richResponsesTool], ...richToolChoice(cell, false) }));
  const secondFacts = assertResponseOutput(cell, second, 2);
  harness.mergeReplayFacts(secondFacts);
  const thirdInput = [...secondInput, ...second.output, { type: 'message', role: 'user', content: 'Summarize it' }];
  const third = stream
    ? await richCall(harness, cell, method, () => completedResponses(responseEvents(harness.router, { model: cell.upstreamModelId, input: thirdInput, tools: [richResponsesTool], ...richToolChoice(cell, false) })))
    : await richCall(harness, cell, method, () => create({ model: cell.upstreamModelId, input: thirdInput, tools: [richResponsesTool], ...richToolChoice(cell, false) }));
  assertResponseOutput(cell, third, 3);
  harness.assertComplete();
  completedRichMethodRuns += 1;
  if (stream) richMethodRuns.responsesStream += 1;
  else richMethodRuns.responsesCreate += 1;
}

for (const cell of richCells) {
  assert.equal(typeof cell.deploymentId, 'string');
  assert.equal(typeof cell.operationId, 'string');
  assert.equal(typeof cell.canonicalModelId, 'string');
  assert.equal(typeof cell.upstreamModelId, 'string');
  assert.deepEqual(cell.parameterValues, cell.providerDialectId === 'google.generate-content'
    ? [{ behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }]
    : ['openai-gpt-5-6-luna-chat', 'openai-gpt-6-luna-chat', 'aa-openai-chat-completions'].includes(cell.groupId)
      ? [{ behaviorContractId: 'behavior.openai.chat-completions.reasoning.v1', parameterId: 'reasoning.effort', value: 'none' }]
      : []);
  await runChatRichReplay(cell, false);
  await runResponsesRichReplay(cell, false);
  await runChatRichReplay(cell, true);
  await runResponsesRichReplay(cell, true);
}
console.log(JSON.stringify({ kind: 'packed-sdk-rich-replay', routeIdentities: richCells.length, completedMethodRuns: completedRichMethodRuns, methodRuns: richMethodRuns, nativeRequests: richNativeRequests }));
`;

// The stream lifecycle scenarios every compiled host passes, and the SDK's
// own, which the workspace tests run on source, here run on the Router the
// installed tarball exports. The roster comes from the scenario definitions,
// not from the fixtures the catalogue happens to have: a scenario whose
// fixture is missing fails the test rather than leaving the roster.
const packedScenarios = [...LIFECYCLE_SCENARIOS, ...SDK_SCENARIOS].map(
  ({ name, fixture }) => ({ name, fixture }),
);
const lifecycleFixtureModels = lifecycleFixtures(COMPILED_PROVIDER_CONFIGURATION);
const compiledScenario = String.raw`
globalThis.fetch = async () => { throw new Error('unexpected global network access'); };
const { Router, streamTools } = await import('tokedex');
const ir = await import('@tokedex/core/ir');
const { createInMemoryResponseContinuationStore } = await import('@tokedex/engine');
const { LIFECYCLE_SCENARIOS } = await import('./engine/src/serving/stream-lifecycle.fixtures.js');
const { SDK_SCENARIOS, requiredScenarioModels, sdkLifecycleHost, sdkProjectionLifecycleHost } = await import('./sdk/src/compiled-router-scenarios.fixtures.js');
const models = requiredScenarioModels([...LIFECYCLE_SCENARIOS, ...SDK_SCENARIOS], ${JSON.stringify(lifecycleFixtureModels)});
const runtime = {
  Router, streamTools,
  createResponseStore: () => createInMemoryResponseContinuationStore(),
  createLeaseStore: () => ir.createInMemoryContinuationLeaseStore(),
};
const host = sdkLifecycleHost(runtime);
const ran = [];
for (const scenario of LIFECYCLE_SCENARIOS) {
  const outcome = scenario.name === 'streams text before late encrypted reasoning reaches its terminal' ? 'completed'
    : scenario.name === 'ends late encrypted reasoning with one provider failure' ? 'failed'
    : scenario.name === 'ends late encrypted reasoning with one premature EOF error' ? 'eof' : undefined;
  await scenario.run(outcome === undefined ? host : sdkProjectionLifecycleHost(runtime, outcome), models.get(scenario.name));
  ran.push(scenario.name);
}
for (const scenario of SDK_SCENARIOS) {
  await scenario.run(runtime, models.get(scenario.name));
  ran.push(scenario.name);
}
console.log(JSON.stringify({ kind: 'packed-compiled-router', ran }));
`;

let installedConsumer: Promise<string> | undefined;

/** Packs the SDK closure once and installs it into an isolated consumer. */
function installConsumer(): Promise<string> {
  return (installedConsumer ??= (async () => {
      temporaryDirectory = await mkdtemp(
        join(tmpdir(), "tokedex-sdk-package-"),
      );
      const consumer = join(temporaryDirectory, "consumer");
      const packed = join(temporaryDirectory, "packed");
      const workerPacked = join(temporaryDirectory, "worker-packed");
      const rejectedWorkerPacked = join(
        temporaryDirectory,
        "existing-worker-packed",
      );
      const engineEntrypoint = join(
        TYPESCRIPT_ROOT,
        "packages",
        "engine",
        "dist",
        "index.js",
      );
      const engineEntrypointBeforePack = await readFile(engineEntrypoint);
      const packageEnvironment = {
        PATH: process.env.PATH ?? "",
        npm_config_ignore_scripts: "true",
        npm_config_manage_package_manager_versions: "false",
      };
      const consumerEnvironment = {
        PATH: process.env.PATH ?? "",
        npm_config_cache_dir: join(temporaryDirectory, "pnpm-cache"),
        npm_config_store_dir: join(temporaryDirectory, "pnpm-store"),
        npm_config_offline: "true",
      };
      await mkdir(consumer);
      await mkdir(packed);

      await mkdir(rejectedWorkerPacked);
      const sentinel = join(rejectedWorkerPacked, "sentinel");
      await writeFile(sentinel, "preserve");
      await assert.rejects(
        run(
          process.execPath,
          [
            "scripts/pack-sdk-dependencies.mjs",
            "--reuse-built",
          ],
          {
            cwd: TYPESCRIPT_ROOT,
            timeout: 180_000,
            env: {
              ...process.env,
              TOKEDEX_SDK_PACK_ARTIFACT_ROOT: rejectedWorkerPacked,
            },
          },
        ),
        /TOKEDEX_SDK_PACK_ARTIFACT_ROOT must name a new directory/,
      );
      assert.equal(
        await readFile(sentinel, "utf8"),
        "preserve",
        "a rejected external pack root must remain untouched",
      );

      // The root test command runs build:refs first. Reuse-built only consumes
      // that caller-owned output; entrypoint existence does not prove freshness.
      const input = stageSyntheticLineage(temporaryDirectory);
      const pack = await run(
        process.execPath,
        [
          "scripts/pack-sdk-dependencies.mjs",
          "--reuse-built",
          "--generated-input-root",
          input,
        ],
        {
          cwd: TYPESCRIPT_ROOT,
          timeout: 180_000,
          env: {
            ...process.env,
            TOKEDEX_SDK_PACK_ARTIFACT_ROOT: workerPacked,
          },
        },
      );
      assert.match(
        pack.stdout,
        /"reuseBuilt":true/,
        "artifact test must use the non-mutating pack mode",
      );
      assert.deepEqual(
        await readFile(engineEntrypoint),
        engineEntrypointBeforePack,
        "reuse-built pack must not mutate shared package output",
      );
      const { stdout: lineage } = await run("tar", [
        "-xzOf", tarball(workerPacked, "provider-runtime-assets"), "package/generated/predecessors.v1.json",
      ]);
      assert.equal(lineage, syntheticLineage);
      for (const packageName of sdkPackages) {
        await pnpm(
          [
            "pack",
            "--pack-destination",
            packed,
            "--dir",
            packageName === "sdk"
              ? "packages/sdk"
              : packageName === "local-llm"
                ? "packages/providers/local-llm"
                : `packages/${packageName}`,
          ],
          TYPESCRIPT_ROOT,
          packageEnvironment,
        );
      }

      const core = await linkedPackageDirectory("@tokedex/core", "0.0.1", PACKAGE_ROOT);
      const saxes = await installedPackageDirectory("saxes", externalPackageVersions.saxes, core);
      const anthropicProvider = await linkedPackageDirectory(
        "@tokedex/anthropic",
        "0.0.1",
        PACKAGE_ROOT,
      );
      const openaiProvider = await linkedPackageDirectory(
        "@tokedex/openai",
        "0.0.1",
        PACKAGE_ROOT,
      );
      const anthropicSdk = await installedPackageDirectory(
        "@anthropic-ai/sdk",
        externalPackageVersions["@anthropic-ai/sdk"],
        anthropicProvider,
      );
      const openaiSdk = await installedPackageDirectory(
        "openai",
        externalPackageVersions.openai,
        openaiProvider,
      );
      const jsonSchemaToTs = await installedPackageDirectory(
        "json-schema-to-ts",
        externalPackageVersions["json-schema-to-ts"],
        anthropicSdk,
      );
      const standardwebhooks = await installedPackageDirectory(
        "standardwebhooks",
        externalPackageVersions.standardwebhooks,
        anthropicSdk,
      );
      const externalPackageSources = [
        ["@anthropic-ai/sdk", anthropicProvider],
        ["openai", openaiProvider],
        ["saxes", core],
        ["xmlchars", saxes],
        ["zod", PACKAGE_ROOT],
        ["json-schema-to-ts", anthropicSdk],
        ["standardwebhooks", anthropicSdk],
        ["@babel/runtime", jsonSchemaToTs],
        ["ts-algebra", jsonSchemaToTs],
        ["@stablelib/base64", standardwebhooks],
        ["fast-sha256", standardwebhooks],
        ["ws", openaiSdk],
      ] as const;
      const externalTarballs = new Map<string, string>();
      for (const [index, [name, source]] of externalPackageSources.entries()) {
        const directory = await installedPackageDirectory(
          name,
          externalPackageVersions[name],
          source,
          true,
        );
        const filename = join(packed, `external-${index}.tgz`);
        await pnpm(["pack", "--out", filename], directory, packageEnvironment);
        externalTarballs.set(name, filename);
      }

      const overrides = Object.fromEntries([
        ...workerPackages.map((name) => [
          `@tokedex/${name}`,
          `file:${tarball(workerPacked, name)}`,
        ]),
        ...sdkPackages.map((name) => [
          name === "sdk" ? "tokedex" : `@tokedex/${name}`,
          `file:${tarball(packed, name)}`,
        ]),
        ...[...externalTarballs].map(([name, filename]) => [
          name,
          `file:${filename}`,
        ]),
      ]);
      const { packageManager } = JSON.parse(
        await readFile(join(TYPESCRIPT_ROOT, "package.json"), "utf8"),
      ) as { readonly packageManager: string };
      await writeFile(
        join(consumer, "package.json"),
        `${JSON.stringify(
          {
            name: "sdk-package-consumer",
            private: true,
            type: "module",
            // Outside the workspace a newer global pnpm would run instead, and it ignores the overrides below.
            packageManager,
            pnpm: { overrides },
          },
          null,
          2,
        )}\n`,
      );
      await pnpm(
        [
          "add",
          "--offline",
          "--ignore-scripts",
          ...sdkPackages.map((name) => tarball(packed, name)),
          ...workerPackages.map((name) => tarball(workerPacked, name)),
          ...externalTarballs.values(),
        ],
        consumer,
        consumerEnvironment,
      );

      for (const packageName of sdkPackages) {
        const installed = await realpath(
          packageName === "sdk"
            ? join(consumer, "node_modules", "tokedex")
            : join(consumer, "node_modules", "@tokedex", packageName),
        );
        assert.ok(
          !installed.startsWith(TYPESCRIPT_ROOT),
          `${packageName} resolved workspace source instead of its packed artifact`,
        );
      }
      for (const packageName of workerPackages) {
        const installed = await realpath(
          join(consumer, "node_modules", "@tokedex", packageName),
        );
        assert.ok(
          !installed.startsWith(TYPESCRIPT_ROOT),
          `${packageName} resolved workspace source instead of its packed artifact`,
        );
      }
      for (const packageName of Object.keys(externalPackageVersions)) {
        const installed = await realpath(
          join(consumer, "node_modules", ...packageName.split("/")),
        );
        assert.ok(
          !installed.startsWith(TYPESCRIPT_ROOT),
          `${packageName} resolved workspace source instead of its packed artifact`,
        );
      }

      const fixtureCompilerOptions = {
        module: ModuleKind.ESNext,
        target: ScriptTarget.ES2022,
      };
      await writeFile(
        join(consumer, "offline-public-rich-gateway-v2.mjs"),
        transpileModule(await readFile(publicRichFixturePath, "utf8"), {
          compilerOptions: fixtureCompilerOptions,
        }).outputText,
      );
      await writeFile(
        join(consumer, "offline-public-rich-stream-v2.js"),
        transpileModule(await readFile(publicRichStreamFixturePath, "utf8"), {
          compilerOptions: fixtureCompilerOptions,
        }).outputText,
      );
      for (const [published, source] of lifecycleFixturePaths) {
        await mkdir(dirname(join(consumer, published)), { recursive: true });
        await writeFile(
          join(consumer, published),
          transpileModule(await readFile(source, "utf8"), {
            compilerOptions: fixtureCompilerOptions,
          }).outputText,
        );
      }
      return consumer;
  })());
}

describe("SDK package artifact", () => {
  it("refuses a lifecycle roster whose fixture the catalogue lacks", () => {
    assert.equal(
      requiredScenarioModels(packedScenarios, lifecycleFixtureModels).size,
      packedScenarios.length,
    );
    const traits = new Set(packedScenarios.map((scenario) => scenario.fixture));
    for (const fixture of traits) {
      const needing = packedScenarios.filter(
        (scenario) => scenario.fixture === fixture,
      );
      assert.throws(
        () =>
          requiredScenarioModels(packedScenarios, {
            ...lifecycleFixtureModels,
            [fixture]: undefined,
          }),
        (error: unknown) =>
          error instanceof Error &&
          needing.every((scenario) =>
            error.message.includes(`"${scenario.name}" needs a ${fixture} model`),
          ),
        `removing ${fixture} fails every scenario that needs it`,
      );
    }
  });

  it("retains Anthropic affinity and replays three tool-history turns through installed SDK APIs", async () => {
    const consumer = await installConsumer();
    await writeFile(join(consumer, "scenario.mjs"), scenario(packedSdkRichCells));
    const execution = await run(process.execPath, ["scenario.mjs"], {
      cwd: consumer,
      timeout: 90_000,
      env: { PATH: process.env.PATH ?? "" },
    });
    const report = execution.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{"kind":"packed-sdk-rich-replay"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // Each route identity runs four SDK methods of three native turns each.
    const routes = packedSdkRichCells.length;
    assert.deepEqual(report, [{
      kind: "packed-sdk-rich-replay",
      routeIdentities: routes,
      completedMethodRuns: routes * 4,
      methodRuns: {
        chatCreate: routes,
        responsesCreate: routes,
        chatStream: routes,
        responsesStream: routes,
      },
      nativeRequests: routes * 12,
    }]);
  });

  it("passes the stream lifecycle scenarios through the installed Router", async () => {
    // A missing fixture fails here, before the install; the consumer also refuses one.
    requiredScenarioModels(packedScenarios, lifecycleFixtureModels);
    const consumer = await installConsumer();
    await writeFile(join(consumer, "compiled-scenario.mjs"), compiledScenario);
    const execution = await run(process.execPath, ["compiled-scenario.mjs"], {
      cwd: consumer,
      timeout: 90_000,
      env: { PATH: process.env.PATH ?? "" },
    });
    const report = execution.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{"kind":"packed-compiled-router"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(report, [{
      kind: "packed-compiled-router",
      ran: packedScenarios.map((scenario) => scenario.name),
    }]);
  });
});
