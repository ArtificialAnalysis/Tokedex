import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { StrategyTree } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import type { MutationCoordinator, MutationDescriptor } from '../control-plane/mutation-coordinator.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { masterGated } from '../control-plane/master-gated.fixtures.js';
import { dispatchVerb } from '../control-plane/cli-verbs.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { compactInstalledAuthority } from './admin-authoring.fixtures.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { createAdminStrategyManager } from './admin-strategies.js';
import { AdminStrategyValidationError } from './admin-intent-errors.js';
import { testCatalogueInstalledSources } from './installed-authority.fixtures.js';

const ENV = testEnv();
const MASTER = 'strategy-control-master';
const aliased = testCatalogueInstalledSources().compiled.deploymentGroups.find((candidate) => candidate.clientDialectId === 'openai.chat-completions'
  && candidate.addressable !== false && candidate.publicModelId !== candidate.canonicalModelId);
const installed = compactInstalledAuthority(['openai-fixture-openai-chat-none-tools-chat', 'openai-fixture-openai-responses-native-chat',
  ...(aliased ? [aliased.groupId] : [])]);
const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [{ filter: { intelligence: { '>=': 0 } } }, { sort: [{ intelligence: 'desc' }] }] },
  facts: { intelligence: { metric: 'aa-intelligence-index.v5' } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
const group = { strategy: { operator: 'measured' }, members: [
  { sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' }, rankingVariantId: 'high' },
  { sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-responses-native-chat' }, rankingVariantId: 'high' },
], maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true };
function initial(authority = installed): StoreState {
  return initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } }, authority);
}
function harness(authority = installed) {
  const controller = createCompiledGatewayController(initial(authority), {
    createDeps: (state) => createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, authority: resolveAdminState(state, authority) , installed: authority.authority}),
  });
  const persisted: StoreState[] = [];
  const audited: MutationDescriptor[] = [];
  const coordinator = { fingerprint: (value: string) => value,
    async runMutation(descriptor: MutationDescriptor, run: { prepare(): unknown; persist(prepared: unknown): Promise<void> | void; activate(prepared: unknown): void }) {
      audited.push(descriptor);
      const prepared = run.prepare();
      await run.persist(prepared);
      run.activate(prepared);
    },
  } as unknown as MutationCoordinator;
  const app = masterGated(createControlPlaneApp({ controller, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: (state) => { persisted.push(state); }, coordinator, custody: testCredentialCustody(), env: ENV, compiledAddresses: createAdminAddressManager(authority), customModels: createAdminCustomModelManager(authority, { policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set() }) }), computeMasterKeyVerifier(MASTER, ENV), ENV);
  const call = async (method: string, path: string, body?: unknown, token = MASTER) => {
    const response = await app.fetch(new Request(`http://gateway.test/compiled/${path}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() as any };
  };
  return { call, state: () => controller.state(), persisted, audited };
}
const cli = (state: StoreState, ...args: string[]) => dispatchVerb(state, args, installed, ENV);


describe('operator strategy admin and CLI', () => {


  it('keeps under-limit echoed keys bounded in HTTP and CLI problems', async () => {
    const gateway = harness();
    const huge = '~/'.repeat(7_500);
    const json = JSON.stringify({ ...tree, [huge]: 0 });
    assert.ok(new TextEncoder().encode(json).length < 16_384);
    const response = await gateway.call('PUT', 'model-group-strategies/measured', json);
    assert.equal(response.status, 400);
    assert.ok(JSON.stringify(response.body).length < 4_096);
    assert.ok(response.body.error.problems[0].path.startsWith('/~0~1'));
    assert.ok(response.body.error.problems[0].path.endsWith('…'));
    await assert.rejects(cli(gateway.state(), 'model-group-strategies', 'put', '--id', 'measured', '--json', json), (error: unknown) => {
      assert.ok(error instanceof AdminStrategyValidationError);
      assert.ok(JSON.stringify({ message: error.message, problems: error.problems }).length < 4_096);
      assert.doesNotMatch(error.message, /Unknown field/);
      return true;
    });
  });

  it('handles prototype-named ids without server failures or lost definitions', async () => {
    const gateway = harness();
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const result = await gateway.call('PUT', `model-group-strategies/${id}`, tree);
      assert.equal(result.status, id === 'constructor' ? 201 : 400, id);
      if (result.status === 201) {
        assert.ok(result.body.definitions.some((entry: { id: string }) => entry.id === id));
        assert.equal((await gateway.call('GET', `model-group-strategies/${id}/explain`)).status, 200);
        assert.equal((await gateway.call('DELETE', `model-group-strategies/${id}`)).status, 200);
      }
      await assert.doesNotReject(async () => {
        try { await cli(initial(), 'model-group-strategies', 'put', '--id', id, '--json', JSON.stringify(tree)); }
        catch (error) { assert.equal((error as { kind: string }).kind, 'BadRequest'); }
      });
    }
  });


  it('isolates an invalid stored definition while valid definitions, capabilities and explain remain readable', async () => {
    const manager = createAdminAddressManager(installed);
    const state = manager.putStrategyJson(initial(), 'measured', JSON.stringify(tree));
    const malformed = { ...state, adminConfiguration: { ...state.adminConfiguration!, aliases: { ...state.adminConfiguration!.aliases, modelGroupStrategies: { ...state.adminConfiguration!.aliases.modelGroupStrategies, broken: { ...tree, strategy: { use: 'missing' } } as unknown as StrategyTree } } } };
    const definitions = manager.strategyView(malformed).definitions;
    assert.equal(definitions.find((entry) => entry.id === 'broken')!.errors[0]!.code, 'reserved-operator');
    assert.deepEqual(definitions.find((entry) => entry.id === 'measured')!.tree, tree);
    assert.deepEqual(manager.explainStrategy(malformed, 'measured'), []);
    assert.equal(((await cli(malformed, 'admin', 'capabilities')).data['capabilities'] as { operatorStrategies: { definitions: unknown[] } }).operatorStrategies.definitions.length, 2);
  });

  it('uses the same guarded mutation for writes, refuses deletion in use and leaves failed edits unchanged', async () => {
    const gateway = harness();
    const created = await cli(gateway.state(), 'model-group-strategies', 'put', '--id', 'measured', '--json', JSON.stringify(tree));
    assert.deepEqual(created.audit, { action: 'compiled_group.create', resource: { type: 'model_group_strategy', id: 'measured' }, changedFields: ['adminConfiguration'] });
    assert.deepEqual((await gateway.call('PUT', 'model-group-strategies/measured', tree)).body, (await cli(created.nextState!, 'model-group-strategies', 'list')).data['strategies']);
    assert.deepEqual(gateway.audited.at(-1)?.resource, { type: 'model_group_strategy', id: 'measured' });
    assert.equal((await cli(created.nextState!, 'model-group-strategies', 'put', '--id', 'measured', '--json', JSON.stringify(tree))).audit?.action, 'compiled_group.update');
    await gateway.call('PUT', 'model-groups/team', group);
    const before = gateway.state();
    const attempts = gateway.persisted.length;
    const refused = await gateway.call('DELETE', 'model-group-strategies/measured');
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /still used by ModelGroups "team"/);
    await assert.rejects(cli(before, 'model-group-strategies', 'remove', '--id', 'measured'), /still used by ModelGroups "team"/);
    const noMembers = { ...tree, strategy: { pipeline: [{ filter: { intelligence: { '>': 100 } } }] } };
    assert.equal((await gateway.call('PUT', 'model-group-strategies/measured', noMembers)).status, 400);
    assert.deepEqual(gateway.state(), before);
    assert.equal(gateway.persisted.length, attempts);
    const stricter = { ...tree, strategy: { pipeline: [{ filter: { intelligence: { '>=': 33 } } }] } };
    assert.equal((await gateway.call('PUT', 'model-group-strategies/measured', stricter)).status, 200);
    const explanation = (await gateway.call('GET', 'model-group-strategies/measured/explain')).body[0].explanation;
    assert.equal(explanation.members[0].outcome, 'excluded');
    assert.equal(explanation.members[0].reason, 'filter');
    await gateway.call('DELETE', 'model-groups/team');
    assert.equal((await gateway.call('DELETE', 'model-group-strategies/measured')).status, 200);
    assert.equal((await gateway.call('DELETE', 'model-group-strategies/measured')).status, 404);
    const removed = await cli(created.nextState!, 'model-group-strategies', 'remove', '--id', 'measured');
    assert.equal(removed.audit?.action, 'compiled_group.delete');
    assert.equal(removed.nextState!.adminConfiguration!.aliases.modelGroupStrategies, undefined);
  });

  it('returns collected bounded validation errors consistently and protects every route with master authentication', async () => {
    const gateway = harness();
    const invalid = { ...tree, strategy: { pipeline: [{ filter: { provider: { '=': 'openai' } } }] }, facts: {} };
    const response = await gateway.call('PUT', 'model-group-strategies/measured', invalid);
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'invalid_model_group_strategy');
    assert.deepEqual(response.body.error.problems.map((problem: {path: string; code: string}) => [problem.path, problem.code]), [
      ['/strategy/pipeline/0/filter/provider/=', 'unknown-field'],
      ['/strategy/pipeline/0/filter/provider/in', 'type-mismatch'],
    ]);
    await assert.rejects(cli(gateway.state(), 'model-group-strategies', 'put', '--id', 'measured', '--json', JSON.stringify(invalid)), (error: unknown) => error instanceof AdminStrategyValidationError && JSON.stringify(error.problems) === JSON.stringify(response.body.error.problems));
    for (const json of ['{', ' '.repeat(16_385) + JSON.stringify(tree), JSON.stringify({ ...tree, ['x'.repeat(100_000)]: 1 })]) {
      const refused = await gateway.call('PUT', 'model-group-strategies/measured', json);
      assert.equal(refused.status, 400);
      assert.ok(JSON.stringify(refused.body).length < 1000);
      await assert.rejects(cli(gateway.state(), 'model-group-strategies', 'put', '--id', 'measured', '--json', json), AdminStrategyValidationError);
    }
    for (const [method, path] of [['GET', 'model-group-strategies'], ['GET', 'capabilities'], ['GET', 'model-group-strategies/measured/explain'], ['PUT', 'model-group-strategies/measured'], ['DELETE', 'model-group-strategies/measured']]) {
      assert.equal((await gateway.call(method!, path!, method === 'PUT' ? tree : undefined, 'invalid-master')).status, 401);
    }
    assert.equal(gateway.persisted.length, 0);
    assert.equal((await gateway.call('PUT', 'model-group-strategies/model-group.ordered.v1', tree)).status, 400);
    assert.equal((await gateway.call('PUT', 'model-group-strategies/Invalid', tree)).status, 400);
    const longIds = ['a', 'b'].map((suffix) => 'x'.repeat(255) + suffix);
    for (const id of longIds) {
      assert.equal((await gateway.call('PUT', `model-group-strategies/${id}`, tree)).status, 201);
      assert.equal(gateway.audited.at(-1)?.resource?.id, id);
      assert.equal((await cli(initial(), 'model-group-strategies', 'put', '--id', id, '--json', JSON.stringify(tree))).audit?.resource?.id, id);
      assert.equal((await gateway.call('DELETE', `model-group-strategies/${id}`)).status, 200);
      assert.equal(gateway.audited.at(-1)?.resource?.id, id);
    }
  });

  it('explains withdrawn facts without health or writes and reports retired member Groups', () => {
    const manager = createAdminAddressManager(installed);
    let state = manager.putStrategyJson(initial(), 'measured', JSON.stringify(tree));
    state = manager.putModelGroup(state, 'team', group);
    const absent = createAdminStrategyManager({ ...installed, authoring: { ...installed.authoring, modelMetadata: undefined } });
    const view = absent.strategyView(state);
    assert.deepEqual(view.metrics, []);
    assert.equal(view.definitions[0]!.errors[0]!.code, 'unknown-metric');
    const explanation = absent.explainStrategy(state, 'measured', 'team')[0]!;
    assert.equal(explanation.available, false);
    assert.ok(explanation.explanation!.members.every((member) => member.outcome === 'excluded' && member.reason === 'missing-fact'));
    assert.equal(state.adminConfiguration!.aliases.modelGroups!['team']!.enabled, true);
    const retired = { ...state, adminConfiguration: { ...state.adminConfiguration!, aliases: { ...state.adminConfiguration!.aliases,
      modelGroups: { team: { ...group, members: [{ sourceGroupIds: { 'openai.chat-completions': 'retired-group' } }] } } } } };
    const unavailable = manager.explainStrategy(retired, 'measured', 'team')[0]!;
    assert.equal(unavailable.available, false);
    assert.match(unavailable.problem!, /retired-group/);
  });

});
