import assert from 'node:assert/strict';
import { test } from 'vitest';
import { estimateCanonicalInputTokens, extractRouterErrorData } from '@tokedex/core';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest, type FidelityDecision, type InputContentPart, type InputItem } from '@tokedex/core/ir';
import { sealArtifact } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { createHealthTracker } from '../credentials/health/tracker.js';
import { selectCompiledFixture } from '../compiled-configuration.fixtures.js';
import { testStaticAuthentication } from '../compiled-authentication.fixtures.js';
import { CompiledGroupEngine } from '../compiled-group-engine.js';
import type { CompiledGroupMember } from '../groups/approved-groups.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import { contextFitMembers } from './context-fit.js';
import { reviewedValidator } from '../compiled-validator.fixtures.js';

const request: CanonicalResponseRequest = { model: 'fixture-fit', input: 'Distinct text input 0123456789. '.repeat(20), instructions: 'Distinct instructions.', maxOutputTokens: 7 };
const budget = estimateCanonicalInputTokens(request) + 7;
const toolHistory = (content: string | readonly InputContentPart[], ...more: readonly InputItem[]): CanonicalResponseRequest => ({ ...request, input: [
  { type: 'message', role: 'user', content }, ...more,
  { type: 'function_call', callId: 'call_fit', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"fit"}', assistantMessageId: 'msg_fit' },
  { type: 'function_call_output', callId: 'call_fit', output: 'Distinct tool output.' },
], tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }] });
const toolBudget = estimateCanonicalInputTokens(toolHistory(request.input as string)) + 7;

function fixture(windows: readonly (number | undefined)[], config: {
  unavailable?: readonly number[]; incapable?: readonly number[];
  modelGroup?: boolean; slot?: 'valid' | 'missing' | 'invalid'; status?: number; retry?: boolean;
} = {}) {
  const catalogue = testCatalogue();
  const { group } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
  const selected = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
  const members = selected.deploymentGroups[0]!.deploymentIds.map((id) => selected.deployments.find((member) => member.deploymentId === id)!);
  for (const [index, member] of members.entries()) {
    if (windows[index] === undefined) delete member.limits.contextWindowTokens;
    else member.limits.contextWindowTokens = windows[index];
    if (config.incapable?.includes(index)) member.limits.maxOutputTokens = 1;
  }
  if (config.slot !== undefined) {
    const fitting = members[1]!;
    fitting.providerApiOrigin = 'https://{resource}.fixture.invalid/projects/{project}';
    fitting.slots = { resource: { kind: 'host-label', pattern: '^account-[a-z]+$' }, project: { kind: 'path-segment', pattern: '^project-[a-z]+$' },
      workspace: { kind: 'header', headerName: 'x-fixture-workspace', pattern: '^workspace-[a-z]+$' } };
    fitting.slotResolverRefs = { resource: { kind: 'environment', reference: 'FIXTURE_RESOURCE' }, project: { kind: 'environment', reference: 'FIXTURE_PROJECT' }, workspace: { kind: 'environment', reference: 'FIXTURE_WORKSPACE' } };
    fitting.nativeTransport = { basePath: '', requestPath: '/chat/completions' };
  }
  if (config.modelGroup) {
    const template = catalogue.compiled.modelGroups!.find((entry) => entry.publicModelId === 'aa/fast')!;
    selected.revisionInputs.modelGroupStrategyRegistryDigest = catalogue.compiled.revisionInputs.modelGroupStrategyRegistryDigest!;
    selected.modelGroupStrategies = [template.modelGroupStrategy];
    const candidate = selected.deploymentGroups[0]!;
    selected.modelGroups = [{ ...template, publicModelId: 'fixture/fit-model-group', maxRequestNativeAttempts: 2,
      models: [{ modelId: group.canonicalModelId, deploymentGroups: [{ clientDialectId: group.clientDialectId, groupId: group.groupId }] }],
      clientDialects: [{ clientDialectId: group.clientDialectId, candidates: [{ modelId: group.canonicalModelId, groupId: group.groupId }],
        capabilities: candidate.capabilities, totalNativeAttemptCeiling: candidate.totalNativeAttemptCeiling,
        ...(windows.every((window): window is number => window !== undefined) ? { contextWindowTokens: Math.min(...windows, template.advertisedContextWindowCeilingTokens ?? Infinity) } : {}) }],
    }];
  }
  const { revision: _revision, contentDigest: _digest, ...body } = selected;
  const source = sealArtifact('compiled-provider-configuration.v1', body);
  const registries = testCatalogueRegistries(catalogue, source.deployments);
  const tracker = createHealthTracker();
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const authorized: string[] = [], factories: string[] = [];
  const engine = new CompiledGroupEngine(source, { ...registries, validator: reviewedValidator, adapters: { ...registries.adapters, get(id) {
    const adapter = registries.adapters.get(id);
    return adapter === undefined ? undefined : { ...adapter, createProvider(input) { factories.push(input.deployment.deploymentId); return adapter.createProvider(input); } };
  } } }, {
    continuationStore: createInMemoryContinuationLeaseStore(), health: tracker,
    authentication: testStaticAuthentication(({ deployment }) => { authorized.push(deployment.deploymentId); return () => 'offline-slot-key'; }, ({ deployment }) => !config.unavailable?.includes(members.findIndex((member) => member.deploymentId === deployment.deploymentId))),
    slotResolver: { resolve: (_identity, reference) => reference.reference === 'FIXTURE_RESOURCE' ? config.slot === 'missing' ? undefined : config.slot === 'invalid' ? 'other.invalid/path' : 'account-east'
      : reference.reference === 'FIXTURE_PROJECT' ? 'project-east' : 'workspace-east' },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), headers: new Headers(init?.headers), body });
      if (config.status !== undefined || config.retry && calls.length === 1) return Response.json({ error: { type: 'invalid_request_error', code: 'fixture_context_error', message: 'offline provider refusal' } }, { status: config.status ?? 503 });
      const value = { id: 'fit-response', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'Fit served.' }, finish_reason: 'stop' }] };
      return body.stream === true ? new Response(`data: ${JSON.stringify({ ...value, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Fit served.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(value);
    },
  });
  const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: config.modelGroup ? 'fixture/fit-model-group' : group.publicModelId };
  const decisions: FidelityDecision[] = [];
  let receipt: CompiledServingReceipt | undefined;
  const run = async (stream: boolean, input: CanonicalResponseRequest = request, pinned?: CompiledServingReceipt) => {
    const execution = { ownerKey: 'fit-owner', ...(pinned === undefined ? {} : { requiredServingReceipt: pinned }),
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); }, onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } };
    const addressed = { ...input, model: address.publicModelId };
    const original = structuredClone(addressed);
    if (stream) for await (const _packet of engine.streamProjected(address, addressed, execution)) { /* drain */ }
    else await engine.respond(address, addressed, execution);
    assert.deepEqual(addressed, original);
    assert.deepEqual(decisions.flatMap((decision) => decision.degradations), [], 'fit preference never adds fidelity disclosure');
    return receipt;
  };
  return { run, calls, authorized, factories, members, close: () => tracker.close() };
}

const fitScenarios: readonly {
  name: string;
  windows: readonly (number | undefined)[];
  config?: Parameters<typeof fixture>[1];
  order: readonly number[];
  omitOutput?: boolean;
  refused?: boolean;
}[] = [
  { name: 'fit-later', windows: [budget - 1, budget], order: [1] },
  { name: 'authored-order-within-fits', windows: [budget, budget], order: [0] },
  { name: 'no-fit', windows: [budget - 2, budget - 1], order: [0] },
  { name: 'unknown-first', windows: [undefined, budget], order: [0] },
  { name: 'unknown-second', windows: [budget - 1, undefined], order: [0] },
  { name: 'equality', windows: [budget - 1, budget], order: [1] },
  { name: 'reserve-output', windows: [budget - 7, budget], order: [1] },
  { name: 'omitted-output', windows: [budget - 7, budget], order: [0], omitOutput: true },
  { name: 'unready', windows: [budget - 1, budget], config: { unavailable: [1] }, order: [0] },
  { name: 'incapable', windows: [budget - 1, budget], config: { incapable: [1] }, order: [0] },
  // The Group advertises its largest output maximum: a request over one member's runs on another, and one over every member's is refused.
  { name: 'output-over-one-member', windows: [budget, budget], config: { incapable: [0] }, order: [1] },
  { name: 'output-over-every-member', windows: [budget, budget], config: { incapable: [0, 1] }, order: [], refused: true },
  // A member the request does not fit is no target, not even for a retry.
  { name: 'retry', windows: [budget - 1, budget], config: { retry: true }, order: [1], refused: true },
];

for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) for (const modelGroup of [false, true]) {
  for (const scenario of fitScenarios) {
    test(`same-model fit preference ${scenario.name}, stream=${stream}, fidelity=${fidelity}, modelGroup=${modelGroup}`, async () => {
      const probe = fixture(scenario.windows, { modelGroup, ...scenario.config });
      try {
        const { maxOutputTokens: _output, ...omitted } = request;
        const served = probe.run(stream, { ...(scenario.omitOutput ? omitted : request), fidelity });
        if (scenario.refused) await assert.rejects(served, scenario.order.length === 0 ? /exceeds the deployment maximum/ : Error); else await served;
        if (scenario.order.length === 0) { assert.equal(probe.calls.length, 0, 'refused before any provider call'); return; }
        assert.deepEqual(probe.authorized, scenario.order.map((index) => probe.members[index]!.deploymentId), 'fit priority overrides authored order, never eligibility or existing retry rules');
        const sent = probe.calls[0]!.body;
        assert.equal(JSON.stringify(sent.messages).includes(request.input as string), true);
        assert.equal(sent.max_tokens ?? sent.max_completion_tokens, scenario.omitOutput ? undefined : 7);
      } finally { probe.close(); }
    });
  }
  for (const slot of ['valid', 'missing', 'invalid'] as const) test(`same-model fit respects tenant slot ${slot}, stream=${stream}, fidelity=${fidelity}, modelGroup=${modelGroup}`, async () => {
    const probe = fixture([budget - 1, budget], { modelGroup, slot });
    try {
      await probe.run(stream, { ...request, fidelity });
      assert.deepEqual(probe.authorized, [probe.members[slot === 'valid' ? 1 : 0]!.deploymentId]);
      assert.deepEqual(probe.factories, [probe.members[slot === 'valid' ? 1 : 0]!.deploymentId], 'a member the request does not fit gets no provider');
      assert.equal(probe.calls[0]!.headers.get('authorization'), 'Bearer offline-slot-key');
      assert.equal(probe.calls[0]!.headers.get('x-fixture-workspace'), slot === 'valid' ? 'workspace-east' : null);
      assert.equal(probe.calls.length, 1);
      if (slot === 'valid') assert.equal(probe.calls[0]!.url, 'https://account-east.fixture.invalid/projects/project-east/chat/completions');
      else assert.equal(new URL(probe.calls[0]!.url).origin, new URL(probe.members[0]!.providerApiOrigin).origin);
    } finally { probe.close(); }
  });
  test(`same-model fit does not replace an overflowing receipt pin or provider error, stream=${stream}, fidelity=${fidelity}, modelGroup=${modelGroup}`, async () => {
    const probe = fixture([budget - 1, budget], { modelGroup });
    try {
      const receipt = await probe.run(stream, { ...request, input: 'seed', fidelity });
      assert.ok(receipt);
      await probe.run(stream, { ...request, fidelity }, receipt);
      assert.deepEqual(probe.authorized, [probe.members[0]!.deploymentId, probe.members[0]!.deploymentId]);
    } finally { probe.close(); }
    const refused = fixture([1, 1], { modelGroup, status: 400 });
    try {
      await assert.rejects(() => refused.run(stream, { ...request, fidelity }), (error: unknown) => {
        const data = extractRouterErrorData(error);
        assert.ok(data?.kind === 'Provider');
        assert.equal(data.statusCode, 400);
        assert.equal(data.providerCode, 'fixture_context_error');
        return true;
      });
      assert.deepEqual(refused.authorized, [refused.members[0]!.deploymentId]);
    } finally { refused.close(); }
  });
  test(`same-model fit counts tool-call history as text, stream=${stream}, fidelity=${fidelity}, modelGroup=${modelGroup}`, async () => {
    // Only the second member fits once the output reserve is counted.
    const probe = fixture([toolBudget - 1, toolBudget], { modelGroup });
    try {
      await probe.run(stream, { ...toolHistory(request.input as string), fidelity });
      assert.deepEqual(probe.authorized, [probe.members[1]!.deploymentId]);
      assert.equal(probe.calls.length, 1);
    } finally { probe.close(); }
  });
}

test('same-model fit reads text tool-call and reasoning history, never media or replay state', () => {
  // The second window fits any of these requests; the first fits none of them.
  const members = [toolBudget - 1, toolBudget + 10_000].map((contextWindowTokens, index) => (
    { deploymentId: `fixture-${index}`, binding: { deployment: { limits: { contextWindowTokens } } } }) as unknown as CompiledGroupMember);
  const fitted = (input: CanonicalResponseRequest) => contextFitMembers(input, members).map((member) => member.deploymentId);
  const question = request.input as string;
  const reasoning = { type: 'reasoning', assistantMessageId: 'msg_fit', content: [{ type: 'reasoning_text', text: 'Look it up.' }], summary: [{ type: 'summary_text', text: 'Lookup.' }] } as const;
  assert.deepEqual(fitted(toolHistory(question)), ['fixture-1']);
  assert.deepEqual(fitted(toolHistory(question, reasoning)), ['fixture-1']);
  for (const opaque of [
    toolHistory([{ type: 'input_text', text: question }, { type: 'input_image', source: { type: 'url', url: 'https://fixture.invalid/fit.png' } }]),
    toolHistory(question, { ...reasoning, encryptedContent: 'opaque' }),
    toolHistory(question, { ...reasoning, content: [{ ...reasoning.content[0], providerState: [{ type: 'google.thought_signature', signature: 'b3BhcXVl', encoding: 'base64' }] }] }),
    toolHistory(question, { type: 'function_call_output', callId: 'call_earlier', output: [{ type: 'input_image', source: { type: 'url', url: 'https://fixture.invalid/fit.png' } }] }),
  ]) assert.deepEqual(fitted(opaque), ['fixture-0', 'fixture-1']);
});
