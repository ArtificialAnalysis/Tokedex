import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledGroupInventory } from '../catalogue/compiled-groups.js';
import type { CompiledEngine } from '../engine.js';
import { decodeCompiledRequest } from './decode-request.js';
import { DialectRoutePlan, DialectRouteTable, encodeCompiledTokenCount, type DialectBinding, type DialectRoute } from './dialect-bindings.js';
import { anthropicMessagesDialectBinding, googleGenerateContentDialectBinding } from './standard-bindings.js';

const group = (overrides: Partial<CompiledGroupInventory> = {}): CompiledGroupInventory => ({
  configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', tenantId: 'tenant',
  groupId: 'group', clientDialectId: 'gateway.openai',
  publicModelId: 'model', addressable: true, semanticOperationId: 'chat.completions', nativeOperationId: 'openai.chat-completions.create', continuationDomainId: 'chat.conversation', continuationPolicyId: 'canonical-history', requestContractId: 'openai.chat.request.v1', enabled: true, listed: true, available: true,
  deploymentIds: ['deployment'],
  projectionContractId: 'projection.gateway.openai-chat.v1', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.gateway.openai-chat.v1', trustedProjectionImplementationVersion: '1.0.0',
  ...overrides,
});
const binding = (overrides: Partial<DialectBinding> = {}): DialectBinding => ({
  clientDialectId: 'gateway.openai',
  projectionContractId: 'projection.gateway.openai-chat.v1', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.gateway.openai-chat.v1', trustedProjectionImplementationVersion: '1.0.0',
  method: 'POST', path: '/v1/chat/completions',
  codec: {
    decode: () => ({ model: 'model', input: 'test' }),
    encode: () => ({}),
    count: { encode: ({ inputTokens }) => ({ counted: inputTokens }) },
  },
  ...overrides,
});
const at = (path: string) => new URL(`https://gateway${path}`);


function engine(groups: readonly CompiledGroupInventory[]): CompiledEngine {
  return {
    mode: 'compiled', configurationIdentity: () => ({ tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content' }),
    routes: () => ({ groups: groups.map(({ available: _available, nativeBatch: _batch, ...row }) => row), modelGroups: [] }),
    unavailableRouter: () => undefined, unplacedForeignMembers: () => [],
    inspectModelGroup: () => ({ candidates: [] }),
    all: () => groups, modelGroups: () => [], listed: () => [], readyDeploymentIds: () => [], deploymentProfiles: () => [], resolve: () => { throw new Error('not used'); }, inspectToolRequest: () => { throw new Error('not used'); }, admittingDeploymentIds: () => { throw new Error('not used'); }, respond: async () => { throw new Error('not used'); }, respondProjected: async () => { throw new Error('not used'); }, countTokens: async () => { throw new Error('not used'); }, submitBatch: async () => { throw new Error('not used'); }, reopenBatch: async () => { throw new Error('not used'); }, providerFileAccount: () => { throw new Error('not used'); }, stream: async function* () {}, streamProjected: async function* () {}, replace: () => {},
  };
}

describe('DialectRoutePlan', () => {
  it('pairs exact projection variants with one HTTP codec without admitting unnamed projections', () => {
    const variant = { projectionContractId: 'projection.strict', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.strict', trustedProjectionImplementationVersion: '1.0.0' };
    const strict = group({ ...variant, groupId: 'strict', publicModelId: 'strict' });
    const installed = binding({ projectionVariants: [variant] });
    const plan = new DialectRoutePlan(engine([group(), strict]), [installed]);
    assert.deepEqual(plan.discovery().map((row) => row.groupId), ['group', 'strict']);
    assert.equal(plan.bindingFor(strict)?.projectionContractId, variant.projectionContractId);
    assert.equal(plan.bindingFor(strict)?.codec, plan.matchRoute('POST', at('/v1/chat/completions'))?.binding.codec);
    variant.projectionContractId = 'mutated';
    assert.equal(plan.bindingFor(strict)?.projectionContractId, 'projection.strict');
    assert.throws(() => new DialectRoutePlan(engine([strict]), [binding()]), /unpaired projection/u);
    assert.throws(() => new DialectRoutePlan(engine([strict]), [binding({ projectionVariants: [strict, strict] })]), /duplicate exact dialect binding/u);
    assert.notDeepEqual(plan.routeAuthority, new DialectRoutePlan(engine([group()]), [binding()]).routeAuthority);
  });

  it('keeps unsupported enabled and disabled Groups distinct from discovery', () => {
    const plan = new DialectRoutePlan(engine([group(), group({ groupId: 'unsupported', publicModelId: 'other', clientDialectId: 'google.generate', enabled: true }), group({ groupId: 'disabled', publicModelId: 'off', enabled: false })]), [binding()]);
    assert.deepEqual(plan.inventory().map((item) => [item.groupId, item.gatewayStatus]), [['group', 'routeable'], ['unsupported', 'unsupported_by_gateway'], ['disabled', 'disabled']]);
    assert.deepEqual(plan.discovery().map((item) => item.groupId), ['group']);
  });

  it('reads an admitted Group row without asking the Engine for current availability', () => {
    let reads = 0;
    const native = group({ groupId: 'native', publicModelId: 'native', continuationPolicyId: 'preserve-provider-state', nativeBatch: [] });
    const counted = engine([group(), native]);
    const plan = new DialectRoutePlan({ ...counted, all: () => { reads += 1; return counted.all(); } }, [binding()]);
    const admitted = reads;
    assert.equal(admitted, 0, 'constructing the plan does not read availability');
    const row = plan.admittedGroup('native');
    assert.equal(reads, admitted, 'availability probes credentials, so an admitted read never asks for it');
    assert.deepEqual([row?.continuationPolicyId, row?.gatewayStatus], ['preserve-provider-state', 'routeable']);
    assert.equal(row !== undefined && ('available' in row || 'nativeBatch' in row), false, 'no availability snapshotted at admission');
    assert.ok(Object.isFrozen(row));
    assert.equal(plan.admittedGroup('missing'), undefined);
    assert.equal(plan.group('native')?.available, true);
    assert.ok(reads > admitted, 'group reads current availability');
  });

  it('rejects duplicate HTTP claims and malformed paths', () => {
    assert.throws(() => new DialectRoutePlan(engine([group()]), [binding(), binding({ clientDialectId: 'other', path: '/v1/chat/completions' })]), /duplicate HTTP route/);
    assert.throws(() => new DialectRoutePlan(engine([group()]), [binding({ path: 'v1/chat' })]), /absolute literal path/);
    assert.throws(() => new DialectRoutePlan(engine([group()]), [binding({ codec: {
      decode: () => ({ model: 'model', input: 'test' }), encode: () => ({}),
      stream: { contentType: 'text/event-stream\r\ninvalid' },
    } })]), /callable encode\/decode/);
  });

  it('matches only the closed Google template, exact query, and canonical model atom', () => {
    const seededGoogle = binding({
      clientDialectId: 'google.generate-content',
      projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0', trustedProjectionImplementationId: 'projection.gateway.google-generate-content.v3', trustedProjectionImplementationVersion: '3.0.0',
      routes: [{ kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':generateContent', query: 'none', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create' }, { kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':streamGenerateContent', query: 'alt-sse', stream: true, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create' }],
    });
    const { path: _legacyPath, ...google } = seededGoogle;
    const googleGroup = group({ clientDialectId: google.clientDialectId, projectionContractId: google.projectionContractId, projectionContractVersion: google.projectionContractVersion, trustedProjectionImplementationId: google.trustedProjectionImplementationId, trustedProjectionImplementationVersion: google.trustedProjectionImplementationVersion, publicModelId: 'gemini-3.1-pro', nativeOperationId: 'google.generate-content.create', requestContractId: 'google.generate-content.request.v1' });
    const plan = new DialectRoutePlan(engine([googleGroup]), [google]);
    assert.deepEqual(plan.matchRoute('POST', new URL('https://gateway/v1/models/gemini-3.1-pro:generateContent'))?.ingress, { publicModelId: 'gemini-3.1-pro', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create', requestContractId: 'google.generate-content.request.v1' });
    assert.equal(plan.matchRoute('POST', new URL('https://gateway/v1/models/gemini-3.1-pro:streamGenerateContent?alt=sse'))?.ingress?.stream, true);
    const namespaced = group({ ...googleGroup, groupId: 'namespaced', publicModelId: 'maker/model-v1.2' });
    const namespacedPlan = new DialectRoutePlan(engine([namespaced]), [google]);
    assert.equal(namespacedPlan.discovery()[0]?.publicModelId, namespaced.publicModelId);
    assert.equal(namespacedPlan.matchRoute('POST', at(`/v1/models/${encodeURIComponent(namespaced.publicModelId)}:generateContent`))?.ingress?.publicModelId, namespaced.publicModelId);
    assert.equal(namespacedPlan.matchRoute('POST', at(`/v1/models/${namespaced.publicModelId}:generateContent`))?.ingress?.publicModelId, namespaced.publicModelId);
    assert.equal(namespacedPlan.matchRoute('POST', at(`/v1/models/${encodeURIComponent(namespaced.publicModelId)}:streamGenerateContent?alt=sse`))?.ingress?.stream, true);
    for (const path of ['/v1/models/gemini/other/extra:generateContent', '/v1/models/gemini%2Fother%2Fextra:generateContent', '/v1/models/gemini%252Fother:generateContent', '/v1/models/gemini%2fother:generateContent', '/v1/models/gemini%2F..:generateContent', '/v1/models/gemini:generateContent?alt=sse', '/v1/models/gemini:streamGenerateContent']) {
      assert.equal(plan.matchRoute('POST', new URL(`https://gateway${path}`)), undefined, path);
    }
    const invalidAlias = group({
      ...googleGroup, groupId: 'invalid-alias', publicModelId: 'gemini/other/extra',
    });
    const invalidPlan = new DialectRoutePlan(engine([invalidAlias]), [google]);
    assert.equal(invalidPlan.inventory()[0]?.gatewayStatus, 'unsupported_by_gateway');
    assert.deepEqual(invalidPlan.discovery(), []);
    const mismatchedOperation = group({
      ...googleGroup, groupId: 'mismatched-operation', nativeOperationId: 'other.operation',
    });
    const mismatchedPlan = new DialectRoutePlan(engine([mismatchedOperation]), [google]);
    assert.equal(mismatchedPlan.inventory()[0]?.gatewayStatus, 'unsupported_by_gateway');
    assert.deepEqual(mismatchedPlan.discovery(), []);
  });



});

describe('DialectRoutePlan dialect binding', () => {
  it('binds a Group only through the binding for its own dialect and leaves an unbound dialect unsupported', () => {
    const other = { clientDialectId: 'gateway.other', path: '/v1/other' };
    const plan = new DialectRoutePlan(
      engine([group(), group({ groupId: 'other', publicModelId: 'other', ...other }), group({ groupId: 'unbound', publicModelId: 'unbound', clientDialectId: 'gateway.unbound' })]),
      [binding(), binding(other)],
    );
    assert.equal(plan.bindingFor(plan.group('group')!)?.clientDialectId, 'gateway.openai');
    assert.equal(plan.bindingFor(plan.group('other')!)?.clientDialectId, 'gateway.other');
    assert.equal(plan.bindingFor(plan.group('unbound')!), undefined);
    assert.equal(plan.matchRoute('POST', at('/v1/other'))?.binding.clientDialectId, 'gateway.other');
    assert.deepEqual(plan.inventory().map((item) => [item.groupId, item.gatewayStatus]), [['group', 'routeable'], ['other', 'routeable'], ['unbound', 'unsupported_by_gateway']]);
  });
});

describe('DialectRoutePlan count route', () => {
  it('answers <path>/count_tokens on a counting binding as a count-only match of that binding', () => {
    const plan = new DialectRoutePlan(engine([group()]), [binding({ countTokens: true })]);
    const counted = plan.matchRoute('POST', at('/v1/chat/completions/count_tokens'));
    assert.equal(counted?.countTokens, true);
    assert.equal(counted?.binding, plan.matchRoute('POST', at('/v1/chat/completions'))?.binding);
    assert.equal(plan.matchRoute('POST', at('/v1/chat/completions'))?.countTokens, undefined);
    assert.notDeepEqual(plan.routeAuthority, new DialectRoutePlan(engine([group()]), [binding()]).routeAuthority, 'the count route is route authority');
  });


  it('refuses a count route with no literal route to count for, or one that claims another route', () => {
    const { path: _path, ...templateOnly } = binding({
      countTokens: true,
      routes: [{ kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':generateContent', query: 'none', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'openai.chat-completions.create' }],
    });
    assert.throws(() => new DialectRoutePlan(engine([group()]), [templateOnly]), /count route needs a literal route/u);
    const claimed = { clientDialectId: 'gateway.other', path: '/v1/chat/completions/count_tokens' };
    assert.throws(
      () => new DialectRoutePlan(engine([group(), group({ groupId: 'other', publicModelId: 'other', ...claimed })]), [binding({ countTokens: true }), binding(claimed)]),
      /duplicate HTTP route/u,
    );
  });

  const buffered = { kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':generateContent', query: 'none', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create' } as const;
  const streamed = { ...buffered, suffix: ':streamGenerateContent', query: 'alt-sse', stream: true } as const;
  const templated = (routes: DialectRoute[], overrides: Partial<DialectBinding> = {}): DialectBinding => {
    const { path: _path, ...rest } = binding({ clientDialectId: 'gateway.google', routes, ...overrides });
    return rest;
  };
  const templatedGroup = (overrides: Partial<CompiledGroupInventory> = {}) => group({ groupId: 'google', clientDialectId: 'gateway.google', publicModelId: 'fixture-model', nativeOperationId: 'fixture.create', requestContractId: 'fixture.request.v2', ...overrides });



  it('refuses a count suffix beside a streamed or queried route, equal to its own route, or overlapping another', () => {
    for (const route of [
      { ...streamed, countSuffix: ':countTokens' },
      { ...buffered, query: 'alt-sse', countSuffix: ':countTokens' },
      { ...buffered, countSuffix: ':generateContent' },
      { ...buffered, countSuffix: ':count/Tokens' },
      { ...buffered, countSuffix: '' },
    ] as const) {
      assert.throws(() => new DialectRouteTable([templated([route])]), /count route must sit beside a buffered route/u, JSON.stringify(route));
    }
    assert.throws(() => new DialectRouteTable([templated([{ ...buffered, countSuffix: ':countTokens' }, { ...buffered, suffix: ':countTokens' }])]), /overlapping HTTP route/u);
  });

  it('refuses a count route without a count codec, and a count codec that cannot encode', () => {
    const plain = { decode: () => ({ model: 'model', input: 'test' }), encode: () => ({}) };
    assert.throws(() => new DialectRouteTable([binding({ countTokens: true, codec: plain })]), /count route needs a count codec/u);
    assert.throws(() => new DialectRouteTable([templated([{ ...buffered, countSuffix: ':countTokens' }], { codec: plain })]), /count route needs a count codec/u);
    assert.throws(() => new DialectRouteTable([binding({ codec: { ...plain, count: { encode: 'not callable' } as never } })]), /count codec must provide a callable encode/u);
    assert.doesNotThrow(() => new DialectRouteTable([binding({ codec: plain })]), 'a binding that counts nothing needs no count codec');
  });

  it('writes a count in the binding\'s own count codec', () => {
    const table = new DialectRouteTable([binding({ countTokens: true })]);
    const counted = table.select('POST', at('/v1/chat/completions/count_tokens'));
    assert.ok(counted !== undefined);
    assert.deepEqual(encodeCompiledTokenCount(counted.binding, { inputTokens: 7 }), { counted: 7 });
    assert.throws(() => encodeCompiledTokenCount(binding({ codec: { decode: () => ({ model: 'model', input: 'test' }), encode: () => ({}) } }), { inputTokens: 7 }), /no count codec/u);
  });

  it('installs the standard Google count route, answering in each dialect\'s own count shape', () => {
    const google = googleGenerateContentDialectBinding();
    const table = new DialectRouteTable([google, anthropicMessagesDialectBinding()]);
    const counted = table.select('POST', at('/v1/models/fixture-model:countTokens'));
    assert.equal(counted?.countTokens, true);
    assert.deepEqual(encodeCompiledTokenCount(counted!.binding, { inputTokens: 12 }), { totalTokens: 12 });
    const messages = table.select('POST', at('/v1/messages/count_tokens'));
    assert.deepEqual(encodeCompiledTokenCount(messages!.binding, { inputTokens: 12 }), { input_tokens: 12 });
    const ingress = { publicModelId: 'fixture-model', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create', requestContractId: 'google.generate-content.request.v2' };
    const scope = decodeCompiledRequest(counted!.binding, { generateContentRequest: { model: 'models/fixture-model', contents: [{ parts: [{ text: 'Hi' }] }] } }, ingress, undefined, { countTokens: true });
    try {
      assert.equal(scope.request.model, 'fixture-model');
      assert.equal(scope.request.stream, false);
    } finally {
      scope.dispose();
    }
    assert.throws(() => decodeCompiledRequest(counted!.binding, { generateContentRequest: { contents: [{ parts: [{ text: 'Hi' }] }] } }, ingress), /generateContentRequest: parameter is not installed/u, 'a generate body never takes the count grammar');
  });
});

describe('DialectRouteTable', () => {
  const googleRoutes = (): DialectBinding => {
    const { path: _path, ...google } = binding({
      clientDialectId: 'gateway.google',
      routes: [
        { kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':generateContent', query: 'none', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create' },
        { kind: 'single-model-segment', prefix: '/v1/models/', suffix: ':streamGenerateContent', query: 'alt-sse', stream: true, semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create' },
      ],
    });
    return google;
  };

  it('refuses intersecting template languages in either installation order, including namespace prefixes and suffixes', () => {
    const route = googleRoutes().routes![0]!;
    assert.ok(route.kind === 'single-model-segment');
    const installed = (prefix: string, suffix: string, dialect: string): DialectBinding => ({
      ...googleRoutes(), clientDialectId: dialect, routes: [{ ...route, prefix, suffix }],
    });
    const root = installed('/v1beta/models/', ':generateContent', 'root');
    for (const other of [
      installed('/v1beta/models/maker/', ':generateContent', 'nested'),
      installed('/v1beta/models/', 'model:generateContent', 'suffix'),
      installed('/v1beta/models/', '%2Fmodel:generateContent', 'encoded-suffix'),
      installed('/v1beta/models/maker/', 'model:generateContent', 'nested-suffix'),
    ]) for (const bindings of [[root, other], [other, root]]) {
      assert.throws(() => new DialectRouteTable(bindings), /overlapping HTTP route/u);
    }
    for (const other of [
      installed('/v1beta/other/', ':generateContent', 'disjoint-prefix'),
      installed('/v1beta/models/maker/deeper/', ':generateContent', 'too-deep'),
      installed('/v1beta/models/', ':other:generateContent', 'delimited-suffix'),
      installed('/v1beta/models/maker/', '%2Fmodel:generateContent', 'mixed-encoding'),
    ]) for (const bindings of [[root, other], [other, root]]) {
      assert.doesNotThrow(() => new DialectRouteTable(bindings));
    }
  });


  it('is the route authority of a plan built on it, which shares its binding snapshots', () => {
    const table = new DialectRouteTable([binding({ countTokens: true }), googleRoutes()]);
    const google = group({ groupId: 'google', clientDialectId: 'gateway.google', publicModelId: 'fixture-model', nativeOperationId: 'fixture.create', requestContractId: 'fixture.request.v2' });
    const plan = new DialectRoutePlan(engine([group(), google]), table);
    assert.equal(plan.routeAuthority, table.routeAuthority);
    assert.deepEqual(plan.routeAuthority, new DialectRoutePlan(engine([group(), google]), [binding({ countTokens: true }), googleRoutes()]).routeAuthority);
    assert.equal(plan.matchRoute('POST', at('/v1/chat/completions/count_tokens')), table.select('POST', at('/v1/chat/completions/count_tokens')));
    const url = at('/v1/models/fixture-model:generateContent');
    assert.equal(plan.matchRoute('POST', url)?.binding, table.select('POST', url)?.binding);
    assert.equal(plan.matchRoute('POST', url)?.ingress?.requestContractId, 'fixture.request.v2');
  });
});
