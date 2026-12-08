// What the built Node CLI gateway-artifact files share: starting the built CLI
// behind the offline relay preload, the case bindings, the native fixtures and
// the rich transcript every rich part runs. The cases are split across
// built-node-cli.*.gateway-artifact.ts because a file's cases run in turn and
// files run side by side.
import { createPostSdkArtifactRichRepresentativesV2, createPostSdkArtifactTextStreamRepresentativesV2 } from './artifact-representatives-v2.js';
import { upstreamAuthCalledModels, upstreamAuthPreloadSource, type exerciseUpstreamAuthGateway } from './upstream-auth-gateway-fixture.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, test } from 'vitest';
import { artifactCellTest } from './artifact-cell-test.js';
import { COMPILED_GATEWAY_AUTHORING } from '@tokedex/provider-runtime-assets/compiled-authority';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
export const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import type { ScenarioParameterValue } from '../framework/types.js';
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2, type PostSdkOfflineGatewayCellV2 } from './cohort-v2.js';
import type { PostSdkOfflinePublicTextStreamCellV2 } from './offline-public-text-stream-inventory-v2.js';
import { createExternalGatewayExecutorPortsV2, type ExternalGatewayExecutionV2 } from './external-gateway-executor-v2.js';
import { createExternalGatewayPreloadV2, createPerCallExternalGatewayPreloadV2, perCallBindingV2 } from './external-gateway-preload-v2.js';
import { createBuiltNodeGatewayExecutionV2 } from './built-node-gateway-v2.js';
import { exclusiveRelayCalls, observeBuiltCli } from './built-node-cli-process.js';
import { mintInferenceKey } from '../in-container/mint-inference-key.js';
import { createPublicRichSessionV2, keyedPublicToolCustodyV2 } from './offline-public-rich-gateway-v2.js';
import {
  assertGatewayCellNativeOutputCapV2,
  POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2,
  syntheticCredentialDigestForPredicateV2,
  type GatewayCellFixtureV2,
  type GatewayRequestV2,
  type GatewaySessionV2,
} from './gateway-cell-fixtures-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { gatewayArtifactPartEntries, gatewayArtifactPartOf } from './gateway-artifact-parts.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { createGatewayArtifactBinding } from './gateway-artifact-run.js';

export const MASTER_KEY = 'post-sdk-built-cli-master-0123456789';
export const VERIFIER_ROOT = 'd'.repeat(64);
export const PASSWORD_PEPPER = 'e'.repeat(64);
export const CLI_ENTRY = new URL('../../../gateway/dist/cli.js', import.meta.url);
export const PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2 = createPostSdkArtifactTextStreamRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const PUBLIC_RICH_REPRESENTATIVES_V2 = createPostSdkArtifactRichRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const NATIVE_GOOGLE_BASELINE_CELLS_V2 = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) => cell.providerDialectId === 'google.generate-content');

export async function reservePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
  if (address === null || typeof address === 'string') throw new Error('could not reserve a loopback port');
  return address.port;
}

export async function writeCompiledStore(home: string, port = 0): Promise<void> {
  const { createInstalledCompiledGatewayAuthority } = await import(new URL('../../../gateway/dist/compiled/installed-authority.js', import.meta.url).href);
  const installed = createInstalledCompiledGatewayAuthority();
  // The installed baseline is one frozen value shared by every reader. Each
  // process's home, config and store are written from it independently.
  const generated = installed.initialAdminConfiguration;
  const { computeMasterKeyVerifier } = await import(new URL('../../../gateway/dist/auth/master-key.js', import.meta.url).href);
  await writeFile(
    join(home, 'state.json'),
    JSON.stringify({
      config: {

        server: { port, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, { TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT }) },
      },
      keys: {},

      catalogueAuthoring: COMPILED_GATEWAY_AUTHORING,
      compiledAuthoring: generated.compiledAuthoring,
      adminConfiguration: generated.adminConfiguration,
    }),
  );
  const { createFileDocumentPairStore } = await import(new URL('../../../gateway/dist/config/file-document-pair.js', import.meta.url).href);
  const { createSplitConfigStore } = await import(new URL('../../../gateway/dist/config/split-store.js', import.meta.url).href);
  const store = createSplitConfigStore(createFileDocumentPairStore(join(home, '.tokedex', 'config.json')), { TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT }, installed);
  const state = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, 'state.json'), 'utf8')) as Parameters<typeof store.write>[0];
  await store.write(state);
}

/**
 * Starts the built CLI on the offline preload, collecting its output for
 * diagnostics. Its control journal stays on: minting an inference key is an
 * audited mutation, which a gateway without a journal refuses.
 */
export function spawnBuiltCli(home: string, preload: string, argv: readonly string[] = [], credentials: Readonly<Record<string, string>> = POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2) {
  const child = spawn(process.execPath, [CLI_ENTRY.pathname, ...argv], { env: {
    HOME: home, USERPROFILE: home, TOKEDEX_MASTER_KEY: MASTER_KEY, TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT,
    TOKEDEX_PASSWORD_PEPPER: PASSWORD_PEPPER, TOKEDEX_OBSERVABILITY: 'off',
    ...credentials, NODE_OPTIONS: `--import=${preload}`,
  }, stdio: ['ignore', 'pipe', 'pipe'] as const });
  return observeBuiltCli(child);
}

/** The store-mode CLI refuses its master key on the public routes; the master key mints the key they take. */
function mintPublicKey(port: number): Promise<string> {
  return mintInferenceKey({ baseUrl: `http://127.0.0.1:${port}`, masterKey: MASTER_KEY, name: 'post-sdk-built-cli' });
}

export type SharedBuiltCli = Readonly<{
  gateway: (input: Readonly<{ id: string; request: (publicKey: string) => GatewayRequestV2; assertPublicWire: (publicWire: string) => void; onServed?: (served: Readonly<{ publicKey: string; publicWire: string }>) => void }>) => ExternalGatewayExecutionV2;
  session: (id: string, session: GatewaySessionV2) => Promise<ExternalGatewayExecutionV2>;
  close: () => Promise<void>;
  port: number;
  bindingFile: string;
}>;

/**
 * One built CLI behind the per-call relay preload. Each cell or transcript
 * gets its own inference key, and each call binds its own sealed predicate
 * and relay. Every public request checks the CLI never printed a provider key.
 */
export async function startSharedBuiltCli(homePrefix: string): Promise<SharedBuiltCli> {
  const home = await mkdtemp(join(tmpdir(), homePrefix));
  let child: ChildProcess | undefined;
  const close = async () => {
    if (child !== undefined) await stop(child);
    await rm(home, { recursive: true, force: true });
  };
  try {
    await writeCompiledStore(home);
    const bindingFile = join(home, 'active-call.json');
    const preload = join(home, 'offline-native-preload.mjs');
    await writeFile(preload, createPerCallExternalGatewayPreloadV2({ callBindingFile: bindingFile }));
    const cli = spawnBuiltCli(home, preload);
    child = cli.child;
    const port = await cli.waitForListening();
    const relayCall = exclusiveRelayCalls();
    const executeWithRelay = (id: string, invoke: (signal: AbortSignal) => Promise<'passed' | 'continue'>): ExternalGatewayExecutionV2 => ({
      execute: ({ proxyEndpoint, nativeRequestPredicate, relayCapability, signal }) => relayCall(id, async () => {
        if (cli.child.exitCode !== null || cli.child.signalCode !== null) throw new Error(`the shared built CLI exited (${cli.child.exitCode ?? cli.child.signalCode}) before ${id}:\n${cli.output()}`);
        try {
          await writeFile(bindingFile, perCallBindingV2({ proxyEndpoint, relayCapability, predicate: nativeRequestPredicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicate) }), { mode: 0o600 });
          return await invoke(signal);
        } finally {
          await rm(bindingFile, { force: true });
        }
      }),
    });
    const requestPublicWire = async (id: string, request: GatewayRequestV2, signal: AbortSignal): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:${port}${request.path}`, { method: 'POST', headers: request.headers, body: request.body, signal });
      if (response.status !== 200) throw new Error(`${id} built Node CLI returned ${response.status}: ${await response.text()}`);
      const publicWire = await response.text();
      assert.ok(!cli.output().includes('post-sdk-synthetic-'), 'synthetic provider credential appeared in CLI output');
      return publicWire;
    };
    return {
      close,
      port,
      bindingFile,
      gateway: (input) => executeWithRelay(input.id, async (signal) => {
        const publicKey = await mintPublicKey(port);
        const publicWire = await requestPublicWire(input.id, input.request(publicKey), signal);
        input.assertPublicWire(publicWire);
        input.onServed?.({ publicKey, publicWire });
        return 'passed';
      }),
      session: async (id, session) => {
        const publicKey = await mintPublicKey(port);
        let previousPublicWire: string | undefined;
        return executeWithRelay(id, async (signal) => {
          const request = session.nextRequest(previousPublicWire, publicKey);
          const publicWire = await requestPublicWire(id, request, signal);
          const result = session.assertResponse(publicWire);
          previousPublicWire = publicWire;
          return result;
        });
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * The built Node counterpart of registerSharedDockerGatewayV2: one built CLI
 * that the calling file's cases share, started by the first case that asks for
 * it and stopped after the file. The cases run one at a time: they share its
 * call binding. A start that failed is not kept, so the next case starts one
 * and reports its own error rather than the first case's.
 */
export function registerSharedBuiltCli(homePrefix: string): () => Promise<SharedBuiltCli> {
  let started: Promise<SharedBuiltCli> | undefined;
  afterAll(async () => {
    const cli = await started?.catch(() => undefined);
    started = undefined;
    await cli?.close();
  });
  return () => {
    started ??= startSharedBuiltCli(homePrefix).catch((error: unknown) => {
      started = undefined;
      throw error;
    });
    return started;
  };
}

/** A gateway execution that starts the built CLI behind the relay preload, mints a public key, and hands the running CLI to `drive`. */
export function builtCliGateway(input: Readonly<{
  homePrefix: string;
  drive: (cli: Readonly<{ port: number; publicKey: string; output: () => string }>) => Promise<'passed'>;
  onError?: (error: unknown) => void;
}>): ExternalGatewayExecutionV2 {
  return { execute: async ({ proxyEndpoint, nativeRequestPredicate, relayCapability, signal }) => {
    let home: string | undefined;
    let child: ChildProcess | undefined;
    let cancelled = signal.aborted;
    const abort = () => { cancelled = true; if (child !== undefined) void stop(child); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (cancelled) throw new Error('built CLI gateway startup cancelled');
      home = await mkdtemp(join(tmpdir(), input.homePrefix));
      if (cancelled) throw new Error('built CLI gateway startup cancelled');
      await writeCompiledStore(home);
      if (cancelled) throw new Error('built CLI gateway startup cancelled');
      const preload = join(home, 'offline-native-preload.mjs');
      const preloadSource = createExternalGatewayPreloadV2({ proxyEndpoint, relayCapability, predicate: nativeRequestPredicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicate) });
      assert.doesNotMatch(preloadSource, /post-sdk-synthetic-openai-key/u);
      await writeFile(preload, preloadSource);
      const cli = spawnBuiltCli(home, preload);
      child = cli.child;
      if (cancelled) throw new Error('built CLI gateway startup cancelled');
      const port = await cli.waitForListening({ signal });
      return await input.drive({ port, publicKey: await mintPublicKey(port), output: cli.output });
    } catch (error) {
      input.onError?.(error);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      if (child !== undefined) await stop(child);
      if (home !== undefined) await rm(home, { recursive: true, force: true });
    }
  } };
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      once(child, 'exit').then(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (child.exitCode === null) child.kill('SIGKILL');
}

export function runtimeBinding(input: Readonly<{ groupId: string; stream: boolean; minCalls?: number; maxCalls?: number; behaviorContractIds?: readonly string[]; parameterValues?: readonly ScenarioParameterValue[] }> = { groupId: 'openai-gpt-5-6-luna-chat', stream: true }): ReturnType<typeof createGatewayArtifactBinding> {
  return createGatewayArtifactBinding({ ...input, artifact: 'built Node gateway', reviewId: 'review.post-sdk.built-cli.test', caseId: 'post-sdk.current-config.openai-chat.built-cli.v2', budgetId: 'budget.post-sdk.built-cli' });
}

export function nativeResponseForCell(cell: PostSdkOfflineGatewayCellV2): Response {
  const headers = { 'content-type': 'application/json' };
  if (cell.providerDialectId === 'openai.chat-completions') {
    const body = { id: 'chatcmpl-post-sdk', object: 'chat.completion', created: 1, model: cell.model, choices: [{ index: 0, message: { role: 'assistant', content: 'offline' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    if (!cell.stream) return Response.json(body);
    const chunk = { id: body.id, object: 'chat.completion.chunk', created: 1, model: cell.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'offline' }, finish_reason: null }] };
    const terminal = { id: body.id, object: 'chat.completion.chunk', created: 1, model: cell.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: body.usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (cell.providerDialectId === 'openai.responses') {
    const body = { id: 'resp-post-sdk', object: 'response', created_at: 1, model: cell.model, status: 'completed', output: [{ type: 'message', id: 'msg-post-sdk', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    if (!cell.stream) return Response.json(body);
    const delta = { type: 'response.output_text.delta', sequence_number: 1, response_id: body.id, item_id: 'msg-post-sdk', output_index: 0, content_index: 0, delta: 'offline', logprobs: [] };
    return new Response(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...body, status: 'in_progress', output: [] } })}\n\nevent: response.output_text.delta\ndata: ${JSON.stringify(delta)}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 2, response: body })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (cell.providerDialectId === 'anthropic.messages') {
    const body = { id: 'msg-post-sdk', type: 'message', role: 'assistant', model: cell.model, content: [{ type: 'text', text: 'offline' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!cell.stream) return Response.json(body);
    const frames = [
      ['message_start', { type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'offline' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
      ['message_stop', { type: 'message_stop' }],
    ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
    return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  }
  const body = { responseId: 'gemini-post-sdk', modelVersion: cell.model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'offline' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  return cell.stream
    ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    : Response.json(body, { headers });
}

export function nativeFixtureCell(cell: PostSdkOfflinePublicTextStreamCellV2): GatewayCellFixtureV2 {
  return { model: cell.upstreamModelId, providerId: cell.providerId, providerDialectId: cell.providerDialectId, clientDialectId: cell.clientDialectId, stream: cell.stream };
}

export function publicFixtureCell(cell: PostSdkOfflinePublicTextStreamCellV2): GatewayCellFixtureV2 {
  return { model: cell.publicModelId, providerId: cell.providerId, providerDialectId: cell.providerDialectId, clientDialectId: cell.clientDialectId, stream: cell.stream };
}

/**
 * The cells the launcher runs, each on a gateway of its own. Every sealed cell
 * runs, because the launcher's own code (the preload it writes, its check of
 * the public response) differs by provider dialect and by buffered or
 * streamed. The Chat-client cross-dialect pair runs too: it shows the launcher
 * reads a response in the client's dialect. The Messages-client pair adds
 * nothing of the launcher's to those, and the sealed relay matrix serves its
 * Group, buffered and streamed, on one gateway.
 */
const LAUNCHER_CELLS_V2 = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) =>
  cell.id !== 'anthropic-messages-to-openai-chat-buffered' && cell.id !== 'anthropic-messages-to-openai-chat-streamed');

/**
 * Registers, in the calling part file, its share of the cells the extracted
 * built Node gateway launcher drives; the file's name picks the share
 * (gateway-artifact-parts.ts). Each cell has its own budget, and up to
 * AA_ARTIFACT_CELL_CONCURRENCY of them run at once (artifact-cell-test.ts).
 */
export function registerBuiltNodeLauncherPartV2(partFileUrl: string): void {
  const cells = gatewayArtifactPartEntries(LAUNCHER_CELLS_V2, gatewayArtifactPartOf(partFileUrl), (cell) => cell.id);
  describe('extracted built Node gateway launcher drives every sealed offline final fetch', () => {
    for (const cell of cells) artifactCellTest(cell.id, async () => {
      const fixture = await runtimeBinding({ groupId: cell.groupId, stream: cell.stream });
      const ports = createExternalGatewayExecutorPortsV2({
        compiled: fixture.compiled,
        caseBinding: fixture.caseBinding,
        binding: fixture.portBinding,
        nativeStream: cell.stream,
        gateway: createBuiltNodeGatewayExecutionV2(cell),
        rawFetch: async (input, init) => { await assertGatewayCellNativeOutputCapV2(cell, input instanceof Request ? input : new Request(input, init)); return nativeResponseForCell(cell); },
      });
      const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
      const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
      await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
      controller.finalize();
      const evidence = createFinalEvidenceV2(controller);
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
    });
  });
}

/**
 * Registers, in the calling part file, its share of the public rich
 * transcripts; the file's name picks the share (gateway-artifact-parts.ts).
 * One built CLI serves the part's transcripts one at a time, each on its own
 * inference key, as the transcripts file's are.
 */
export function registerBuiltNodeRichPartV2(partFileUrl: string): void {
  const shared = registerSharedBuiltCli('tokedex-post-sdk-cli-rich-');
  for (const cell of gatewayArtifactPartEntries(PUBLIC_RICH_REPRESENTATIVES_V2, gatewayArtifactPartOf(partFileUrl), (entry) => entry.id)) {
    test(`built Node CLI verifies ${cell.id} across three public turns`, async ({ signal }) => verifyBuiltNodeRichTranscriptV2(cell, await shared(), signal));
  }
}

/** `signal` is the case's own, so that a case Vitest gives up on stops its calls and releases the shared CLI. */
async function verifyBuiltNodeRichTranscriptV2(cell: (typeof PUBLIC_RICH_REPRESENTATIVES_V2)[number], shared: SharedBuiltCli, signal: AbortSignal): Promise<void> {
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: false, minCalls: 3, maxCalls: 3, behaviorContractIds: cell.behaviorContractIds, parameterValues: cell.parameterValues });
  const session = createPublicRichSessionV2(cell, keyedPublicToolCustodyV2(fixture.compiled, cell.groupId));
  let fixtureAssertion: unknown;
  const gateway = await shared.session(cell.id, {
    nextRequest: (previous, publicKey) => {
      try { return session.nextRequest(previous, publicKey); }
      catch (error) { fixtureAssertion = error; throw error; }
    },
    assertResponse: (wire) => {
      try { return session.assertResponse(wire); }
      catch (error) { fixtureAssertion = error; throw error; }
    },
  });
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: false, gateway,
    rawFetch: async (input, init) => {
      try { return await session.nativeResponse(input instanceof Request ? input : new Request(input, init)); }
      catch (error) { fixtureAssertion = error; throw error; }
    },
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  try {
    for (const callNumber of [1, 2, 3]) await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber, validateRequest: () => undefined, signal });
    controller.finalize();
    session.assertComplete();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [3, 3, 3]);
  } catch (error) {
    // This assertion concerns only the runner-authored synthetic transcript;
    // controller receipts and runtime errors retain their closed redaction.
    if (fixtureAssertion instanceof assert.AssertionError) throw fixtureAssertion;
    throw error;
  }
}

export async function exerciseBuiltNodeUpstreamAuth(exercise: typeof exerciseUpstreamAuthGateway): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'tokedex-upstream-auth-'));
  let child: ChildProcess | undefined;
  try {
    await writeCompiledStore(home);
    const preload = join(home, 'preload.mjs');
    await writeFile(preload, upstreamAuthPreloadSource());
    const cli = spawnBuiltCli(home, preload, [], {
      OPENAI_API_KEY: 'synthetic-openai-key', ANTHROPIC_API_KEY: 'synthetic-anthropic-key',
    });
    child = cli.child;
    const port = await cli.waitForListening();
    await exercise(`http://127.0.0.1:${port}`, MASTER_KEY, upstreamAuthCalledModels(COMPILED_PROVIDER_CONFIGURATION));
  } finally {
    if (child !== undefined) await stop(child);
    await rm(home, { recursive: true, force: true });
  }
}
