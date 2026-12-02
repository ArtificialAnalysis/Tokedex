import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sealArtifact } from '@tokedex/provider-configuration';
import { describe, onTestFinished, test } from 'vitest';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createInMemorySpendStore, type SpendSettlement } from '@tokedex/ports';

import { isGatewayError } from '@tokedex/engine';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { StoreState } from '../config/store-state.js';
import { initialStoreState, nextStoreState } from '../config/store-state.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { unchangedStoreStateGuard } from '../config/store.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminConfiguration, narrowAdminConfiguration, verifyAdminPublication } from './admin-configuration.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore, createCompiledQualificationDepsFromStore } from './from-store.js';
import { createAccessAuthorityHolder } from '../access/authority-holder.js';
import { userManagementOver } from '../limits/limits.fixtures.js';
import { EMPTY_LIMITS } from '../limits/snapshot.js';
import { openSpendLedger } from '../limits/ledger.js';
import { compactInstalledAuthority } from './admin-authoring.fixtures.js';
import { reviewedCredentialNames } from './operator/credentials.js';
import { OperatorDeclarationError, type OperatorModelProblem } from './operator/declarations.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { qualifiedOperatorFixtureState } from './operator/qualification.fixtures.js';
import { QUALIFICATION_CHECKS, QUALIFICATION_FAILURES, narrowOperatorQualification, operatorCredentialBinding, operatorDeclarationRevision } from './operator/qualification-state.js';
import { narrowOperatorDeclaration } from './operator/declarations.js';
import { confirmQualificationAccounting } from './operator/qualification-accounting.js';
import { NativeQualificationFailure } from './operator/qualification-suite.js';

const ENV = testEnv({ OPENAI_API_KEY: 'reviewed-secret', AA_OPERATOR_KEY_VLLM: 'operator-secret' });
// The compact authority is cut from the test catalogue, which this file also reads directly.
const installed = compactInstalledAuthority([
  'openai-fixture-openai-responses-namespace-chat', 'openai-fixture-openai-responses-namespace-responses', 'anthropic-fixture-openai-responses-namespace-messages',
  'openai-fixture-openai-chat-none-tools-chat', 'anthropic-fixture-anthropic-manual-budget-alias-messages',
  'openai-fixture-openai-responses-native-chat', 'openai-fixture-openai-responses-native-responses', 'anthropic-fixture-openai-responses-native-messages',
]);
const RESERVED = reviewedCredentialNames(testCatalogue().compiled.deployments, trustedBindingCredentials());
const PRIVATE_ON = { allowPrivateNetworkOrigins: true };

function initial(customModels?: readonly unknown[]): StoreState {
  return initializeAdminState({
    config: {  server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  }, installed, undefined, customModels);
}

const manager = (policy = PRIVATE_ON) => createAdminCustomModelManager(installed, { policy, reservedCredentialNames: RESERVED });
const legacyQwen = { publicModelId: 'my-qwen', baseUrl: 'http://vllm.test:8000', upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', protocol: 'openai.chat-completions' as const, credential: { environment: 'AA_OPERATOR_KEY_VLLM' } };
const qwen = { ...legacyQwen, price: { free: true } };

function refusal(run: () => unknown): readonly OperatorModelProblem[] {
  try {
    run();
  } catch (error) {
    if (error instanceof OperatorDeclarationError) return error.problems;
    throw error;
  }
  assert.fail('expected the declaration to be refused');
}

test('a custom model is published through the admin configuration and verified like any admin edit', () => {
  const added = manager().add(initial(), qwen);
  assert.deepEqual(added.adminConfiguration?.customModels, [{ ...qwen, listed: true, qualification: { status: 'pending' } }]);
  assert.doesNotThrow(() => verifyAdminPublication(added.adminConfiguration!, added.compiledAuthoring, installed.authoring));
  assert.deepEqual(narrowAdminConfiguration(JSON.parse(JSON.stringify(added.adminConfiguration))), added.adminConfiguration, 'the saved shape reloads exactly');
  const tampered = { ...added.adminConfiguration!, customModels: [{ ...qwen, baseUrl: 'https://elsewhere.example.com', listed: true }] };
  assert.throws(() => verifyAdminPublication(tampered, added.compiledAuthoring, installed.authoring), /binding digest/u, 'an edit outside the admin API breaks the publication');
  assert.deepEqual(initial().adminConfiguration?.customModels, undefined, 'a store without custom models keeps its existing digests');
});

test('a static problem refuses the edit and saves nothing', () => {
  const state = initial();
  const problems = refusal(() => manager().add(state, { ...qwen, credential: { environment: 'AWS_SECRET_ACCESS_KEY' } }));
  assert.deepEqual(problems.map((problem) => problem.code), ['credential_not_allowed']);
  assert.deepEqual(refusal(() => manager({ allowPrivateNetworkOrigins: false }).add(state, qwen)).map((problem) => problem.code), ['origin_not_allowed']);
  const once = manager().add(state, qwen);
  assert.deepEqual(refusal(() => manager().add(once, { ...qwen, publicModelId: 'MY-QWEN' })).map((problem) => [problem.index, problem.publicModelId, problem.code]), [[1, 'MY-QWEN', 'duplicate_public_model_id']]);
  assert.deepEqual(manager().remove(once, 'my-qwen').adminConfiguration?.customModels, undefined);
  assert.throws(() => manager().remove(once, 'missing'), /custom model does not exist/u);
});


test('qualification state accepts only closed diagnostics and safe-integer caps', () => {
  const editor = manager();
  const pending = editor.add(initial(), { ...qwen, price: { free: true } });
  const declaration = narrowOperatorDeclaration(pending.adminConfiguration!.customModels![0]);
  assert.ok(typeof declaration !== 'string');
  const runId = '00000000-0000-4000-8000-000000000001';
  const testing = editor.startQualification(pending, qwen.publicModelId, { runId, revision: operatorDeclarationRevision(declaration), credentialBinding: 'none', capNanoUsd: Number.MAX_SAFE_INTEGER });
  for (const failure of QUALIFICATION_FAILURES) for (const failedCheck of QUALIFICATION_CHECKS) {
    const failed = editor.finishQualification(testing, qwen.publicModelId, { runId, credentialBinding: 'none', completedAt: 1, failure, failedCheck });
    const stored = narrowOperatorDeclaration(failed.adminConfiguration!.customModels![0]);
    assert.ok(typeof stored !== 'string');
    assert.equal(stored.qualification?.failure, failure);
    assert.equal(editor.list(failed)[0]!.qualification?.failedCheck, failedCheck);
    assert.deepEqual(narrowOperatorQualification(stored.qualification), stored.qualification);
    for (const patch of [{ failure: 'provider-freeform' }, { failedCheck: 'provider-check' }, { failure: 'protocol_mismatch', failedCheck: undefined }, { upstreamBody: 'private' }, { capNanoUsd: Number.MAX_SAFE_INTEGER + 1 }, { status: 'enabled' }, { status: 'testing' }]) {
      assert.equal(typeof narrowOperatorQualification({ ...stored.qualification, ...patch }), 'string');
    }
  }
});

test('qualification confirms four durable normal settlements with exact endpoint price identity, usage, attribution and cap', async () => {
  const requestIds = ['qualification-a', 'qualification-b', 'qualification-c', 'qualification-d'];
  const entries: readonly SpendSettlement[] = requestIds.map((requestId) => ({
    settlementId: `${requestId}:1`, kind: 'attempt', requestId, admittedAt: 1, settledAt: 2,
    scopes: [{ kind: 'key', id: 'synthetic-key' }, { kind: 'workspace', id: 'synthetic-workspace' }, { kind: 'user', id: 'synthetic-user' }],
    deploymentId: 'synthetic-deployment', provider: 'operator', model: 'invented-upstream', priceSource: 'deployment', priceVersion: 'deployment:semantic-revision',
    costNanoUsd: 379_000, pricing: 'priced', usage: { inputTokens: 113, outputTokens: 17 },
  }));
  const identity = { requestIds, keyId: 'synthetic-key', workspaceId: 'synthetic-workspace', userId: 'synthetic-user',
    deploymentId: 'synthetic-deployment', upstreamModelId: 'invented-upstream', priceVersion: 'deployment:semantic-revision', capNanoUsd: 2_000_000 };
  const { usage: _usage, ...withoutUsage } = entries[0]!;
  const cases: readonly (readonly SpendSettlement[])[] = [entries, [], entries.slice(0, 3), [...entries, { ...entries[0]!, settlementId: `${requestIds[0]}:2` }], [withoutUsage, ...entries.slice(1)],
    ...(['estimated', 'unpriced', 'none'] as const).map((pricing) => [{ ...entries[0]!, pricing }, ...entries.slice(1)]),
    ...([{ deploymentId: 'other-endpoint' }, { model: 'differently-billed-model' }, { priceSource: 'catalogue' }, { priceVersion: 'changed-revision' },
      { usage: { inputTokens: 0, outputTokens: 0 } }, { usage: { inputTokens: 113, outputTokens: 129 } },
      { scopes: [{ kind: 'key' as const, id: identity.keyId }] }]).map((patch) => [{ ...entries[0]!, ...patch }, ...entries.slice(1)])];
  for (const [index, seed] of cases.entries()) {
    const spend = createInMemorySpendStore({ now: () => 1000 });
    const ledger = await openSpendLedger({ store: spend, mode: 'authoritative', now: () => 1000 });
    try {
      for (const entry of seed) ledger.settle(entry);
      const confirm = () => confirmQualificationAccounting({ ...identity, ledger, spend });
      if (index === 0) {
        assert.deepEqual(await confirm(), { calls: 4, costNanoUsd: 1_516_000 });
        assert.deepEqual(await confirmQualificationAccounting({ ...identity, ledger, spend, capNanoUsd: 1_516_000 }), { calls: 4, costNanoUsd: 1_516_000 });
        assert.deepEqual(await confirmQualificationAccounting({ ...identity, ledger, spend, capNanoUsd: Number.MAX_SAFE_INTEGER }), { calls: 4, costNanoUsd: 1_516_000 });
        assert.equal((await spend.settlements({ scope: { kind: 'key', id: identity.keyId }, limit: 5 })).length, 4);
        await assert.rejects(confirmQualificationAccounting({ ...identity, ledger, spend, capNanoUsd: 1_515_999 }), NativeQualificationFailure);
        await assert.rejects(confirmQualificationAccounting({ ...identity, ledger, spend, maximumOutputTokens: 16 }), NativeQualificationFailure, 'reported usage must not exceed the admitted profile ceiling');
        await assert.rejects(confirmQualificationAccounting({ ...identity, ledger, spend, requestIds: [...requestIds.slice(0, 3), requestIds[0]!] }), NativeQualificationFailure);
      } else await assert.rejects(confirm(), NativeQualificationFailure, `invalid ordinary accounting case ${index}`);
    } finally { await ledger.close(); }
  }
});

test('pending and failed qualification do not serve, and enabled evidence binds its revision, credential and suite across reloads', async () => {
  const upstream = await openAiUpstream();
  const editor = manager();
  try {
    const authored = { ...qwen, baseUrl: `http://vllm.test:${upstream.port}/qualification-base-sentinel`, price: { input: '2', output: '9' } };
    const pending = editor.add(initial(), authored);
    const declaration = narrowOperatorDeclaration(pending.adminConfiguration!.customModels![0]);
    assert.ok(typeof declaration !== 'string');
    const revision = operatorDeclarationRevision(declaration);
    const credentialBinding = operatorCredentialBinding(declaration, pending, ENV);
    const start = { revision, credentialBinding, runId: '00000000-0000-4000-8000-000000000001', capNanoUsd: 100_000_000 };
    assert.equal((await served(pending, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    assert.equal(upstream.calls(), 0);
    assert.throws(() => editor.add(initial(), { ...authored, qualification: { status: 'enabled' } }), /server-owned/);
    const testing = editor.startQualification(pending, qwen.publicModelId, start);
    assert.throws(() => editor.startQualification(testing, qwen.publicModelId, { ...start, runId: '00000000-0000-4000-8000-000000000002' }), /already running/);
    assert.equal((await served(testing, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    const holder = createAccessAuthorityHolder({ storeId: 'qualification-test', revision: 0, keys: new Map(), workspaces: null, limits: EMPTY_LIMITS });
    const userManagement = await userManagementOver(holder, Date.now);
    const candidateOptions = { state: testing, baseEnv: ENV, authority: resolveAdminState(testing, installed),
      userManagement, operatorModels: { policy: PRIVATE_ON } };
    const claim = { publicModelId: qwen.publicModelId, runId: start.runId, revision };
    const candidateDeps = await createCompiledQualificationDepsFromStore(candidateOptions, claim);
    assert.equal(candidateDeps.userManagement?.access, holder, 'private candidates retain the gateway-owned access holder');
    assert.equal(candidateDeps.observability, undefined, 'private candidates do not forward raw captured errors');
    assert.equal(candidateDeps.observabilityEnabled, false);
    assert.equal(candidateDeps.upstreamErrorMessages, false);
    const candidate = createCompiledGatewayApp(candidateDeps);
    try {
      assert.deepEqual(candidate.runtime.unreviewedDiscovery().map((model) => model.publicModelId), [qwen.publicModelId]);
      for (const altered of [{ ...claim, revision: 'changed' }, { ...claim, runId: '00000000-0000-4000-8000-000000000002' }]) {
        await assert.rejects(createCompiledQualificationDepsFromStore(candidateOptions, altered), /exact run/);
      }
      await assert.rejects(createCompiledQualificationDepsFromStore({ ...candidateOptions, baseEnv: testEnv({ AA_OPERATOR_KEY_VLLM: 'rotated-synthetic' }) }, claim), /exact run/);
      await assert.rejects(createCompiledQualificationDepsFromStore({ ...candidateOptions, state: pending }, claim), /exact run/);
      const { userManagement: _access, ...unguarded } = candidateOptions;
      await assert.rejects(createCompiledQualificationDepsFromStore(unguarded, claim), /normal workspace authentication and limits/);
      assert.equal(upstream.calls(), 0, 'candidate admission never probes the endpoint or publishes the candidate live');
      assert.equal((await served(testing, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    } finally { await candidate.runtime.close(); }
    const failed = editor.finishQualification(testing, qwen.publicModelId, { runId: start.runId, credentialBinding, completedAt: 1, failure: 'cancelled' });
    assert.equal(editor.list(failed)[0]!.qualification?.status, 'failed');
    assert.equal((await served(failed, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    assert.equal(upstream.calls(), 0);
    const retry = { ...start, runId: '00000000-0000-4000-8000-000000000003' };
    const enabled = editor.finishQualification(editor.startQualification(failed, qwen.publicModelId, retry), qwen.publicModelId,
      { runId: retry.runId, credentialBinding, completedAt: 2 });
    const reloaded = { ...enabled, adminConfiguration: narrowAdminConfiguration(JSON.parse(JSON.stringify(enabled.adminConfiguration))) };
    assert.equal((await served(reloaded, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 200);
    assert.equal(upstream.calls(), 1);
    assert.doesNotMatch(JSON.stringify(editor.list(enabled)), /credentialBinding|environment:|operator-secret|qualification-base-sentinel/, 'admin evidence does not expose credential identities or URL paths');
    const edited = editor.replace(enabled, qwen.publicModelId, revision, { ...authored, price: { input: '2', output: '10' } });
    assert.equal(editor.list(edited)[0]!.qualification?.status, 'pending');
    assert.equal((await served(edited, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    assert.throws(() => editor.replace(edited, qwen.publicModelId, revision, authored), /changed/);
    assert.throws(() => editor.finishQualification(edited, qwen.publicModelId, { runId: retry.runId, credentialBinding, completedAt: 3 }), /no longer current/);
    const stale = editor.finishQualification(testing, qwen.publicModelId, { runId: start.runId, credentialBinding: 'environment:rotated', completedAt: 4 });
    assert.equal(editor.list(stale)[0]!.qualification?.failure, 'stale');
    assert.equal((await served(stale, PRIVATE_ON, []).chat(qwen.publicModelId)).status, 404);
    assert.equal(upstream.calls(), 1, 'no pending, failed, stale or edited state dispatches');
    assert.doesNotThrow(() => verifyAdminPublication(enabled.adminConfiguration!, enabled.compiledAuthoring, installed.authoring));
    const missingPrice = initial([legacyQwen]);
    assert.throws(() => editor.startQualification(missingPrice, qwen.publicModelId, { ...start, revision: editor.list(missingPrice)[0]!.revision! }), /prices or explicit free/);
  } finally { await upstream.close(); }
});



async function openAiUpstream() {
  let calls = 0;
  const server = createServer((request, response) => {
    calls += 1;
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, calls: () => calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

function served(state: StoreState, policy: typeof PRIVATE_ON, disabled: OperatorModelProblem[]) {
  const logs: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
    state, baseEnv: ENV, authority: installed.resolve(state), installed: installed.authority,
    logger: (entry) => logs.push(entry),
    // Reviewed OpenAI traffic goes to a stand-in through the gateway's own fetch port.
    fetchImpl: async () => new Response(JSON.stringify({ id: 'chatcmpl-reviewed', object: 'chat.completion', created: 1, model: 'fixture-openai-chat-none-tools', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'reviewed' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { headers: { 'content-type': 'application/json' } }),
    operatorModels: { policy, resolve: toLoopback, onDisabled: (problem) => disabled.push(problem) },
  }));
  const chat = (model: string) => app.request(new Request('http://gateway.test/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
  }));
  const status = async () => ((await (await app.request(new Request('http://gateway.test/v1/compiled/custom-models', { headers: { authorization: 'Bearer master' } }))).json()) as { customModels: unknown }).customModels;
  return { chat, status, logs };
}

test('the stored models serve after a restart, and a list that no longer passes disables only the operator tier', async () => {
  const upstream = await openAiUpstream();
  try {
    const state = qualifiedOperatorFixtureState(manager().add(initial(), { ...qwen, baseUrl: `http://vllm.test:${upstream.port}` }), installed, ENV);
    const disabledOn: OperatorModelProblem[] = [];
    const on = served(state, PRIVATE_ON, disabledOn);
    assert.equal((await on.chat('my-qwen')).status, 200);
    assert.equal(upstream.calls(), 1);
    assert.deepEqual(disabledOn, []);

    // Restarted with the private-network opt-in off: the stored http model no longer passes.
    const disabledOff: OperatorModelProblem[] = [];
    const off = served(state, { allowPrivateNetworkOrigins: false }, disabledOff);
    assert.equal((await off.chat('my-qwen')).status, 404);
    assert.equal(upstream.calls(), 1);
    assert.deepEqual(disabledOff.map((problem) => [problem.publicModelId, problem.code]), [['my-qwen', 'origin_not_allowed']]);
    assert.deepEqual(await off.status(), [{ publicModelId: 'my-qwen', status: 'disabled', problem: { code: 'origin_not_allowed', message: disabledOff[0]!.message }, qualification: { status: 'enabled' } }]);
    const reviewed = await off.chat('fixture/fixture-openai-chat-none-tools');
    assert.equal(reviewed.status, 200, `reviewed serving is unaffected: ${await reviewed.clone().text()}`);
  } finally {
    await upstream.close();
  }
});

test('custom model status is for the master key only', async () => {
  const state = initial();
  const deps = createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, authority: installed.resolve(state), installed: installed.authority });
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...deps, auth: { ...deps.auth, virtualKeys: [virtual.entry] } });
  const status = (token: string) => app.request(new Request('http://gateway.test/v1/compiled/custom-models', { headers: { authorization: `Bearer ${token}` } }));
  assert.equal((await status('master')).status, 200);
  const forbidden = await status(virtual.token);
  assert.equal(forbidden.status, 403, await forbidden.clone().text());
});

const CHAT = 'openai.chat-completions';
const addresses = () => createAdminAddressManager(installed);



// Edits refuse the collision now; a store saved before that still loads.
function savedWithCollision(aliases: Parameters<typeof createAdminConfiguration>[1], port: number): StoreState {
  const generated = createAdminConfiguration(installed.authoring, aliases, [{ ...qwen, baseUrl: `http://vllm.test:${port}`, listed: true }]);
  return { ...initial(), adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring };
}

test('an address saved over a custom model before edits refused it still wins, and loading disables that custom model only', async () => {
  const upstream = await openAiUpstream();
  try {
    const entry = { target: { sourceGroupId: 'openai-fixture-openai-chat-none-tools-chat' }, replaces: null };
    const withModel = manager().add(initial(), { ...qwen, baseUrl: `http://vllm.test:${upstream.port}` });
    assert.throws(() => addresses().editAddresses(withModel, [{ clientDialectId: CHAT, address: 'my-qwen', entry }]), /custom model "my-qwen"/u);
    const claimed = savedWithCollision({ sourceEdits: {}, addresses: { [CHAT]: { 'my-qwen': entry } } }, upstream.port);
    const disabled: OperatorModelProblem[] = [];
    const gateway = served(claimed, PRIVATE_ON, disabled);
    assert.deepEqual(disabled.map((problem) => [problem.publicModelId, problem.code]), [['my-qwen', 'reviewed_address_collision']]);
    const reviewed = await gateway.chat('my-qwen');
    assert.equal(reviewed.status, 200, await reviewed.clone().text());
    assert.equal(reviewed.headers.get('x-tokedex-trust'), null, 'the table entry serves, not the custom model');
    assert.equal(upstream.calls(), 0);
  } finally {
    await upstream.close();
  }
});

test('an operator ModelGroup\'s address is claimed like any other address, at write and at load', async () => {
  const team = {
    strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
    members: [{ sourceGroupIds: { [CHAT]: 'openai-fixture-openai-chat-none-tools-chat' } }],
    maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
  };
  const pointAtTeam = (state: StoreState) => addresses().editAddresses(addresses().putModelGroup(state, 'team', team),
    [{ clientDialectId: CHAT, address: 'my-qwen', entry: { target: { modelGroupId: 'team' }, replaces: null } }]);
  const problems = refusal(() => manager().add(pointAtTeam(initial()), qwen));
  assert.deepEqual(problems.map((problem) => [problem.publicModelId, problem.code]), [['my-qwen', 'reviewed_address_collision']]);

  const upstream = await openAiUpstream();
  try {
    assert.throws(() => pointAtTeam(manager().add(initial(), { ...qwen, baseUrl: `http://vllm.test:${upstream.port}` })), /custom model "my-qwen"/u);
    const claimed = savedWithCollision({
      sourceEdits: {},
      addresses: { [CHAT]: { 'my-qwen': { target: { modelGroupId: 'team' }, replaces: null } } },
      modelGroups: { team },
    } as Parameters<typeof createAdminConfiguration>[1], upstream.port);
    const disabled: OperatorModelProblem[] = [];
    const gateway = served(claimed, PRIVATE_ON, disabled);
    assert.deepEqual(disabled.map((problem) => [problem.publicModelId, problem.code]), [['my-qwen', 'reviewed_address_collision']]);
    const reached = await gateway.chat('my-qwen');
    assert.equal(reached.status, 200, await reached.clone().text());
    assert.equal(reached.headers.get('x-tokedex-trust'), null, 'the ModelGroup serves, not the custom model');
    assert.equal(upstream.calls(), 0);
  } finally {
    await upstream.close();
  }
});




describe('custom-model edits require catalogue apply before durable publication when the build differs', () => {
  async function prepared() {
    const directory = await mkdtemp(join(tmpdir(), 'custom-model-catalogue-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'config.json');
    const stored = createTestFileStore(path, ENV, installed);
    await stored.createIfAbsent(initialStoreState(manager().add(initial(), qwen)));
    const { revision: _revision, contentDigest: _digest, ...tenant } = installed.authoring.tenantConfiguration as Record<string, unknown>;
    const build = { ...installed, authoring: { ...installed.authoring,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant,
        revisionInputs: { authorityRevision: 'synthetic-custom-model-next-catalogue' },
      } as never),
    } };
    const store = createTestFileStore(path, ENV, build);
    const editor = createAdminCustomModelManager(build, { policy: PRIVATE_ON, reservedCredentialNames: RESERVED });
    const raw = createFileDocumentPairStore(path);
    const before = (await store.read())!;
    const pair = await raw.read();
    return { store, editor, raw, before, pair };
  }
  for (const action of ['add', 'remove'] as const) {
    test(action, async () => {
      const { store, editor, raw, before, pair } = await prepared();
      let writes = 0;
      await assert.rejects(async () => {
        const candidate = action === 'add' ? editor.add(before, { ...qwen, publicModelId: 'my-next-qwen' })
          : editor.remove(before, qwen.publicModelId);
        writes += 1;
        await store.write(nextStoreState(before, candidate), { guard: unchangedStoreStateGuard(before) });
      }, (error: unknown) => isGatewayError(error) && error.kind === 'BadRequest' && /catalogue apply/u.test(error.message));
      assert.equal(writes, 0, 'the refusal precedes the durable write');
      assert.deepEqual(await raw.read(), pair, 'operator and catalogue bytes stay unchanged');
      assert.deepEqual(await store.read(), before);
    });
  }
});
