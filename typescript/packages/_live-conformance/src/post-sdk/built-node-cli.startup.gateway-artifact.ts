// The built Node CLI's startup and admission: obsolete configuration, default
// task metadata and a prior Sonnet 5 turn, request and upstream
// authentication. The other built Node CLI cases are in the sibling
// built-node-cli.*.gateway-artifact.ts files.
import { exerciseCanonicalResponsesAuthGateway, exerciseUpstreamAuthGateway } from './upstream-auth-gateway-fixture.js';
import { createRequire } from 'node:module';
import { exerciseMessagesAuthGateway, messagesAuthPreloadSource } from './messages-auth-gateway-fixture.js';
import assert from 'node:assert/strict';
import { DEFAULT_TASK_TYPE_GATEWAY_CELLS, createDefaultTaskTypeGatewayFixture } from './default-task-type-gateway-fixture.js';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  CLI_ENTRY,
  MASTER_KEY,
  builtCliGateway,
  exerciseBuiltNodeUpstreamAuth,
  registerSharedBuiltCli,
  runtimeBinding,
  spawnBuiltCli,
  stop,
  writeCompiledStore,
} from './built-node-cli-artifact.js';
import type { PostSdkOfflineGatewayCellV2 } from './cohort-v2.js';
import { createExternalGatewayExecutorPortsV2 } from './external-gateway-executor-v2.js';
import { POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2 } from './gateway-cell-fixtures-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { runGatewayArtifactCalls } from './gateway-artifact-run.js';
import type anthropicSdk from '../../../providers/anthropic/node_modules/@anthropic-ai/sdk/index.js';

test('built Node CLI refuses obsolete startup and admin commands without rewriting authentication or opening a listener', async (t) => {
  // Keep every old startup shape and each command entrypoint. Resource verbs
  // share the same store read before dispatch; catalogue preview/apply share
  // the same replacement preflight, which refuses before either can proceed.
  // apply requires a review digest, so it gets a well-formed one to reach the store.
  for (const { runtimeMode, argv } of [
    { runtimeMode: 'compiled', argv: [] },
    { runtimeMode: 'legacy', argv: [] },
    { runtimeMode: undefined, argv: [] },
    { runtimeMode: 'compiled', argv: ['catalogue', 'apply', '--acknowledge', `sha256:${'0'.repeat(64)}`] },
    { runtimeMode: 'compiled', argv: ['keys', 'list'] },
    { runtimeMode: 'compiled', argv: ['master-key', 'rotate'] },
  ] as const) {
    const home = await mkdtemp(join(tmpdir(), 'tokedex-obsolete-cli-'));
    let child: ChildProcess | undefined;
    const abort = () => child?.kill('SIGKILL');
    t.signal.addEventListener('abort', abort, { once: true });
    try {
      await mkdir(join(home, '.tokedex'));
      const path = join(home, '.tokedex', 'config.json');
      const original = JSON.stringify({
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        config: {
          server: { port: 0, masterKey: 'obsolete-cli-master-sentinel' },
          virtualKeys: [{ key: 'obsolete-cli-virtual-sentinel', allowedModels: ['obsolete-address'] }],
          model_list: [{ model_name: 'obsolete-address', litellm_params: { model: 'openai/obsolete-model' } }],
        },
        keys: { OPENAI_API_KEY: 'obsolete-cli-provider-sentinel' },
      }, null, 2);
      await writeFile(path, original);
      const preload = join(home, 'obsolete-startup-preload.mjs');
      await writeFile(preload, "import { Server } from 'node:net'; Server.prototype.listen = () => { throw new Error('obsolete startup attempted listener'); }; globalThis.fetch = async () => { throw new Error('obsolete startup attempted provider dispatch'); };\n");
      const cli = spawnBuiltCli(home, preload, argv);
      child = cli.child;
      const [code] = await once(child, 'close', { signal: t.signal });
      const output = cli.output();
      const label = `${runtimeMode ?? 'unmarked'}/${argv.join(' ') || 'startup'}`;
      assert.equal(await readFile(path, 'utf8'), original, `${label}: refused command changed the stored document`);
      // Startup fails as a startup; a verb refuses through its error envelope as a configuration refusal.
      assert.equal(code, argv.length === 0 ? 1 : 7, `${label}: expected refusal`);
      assert.match(output, /operator configuration must use gateway-operator-config\.v1/u, label);
      assert.doesNotMatch(output, /obsolete-cli-(?:master|virtual|provider)-sentinel|obsolete startup attempted|tokedex-gateway listening/u, label);
    } finally {
      t.signal.removeEventListener('abort', abort);
      if (child !== undefined) await stop(child);
      await rm(home, { recursive: true, force: true });
    }
  }
});

// The default task metadata cases run serially on one built CLI, each on a
// fresh key; the other cases here start their own.
const defaultTaskCli = registerSharedBuiltCli('tokedex-post-sdk-cli-default-task-');

for (const row of DEFAULT_TASK_TYPE_GATEWAY_CELLS) test(`built Node CLI admits Sonnet default task metadata for ${row.clientDialectId}`, async ({ signal }) => {
  const cell = row as unknown as PostSdkOfflineGatewayCellV2;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: false, minCalls: 2, maxCalls: 2, behaviorContractIds: ['behavior.chat.history.v1'] });
  const custom = createDefaultTaskTypeGatewayFixture(row);
  const gateway = await (await defaultTaskCli()).session(cell.id, custom.session);
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
    nativeStream: false, gateway, rawFetch: custom.rawFetch,
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  for (const callNumber of [1, 2]) await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber, validateRequest: () => undefined, signal });
  controller.finalize();
  custom.assertComplete();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [2, 2, 2]);
});

test('built Node CLI drives the selected Sonnet 5 buffered cell to one offline final fetch', async () => {
  const fixture = await runtimeBinding({ groupId: 'anthropic-claude-sonnet-5-messages', stream: false });
  let gatewayDiagnostic = '';
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
    rawFetch: async (requestInput, init) => {
      const request = requestInput instanceof Request ? requestInput : new Request(requestInput, init);
      assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(request.headers.get('x-api-key'), null);
      assert.equal(request.headers.get('anthropic-version'), '2023-06-01');
      const native = await request.clone().json() as {
        model?: unknown;
        messages?: readonly { role?: unknown; content?: unknown }[];
      };
      assert.equal(native.model, 'claude-sonnet-5');
      const prior = native.messages?.[1]?.content;
      if (!Array.isArray(prior) || prior[0] === null || typeof prior[0] !== 'object') {
        throw new Error('native request omitted the prior assistant text turn');
      }
      const priorText = prior[0] as { type?: unknown; text?: unknown; citations?: unknown };
      assert.deepEqual({ type: priorText.type, text: priorText.text }, { type: 'text', text: 'The image is ready.' });
      assert.ok(priorText.citations === undefined || (Array.isArray(priorText.citations) && priorText.citations.length === 0), 'semantic-empty citations must remain absent or empty');
      return Response.json({ id: 'msg-built-cli', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'built Sonnet' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    },
    gateway: builtCliGateway({
      homePrefix: 'tokedex-post-sdk-cli-sonnet-',
      onError: (error) => { gatewayDiagnostic ||= error instanceof Error ? error.message : String(error); },
      drive: async ({ port, publicKey }) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'anthropic/claude-sonnet-5', max_tokens: 32,
            messages: [
              { role: 'user', content: 'Read the image.' },
              { role: 'assistant', content: [{ type: 'text', text: 'The image is ready.', citations: [] }] },
              { role: 'user', content: 'Continue.' },
            ],
          }),
        });
        if (response.status !== 200) {
          gatewayDiagnostic = `built Sonnet CLI returned ${response.status}: ${await response.text()}`;
          throw new Error(gatewayDiagnostic);
        }
        assert.equal((await response.json() as { content?: Array<{ text?: unknown }> }).content?.[0]?.text, 'built Sonnet');
        return 'passed';
      },
    }),
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 1, diagnostic: () => gatewayDiagnostic });
});

test('built Node CLI authenticates native Messages carriers and the official Anthropic client', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tokedex-messages-auth-'));
  let child: ChildProcess | undefined;
  try {
    await writeCompiledStore(home);
    const preload = join(home, 'messages-auth-preload.mjs');
    await writeFile(preload, messagesAuthPreloadSource());
    const cli = spawnBuiltCli(home, preload, [], { ANTHROPIC_API_KEY: POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.ANTHROPIC_API_KEY });
    child = cli.child;
    const port = await cli.waitForListening();
    const baseURL = `http://127.0.0.1:${port}`;
    const token = await exerciseMessagesAuthGateway(baseURL, MASTER_KEY);
    const require = createRequire(new URL('../../../providers/anthropic/package.json', import.meta.url));
    const { default: Anthropic } = require('@anthropic-ai/sdk') as typeof anthropicSdk;
    const client = new Anthropic({ apiKey: token, authToken: null, baseURL, maxRetries: 0 });
    const response = await client.messages.create({ model: 'anthropic/claude-sonnet-5', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(response.content[0]?.type, 'text');
    const stream = await client.messages.create({ model: 'anthropic/claude-sonnet-5', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], stream: true });
    const events = [];
    for await (const event of stream) events.push(event.type);
    assert.ok(events.includes('message_stop'));
  } finally {
    if (child !== undefined) await stop(child);
    await rm(home, { recursive: true, force: true });
  }
});

test('built Node CLI classifies upstream authentication and permission failures as gateway faults', async () => {
  await exerciseBuiltNodeUpstreamAuth(exerciseUpstreamAuthGateway);
});

test('built Node CLI classifies canonical Responses upstream authentication and permission failures', async () => {
  await exerciseBuiltNodeUpstreamAuth(exerciseCanonicalResponsesAuthGateway);
});
