// Catalogue routing and operator ModelGroups: invented aliases, fallback rules
// and strategies over installed deployments, compiled into their own authority.
// Converted from scripts/sdk-runtime/catalogue-routing.test.mjs and
// model-group-differential.test.mjs. Each case's `checkGateway` holds the
// reference to the attempt sequence the scenario states; the SDK drivers then
// reproduce its upstream requests and outcome.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { OPENAI_COMPATIBLE_HOSTS } from '@tokedex/openai-compatible';
import { compileProviderConfiguration, sealArtifact, type CompiledGroupOperation } from '@tokedex/provider-configuration';

import { seededData } from '../../config/seeded-store.fixtures.js';
import { fixtureCredentials, installedCatalogue, retainAuthorityClosure, withDeployments } from './authority.fixtures.js';
import { FIXTURE_PROVIDER_KEY } from './corpus.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import { addSignedThinking } from './echo-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire, pickSpanningResponsesGroup } from './selection.js';
import { nativeFixture, nativeToolFixture } from './upstream.fixtures.js';

const chat = 'openai.chat-completions';
const responses = 'openai.responses';
const messages = 'anthropic.messages';
const google = 'google.generate-content';
const tools = ['alpha', 'beta'].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
const unavailable = { status: 503, json: { error: { message: 'temporarily unavailable' } } };
const limited = { status: 429, json: { error: { message: 'rate limit' } } };
const PDF = 'data:application/pdf;base64,JVBERi0xLjcKJSVFT0Y=';
// One attempt per Group and no follow-up retries: the strategy of the Groups a cross-group fallback walks.
const SINGLE_STRATEGY = { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' };

/**
 * No installed Group routes a capability, so a case authors one from a
 * file-reading tenant Group: a copy that reads no files and routes them to an
 * unaddressed copy that does, both at one invented address.
 */
function fileRouted(group: any, contracts: readonly any[], name: string): [any, any] {
  const files = new Set(contracts.filter((contract: any) => contract.capabilityId === 'input.file').map((contract: any) => contract.behaviorContractId));
  const publicModelId = `fixture/${name}`;
  const reader = { ...group, groupId: `fixture-${name}-files`, publicModelId, addressable: false, discovery: { listed: false } };
  return [{ ...group, groupId: `fixture-${name}`, publicModelId,
    behaviorSelections: group.behaviorSelections.filter((selection: any) => !files.has(selection.behaviorContractId)),
    routing: { ...group.routing, capabilityRoutes: [{ capabilityId: 'input.file', groupId: reader.groupId }] } }, reader];
}

function unseal({ revision: _revision, contentDigest: _digest, ...fields }: any): any {
  return fields;
}

const origin = (url: string): string => new URL(url).origin;

/** The reference made exactly these attempts, in order, at these deployments' origins. */
function attempts(expected: readonly any[], check: (run: ReferenceRun) => void = () => {}): (run: ReferenceRun) => void {
  return (run) => {
    assert.deepEqual(run.upstream.map(({ url }) => origin(url)), expected.map((deployment) => origin(deployment.providerApiOrigin)), 'upstream attempt origins');
    check(run);
  };
}

const outcomeText = (run: ReferenceRun): string => JSON.stringify(run.golden.outcome);
const refusedWith = ({ golden: { outcome } }: ReferenceRun): number | undefined => (outcome.accepted ? undefined : outcome.status);

interface RoutingCases {
  readonly routing: ReturnType<DifferentialFamily['build']>;
  readonly countTokens: ReturnType<DifferentialFamily['build']>;
}

/** Compile the invented aliases and ModelGroups once; both families draw on them. */
async function routingCases(): Promise<RoutingCases> {
  const source = installedCatalogue();
  const { registries, modelMetadata } = source;
  const compiled = onOneWire(source.compiled);
  const deployments = new Map<string, any>(compiled.deployments.map((row: any) => [row.deploymentId, row]));
  const hosts = (group: any): any[] => group.deploymentIds.map((id: string) => deployments.get(id));
  const usable = (g: any): boolean => g.enabled && g.addressable !== false && hosts(g).every((d) => d.enabled && !Object.keys(d.slots ?? {}).length);
  const available = compiled.deploymentGroups.filter(usable);
  function select(dialect: string, predicate: (group: any, hosted: any[]) => boolean): any {
    const group = available.find((g: any) => g.clientDialectId === dialect && predicate(g, hosts(g)));
    assert.ok(group, `missing installed binding for ${dialect} ${predicate}`);
    return group;
  }
  const retained = new Set<string>();
  const modelGroups: any[] = [];
  const strategies: Record<string, any> = {};
  const tenant = structuredClone(unseal(source.tenantConfiguration));
  // ModelGroup candidates on one dialect share a projection contract.
  const projectionOf = (g: any): string => JSON.stringify(tenant.deploymentGroups.find((entry: any) => entry.groupId === g.groupId).projectionContractRef);
  const sameProjection = (a: any, b: any): boolean => projectionOf(a) === projectionOf(b);
  // A reviewed strategy stays installed after the ModelGroups that used it are gone.
  function reviewedStrategy(id: string): any {
    const strategy = registries.modelGroupStrategy.strategies.find((entry: any) => entry.id === id);
    assert.ok(strategy, `missing reviewed strategy ${id}`);
    return { modelGroupStrategyId: strategy.id, modelGroupStrategyVersion: strategy.version };
  }
  function modelGroup(name: string, groups: readonly any[], { facts = {}, pipeline = [], fallback = [], strategyRef, providers }: any = {}): string {
    const id = `fixture-${name}`;
    if (!strategyRef) {
      strategyRef = { operator: id };
      strategies[id] = { language: 'strategy-tree.v1', strategy: { pipeline }, facts, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: fallback };
    }
    modelGroups.push({ modelGroupId: id, publicModelId: `fixture/${name}`, enabled: true, discovery: { listed: true }, strategyRef,
      maxRequestNativeAttempts: fallback.length ? 2 : 1, fallbackEligibleFailureClasses: fallback, ...(providers ? { providers } : {}),
      models: groups.map((g) => ({ modelId: g.canonicalModelId, deploymentGroups: [{ groupId: g.groupId, clientDialectId: g.clientDialectId }] })) });
    return `fixture/${name}`;
  }
  function alias(group: any, name: string, routing: any, deploymentIds = group.deploymentIds): any {
    const original = tenant.deploymentGroups.find((g: any) => g.groupId === group.groupId);
    const copy = { ...original, groupId: `fixture-${name}`, publicModelId: `fixture/${name}`, deploymentIds, routing: { ...original.routing, ...routing } };
    tenant.deploymentGroups.push(copy);
    retained.add(copy.groupId);
    return { ...group, ...copy };
  }
  const cases: any[] = [];
  const success = (g: any, i = 0, stream = false): any => nativeFixture({ dialect: singleWireOperation<any>(g).providerDialectId, upstreamModelId: hosts(g)[i].upstreamModelId }, stream);
  const respond = (model: string, fields: any = {}): any => ({ operation: 'responses.create', input: { model, input: 'Hello', store: false, ...fields } });
  const chatCall = (model: string, fields: any = {}): any => ({ operation: 'chat.completions.create', input: { model, messages: [{ role: 'user', content: 'Hello' }], ...fields } });
  const scenario = (name: string, call: any, accepted: boolean, expected: readonly any[], check?: (run: ReferenceRun) => void, more: any = {}): void => {
    cases.push({ name, ...call, accepted, calls: expected.length, checkGateway: attempts(expected, check), ...more });
  };

  const namedSource = select(responses, (group) => group.routing.whenUnavailableGroupId !== undefined);
  const alternate = compiled.deploymentGroups.find((group: any) => group.groupId === namedSource.routing.whenUnavailableGroupId);
  const [otherHost] = hosts(alternate);
  retained.add(namedSource.groupId);
  // Provider isolation and an explicit provider pin must both select this transport before dispatch.
  const otherCredentials = { [otherHost.credentialResolverRef.reference]: FIXTURE_PROVIDER_KEY };
  scenario('a named model uses its alternate transport when only that credential is available', {
    ...respond(namedSource.publicModelId), fixtures: [success(alternate)],
  }, true, [otherHost], undefined, { credentials: otherCredentials });
  scenario('a named model follows the provider pin to its alternate transport', {
    ...respond(namedSource.publicModelId), providers: [otherHost.providerId], nativeHeaders: { 'x-tokedex-provider': otherHost.providerId },
    fixtures: [success(alternate)],
  }, true, [otherHost]);
  scenario('stored responses stay on the alternate transport of a named model', {
    steps: [respond(namedSource.publicModelId, { store: true }), respond(namedSource.publicModelId, { previous_response_id: '$previous' })],
    fixtures: [success(alternate), success(alternate)],
  }, true, [otherHost, otherHost], undefined, { credentials: otherCredentials });

  // A stored turn keeps the transport that served it, whatever readiness would pick now, and only its own Groups take it.
  const pinnedToOther = { providers: [otherHost.providerId], nativeHeaders: { 'x-tokedex-provider': otherHost.providerId } };
  scenario('a stored turn on the alternate transport stays there while the primary is ready', {
    steps: [{ ...respond(namedSource.publicModelId, { store: true }), ...pinnedToOther }, respond(namedSource.publicModelId, { previous_response_id: '$previous' })],
    fixtures: [success(alternate), success(alternate)],
  }, true, [otherHost, otherHost]);
  // A tool handle belongs to the Group that issued it: another model's request carrying it is refused,
  // even on the same provider, and never dispatched with the stored signature.
  const chatSource = select(chat, (group) => group.routing.whenUnavailableGroupId !== undefined);
  const chatOther = select(chat, (group) => group.routing.whenUnavailableGroupId !== undefined && group.publicModelId !== chatSource.publicModelId);
  const alternateOf = (group: any) => compiled.deploymentGroups.find((row: any) => row.groupId === group.routing.whenUnavailableGroupId);
  const [custodian] = hosts(alternateOf(chatSource));
  const [otherCustodian] = hosts(alternateOf(chatOther));
  retained.add(chatSource.groupId);
  retained.add(chatOther.groupId);
  const lookup = { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } } };
  const pinTo = (host: any) => ({ providers: [host.providerId], nativeHeaders: { 'x-tokedex-provider': host.providerId } });
  const issued = { ...chatCall(chatOther.publicModelId, { tools: [lookup] }), ...pinTo(otherCustodian) };
  const carried = chatCall(chatSource.publicModelId, { tools: [lookup], messages: [...issued.input.messages,
    { role: 'assistant', content: null, tool_calls: [{ id: '$nativeCallId', type: 'function', function: { name: 'lookup', arguments: '{"key":"value"}' } }] },
    { role: 'tool', tool_call_id: '$nativeCallId', content: 'fixture answer' }] });
  scenario("a tool handle from another model's Group is refused before dispatch", {
    steps: [issued, { ...carried, ...pinTo(custodian) }],
    fixtures: [nativeToolFixture({ dialect: singleWireOperation<any>(alternateOf(chatOther)).providerDialectId, upstreamModelId: otherCustodian.upstreamModelId }, false),
      success(alternateOf(chatOther))],
  }, false, [otherCustodian]);

  // A forced tool choice passes over a member with no reviewed authority for it, before any call, to one that honours it exactly.
  const choiceContracts = new Map<string, any>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row]));
  const choiceDomains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
  const forcedChoices = { named: ['tools.named-function-choice', { type: 'function', function: { name: 'lookup' } }], required: ['tools.required-choice', 'required'] } as const;
  const honouring = (g: any, d: any, capabilityId: string): 'exact' | 'lossy' | 'missing' => {
    const grouped = new Set(singleWireOperation<CompiledGroupOperation>(g).effectiveBehaviorBindings.filter((binding: any) => choiceContracts.get(binding.behaviorContractId)?.capabilityId === capabilityId)
      .map((binding: any) => binding.behaviorContractId));
    const values = d.operations.find((op: any) => op.operationId === singleWireOperation<CompiledGroupOperation>(g).operationId).effectiveBehaviorBindings
      .filter((binding: any) => grouped.has(binding.behaviorContractId)).flatMap((binding: any) => binding.parameterBindings)
      .filter((parameter: any) => parameter.parameterId === 'control.honoring').map((parameter: any) => choiceDomains.get(parameter.parameterDomainId).domain.values);
    if (values.length === 0) return 'missing';
    return values.every((domain: readonly string[]) => domain.includes('EXACT')) ? 'exact' : 'lossy';
  };
  const honoursEvery = (g: any, d: any, state: string) => Object.values(forcedChoices).every(([capabilityId]) => honouring(g, d, capabilityId) === state);
  const forcing = select(chat, (g, ds) => singleWireOperation<CompiledGroupOperation>(g).providerDialectId === chat && g.routingStrategy.routingStrategyId === 'routing.ordered.v1'
    && ds.some((d) => honoursEvery(g, d, 'missing')) && ds.some((d) => honoursEvery(g, d, 'exact')));
  const unauthorised = hosts(forcing).find((d) => honoursEvery(forcing, d, 'missing'));
  const authorised = hosts(forcing).find((d) => honoursEvery(forcing, d, 'exact'));
  const forced = alias(forcing, 'forced-choice', { maxTotalNativeAttempts: 2 }, [unauthorised.deploymentId, authorised.deploymentId]);
  for (const [choice, [, value]] of Object.entries(forcedChoices)) for (const streamed of [false, true]) {
    const delivery = streamed ? 'stream' : 'create';
    for (const fidelity of ['strict', 'best_effort']) {
      scenario(`a ${choice} tool choice passes over a member without authority for it at ${fidelity} on ${delivery}`, {
        ...chatCall(forced.publicModelId, { tools: [lookup], tool_choice: value, ...(streamed ? { stream_options: { include_usage: true } } : {}) }),
        operation: `chat.completions.${delivery}`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
        fixtures: [nativeToolFixture({ dialect: chat, upstreamModelId: authorised.upstreamModelId }, streamed)], upstreamBody: { tool_choice: value },
      }, true, [authorised]);
    }
  }
  // The pin leaves no member that can take the request, so the gateway names the providers that could.
  scenario('a forced tool choice pinned to a member without authority for it is refused before dispatch', {
    ...chatCall(forced.publicModelId, { tools: [lookup], tool_choice: 'required' }), providers: [unauthorised.providerId],
    nativeHeaders: { 'x-tokedex-provider': unauthorised.providerId }, fixtures: [],
  }, false, [], (run) => assert.match(outcomeText(run), new RegExp(authorised.providerId, 'u')));
  // A pin refusal recommends only a provider that has a key here and serves the request as sent, so
  // following it never leads back to the provider the caller started from. With only the refusing
  // member keyed, its own refusal names the setting to change, and a pin to the member without a key
  // recommends nothing.
  const onlyUnauthorisedKeyed = { credentials: { [unauthorised.credentialResolverRef.reference]: FIXTURE_PROVIDER_KEY } };
  const recommends = (run: ReferenceRun): unknown => (run.golden.outcome as any).error?.providers;
  scenario('a pin to a keyed member that refuses a forced tool choice names that refusal, not a provider without a key', {
    ...chatCall(forced.publicModelId, { tools: [lookup], tool_choice: 'required' }), providers: [unauthorised.providerId],
    nativeHeaders: { 'x-tokedex-provider': unauthorised.providerId }, fixtures: [], issuePath: '$.toolChoice',
  }, false, [], (run) => {
    assert.equal((run.golden.outcome as any).error?.code, 'unsupported');
    assert.doesNotMatch(outcomeText(run), new RegExp(authorised.providerId, 'u'));
  }, onlyUnauthorisedKeyed);
  scenario('a pin to a member without a key recommends no provider that refuses the request', {
    ...chatCall(forced.publicModelId, { tools: [lookup], tool_choice: 'required' }), providers: [authorised.providerId],
    nativeHeaders: { 'x-tokedex-provider': authorised.providerId }, fixtures: [], messagePath: 'Providers that can serve it here: none.',
  }, false, [], (run) => {
    assert.deepEqual(recommends(run), []);
    assert.match(outcomeText(run), /\$\.toolChoice/u, 'it says what the keyed provider refuses');
  }, onlyUnauthorisedKeyed);

  const multi = select(responses, (g, ds) => singleWireOperation<CompiledGroupOperation>(g).providerDialectId === chat && ds.length >= 3
    && g.routingStrategy.routingStrategyId === 'routing.ordered.v1' && new Set(ds.map((d) => d.providerId)).size === ds.length);
  // Cross-group fallback is not combined with follow-up retries, so the siblings use a strategy without them.
  const siblings = ['first', 'second', 'third'].map((name, i) => alias(multi, name, { routingStrategyRef: SINGLE_STRATEGY, maxTotalNativeAttempts: 1,
    ...(i === 0 ? { maxRequestNativeAttempts: 3, fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: ['fixture-second', 'fixture-third'] }] } : {}),
  }, [...multi.deploymentIds.slice(i), ...multi.deploymentIds.slice(0, i)]));
  const next = alias(multi, 'one-attempt', { maxTotalNativeAttempts: 1 });
  const other = select(responses, (g) => g.canonicalModelId !== multi.canonicalModelId && singleWireOperation<any>(g).providerDialectId === responses);
  const pinned = modelGroup('pinned', [siblings[0], other], { fallback: ['provider-unavailable'] });
  for (const delivery of ['create', 'stream']) {
    const operation = `responses.${delivery}`;
    scenario(`changed failure class stops sibling fallback on ${delivery}`, { ...respond(siblings[0].publicModelId), operation, fixtures: [unavailable, limited] },
      false, hosts(multi).slice(0, 2), (run) => assert.match(outcomeText(run), /rate.limit|429/iu));
    scenario(`a pinned follow-up attempts its deployment once on ${delivery}`, {
      steps: [respond(pinned, { store: true }), { ...respond(pinned, { previous_response_id: '$previous' }), operation }],
      fixtures: [success(multi), unavailable],
    }, false, [hosts(multi)[0], hosts(multi)[0]], (run) => assert.match(outcomeText(run), /unavailable|503/iu));
  }

  // A provider stream that is only an error event, before anything reached the caller, is the provider's
  // error: the walk moves on as it would on the same HTTP error, and a lone member's caller gets what that
  // HTTP error would give. Each in-band error has an HTTP twin case: the same envelope at its documented status.
  const errorStream = (data: any): any => ({ text: `event: error\ndata: ${JSON.stringify({ type: 'error', ...data })}\n\n` });
  const anthropicError = (type: string, message: string): any => errorStream({ error: { type, message } });
  const anthropicHttp = (status: number, type: string, message: string): any => ({ status, json: { type: 'error', error: { type, message } } });
  // A Group with two Messages providers. It can also have members on another wire, which its aliases list last so no case reaches them.
  const messagesGroups = onOneWire(source.compiled, messages).deploymentGroups.filter((g: any) => g.clientDialectId === messages
    && singleWireOperation<CompiledGroupOperation>(g).providerDialectId === messages);
  const messagesHosted = messagesGroups.find((g: any) => usable(g)
    && g.routing.whenUnavailableGroupId === undefined && new Set(hosts(g).map((d) => d.providerId)).size >= 2);
  assert.ok(messagesHosted, 'no installed Group has two Messages providers');
  const messagesFirst = [...new Set([...messagesHosted.deploymentIds, ...source.compiled.deploymentGroups.find((g: any) => g.groupId === messagesHosted.groupId).deploymentIds])];
  const streamOf = (model: string): any => ({ operation: 'messages.stream', input: { model, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 64 } });
  const errorWalk = alias(messagesHosted, 'stream-error-walk', { maxTotalNativeAttempts: 2 }, messagesFirst);
  const errorAlone = alias(messagesHosted, 'stream-error-alone', { maxTotalNativeAttempts: 1 }, messagesFirst);
  scenario('a stream that is only a provider error event moves to the next member', {
    ...streamOf(errorWalk.publicModelId), fixtures: [anthropicError('overloaded_error', 'Overloaded'), success(messagesHosted, 1, true)],
  }, true, hosts(messagesHosted).slice(0, 2));
  scenario('a stream that is only a billing error event moves to the next member, as an HTTP 402 does', {
    ...streamOf(errorWalk.publicModelId), fixtures: [anthropicError('billing_error', 'Your credit balance is too low'), success(messagesHosted, 1, true)],
  }, true, hosts(messagesHosted).slice(0, 2));
  scenario('a member\'s HTTP 402 billing error moves to the next member', {
    ...streamOf(errorWalk.publicModelId), fixtures: [anthropicHttp(402, 'billing_error', 'Your credit balance is too low'), success(messagesHosted, 1, true)],
  }, true, hosts(messagesHosted).slice(0, 2));
  for (const [delivery, operation, stream] of [['create', 'messages.create', false], ['stream', 'messages.stream', true]] as const) {
    scenario(`a member that does not serve the model moves to the next member on ${delivery}`, {
      ...streamOf(errorWalk.publicModelId), operation, fixtures: [anthropicHttp(404, 'not_found_error', 'Model not available.'), success(messagesHosted, 1, stream)],
    }, true, hosts(messagesHosted).slice(0, 2));
    const sentModel = hosts(messagesHosted)[0].upstreamModelId;
    const missing = (model: string) => ({ code: 'model_not_found', message: `Model not found: ${model}` });
    scenario(`a labelled 404 naming the dispatched model moves on at ${delivery}`, {
      ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, json: { error: missing(sentModel) } }, success(messagesHosted, 1, stream)],
    }, true, hosts(messagesHosted).slice(0, 2));
    scenario(`a Messages container ID ends the call on a missing model on ${delivery}`, {
      operation, input: { ...streamOf(errorWalk.publicModelId).input, container: 'cntr_fixture' },
      fixtures: [anthropicHttp(404, 'not_found_error', `model: ${sentModel}`)],
    }, false, hosts(messagesHosted).slice(0, 1), (run) => {
      assert.equal(refusedWith(run), 400, outcomeText(run));
    }, { errorStatus: 400, providerSubkind: 'BadRequest' });
    const properties = Object.fromEntries(['prompt', 'batch', 'file_id', 'conversation'].map((name) => [name, { type: 'string' }]));
    scenario(`a missing model moves on with resource names in a function schema on ${delivery}`, {
      operation, input: { ...streamOf(errorWalk.publicModelId).input, tools: [{ name: 'run', input_schema: { type: 'object', properties } }] },
      fixtures: [{ status: 404, json: { error: missing(sentModel) } }, success(messagesHosted, 1, stream)],
    }, true, hosts(messagesHosted).slice(0, 2));
    scenario(`a labelled 404 with the full missing endpoint message moves on at ${delivery}`, {
      ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, json: {
        error_code: 'ENDPOINT_NOT_FOUND', message: 'The given endpoint does not exist, please retry after checking the specified model and version deployment exists.',
      } }, success(messagesHosted, 1, stream)],
    }, true, hosts(messagesHosted).slice(0, 2));
    for (const [reason, error] of [
      ['a different parameter', { param: 'file', message: 'Resource missing' }],
      ['a structured model', { model: 'other' }],
    ] as const) {
      scenario(`a labelled 404 for ${reason} ends the call on ${delivery}`, {
        ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, json: { error } }],
      }, false, hosts(messagesHosted).slice(0, 1), (run) => assert.equal(refusedWith(run), 400, outcomeText(run)), { errorStatus: 400, providerSubkind: 'BadRequest' });
    }
    for (const [reason, error] of [
      ['another model', missing('another-model')],
      ['a longer model id', missing(`${sentModel}-extended`)],
      ['a quoted model', { message: 'The model `other` does not exist' }],
      ['a different bare model id', { message: 'No matching target server found for model other/model-2' }],
      ['a different model path', { message: 'models/model-2 is not found' }],
    ] as const) {
      scenario(`a labelled 404 mentioning ${reason} in text moves on at ${delivery}`, {
        ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, json: { error } }, success(messagesHosted, 1, stream)],
      }, true, hosts(messagesHosted).slice(0, 2));
    }
    scenario(`a 404 naming another model in provider metadata moves on at ${delivery}`, {
      ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, json: {
        code: 404, reason: 'MODEL_NOT_FOUND', message: 'model not found', metadata: { reason: 'model: other/model-2 not found' },
      } }, success(messagesHosted, 1, stream)],
    }, true, hosts(messagesHosted).slice(0, 2));
    const first = hosts(messagesHosted)[0];
    scenario(`a provider pin keeps a bare 404 on the first member on ${delivery}`, {
      ...streamOf(errorWalk.publicModelId), operation, providers: [first.providerId], nativeHeaders: { 'x-tokedex-provider': first.providerId },
      fixtures: [{ status: 404, text: '' }],
    }, false, [first], (run) => assert.equal(refusedWith(run), 400, outcomeText(run)), { errorStatus: 400, providerSubkind: 'BadRequest' });
    for (const [reason, body] of [
      ['prose after a colon', { json: { message: 'Model not found: The requested model does not exist.' } }],
      ['the requested Google URL', { text: `The requested URL /v1beta/models/${sentModel}:generateContent was not found on this server.` }],
      ['an empty body', { text: '' }],
      ['plain text', { text: 'No matching route found. It is likely because the model specified in your request is not configured in the Gateway.' }],
      ['an unmatched route', { json: { message: 'no Route matched with those values', request_id: 'fixture' } }],
      ['a missing resource', { json: { code: '', type: 'invalid_request_error', message: 'The requested resource was not found' } }],
      ['an unnamed endpoint', { json: { error: { error_code: 'ENDPOINT_NOT_FOUND' } } }],
      ['a vague message', { json: { error: { code: 'model_not_found', message: 'Resource missing' } } }],
      ['a detail field', { json: { detail: "This resource isn't available. Check the ID and try again." } }],
      ['a missing file without a file reference', anthropicHttp(404, 'not_found_error', 'File `file_fixture` not found.')],
      ['missing cache metadata without a cache reference', { json: { error: { status: 'NOT_FOUND', message: 'Not found: cached content metadata for 1.' } } }],
    ] as const) {
      scenario(`a 404 with ${reason} moves on at ${delivery}`, {
        ...streamOf(errorWalk.publicModelId), operation, fixtures: [{ status: 404, ...body }, success(messagesHosted, 1, stream)],
      }, true, hosts(messagesHosted).slice(0, 2));
    }
  }

  // One Group served on two wires: its first member on the Messages API, its second on Chat Completions.
  const dialectOf = (d: any): string => d.operations[0].providerDialectId;
  // The cases need a Messages member that signs its thinking, and two Chat members so one can fail over to the other.
  const signsThinking = (d: any): boolean => dialectOf(d) === messages && d.operations[0].effectiveBehaviorBindings.some((binding: any) => /signed-reasoning-state/u.test(binding.behaviorContractId));
  const twoWires = source.compiled.deploymentGroups.find((g: any) => g.clientDialectId === messages && g.operations.length > 1 && usable(g)
    && hosts(g).some(signsThinking) && hosts(g).filter((d) => dialectOf(d) === chat).length >= 2);
  assert.ok(twoWires, 'a Messages Group with a member that signs thinking and two Chat members');
  const wireMembers = [hosts(twoWires).find(signsThinking), hosts(twoWires).find((d) => dialectOf(d) === chat)];
  const wires = alias(twoWires, 'two-wires', { maxTotalNativeAttempts: 2 }, [...new Set([...wireMembers.map((d) => d.deploymentId), ...twoWires.deploymentIds])]);
  const chatFirst = alias(twoWires, 'chat-wire-first', { maxTotalNativeAttempts: 2 }, [...new Set([...[...wireMembers].reverse().map((d) => d.deploymentId), ...twoWires.deploymentIds])]);
  const onWire = (i: number, stream: boolean): any => nativeFixture({ dialect: dialectOf(wireMembers[i]), upstreamModelId: wireMembers[i].upstreamModelId }, stream);
  const paths = (run: ReferenceRun): string[] => run.upstream.map(({ url }) => new URL(url).pathname.split('/').at(-1)!);
  const bothWires = (run: ReferenceRun): void => assert.deepEqual(paths(run), ['messages', 'completions']);
  const reportOf = (run: ReferenceRun): string => JSON.stringify((run.golden.exchanges[0]!.response as any).headers ?? {});
  const FOREIGN = 'foreign_reasoning_state_dropped';
  const SIGNED = 'fixture-minimax-signature';
  const signedTurn = (model: string): any[] => [
    { role: 'user', content: 'Ready?' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'A plan.', signature: `tokedex.minimax-thinking.v1:${JSON.stringify(SIGNED)}` }, { type: 'text', text: `Yes, on ${model}.` }] },
    { role: 'user', content: 'Go on.' },
  ];
  scenario('a stream whose overloaded error event comes before any output moves to a member on another wire', {
    ...streamOf(wires.publicModelId), fixtures: [anthropicError('overloaded_error', 'Overloaded'), onWire(1, true)],
  }, true, wireMembers, bothWires);
  const [started] = onWire(0, true).text.split('event: content_block_stop');
  scenario('a stream that fails after its first output never moves to a member on another wire', {
    ...streamOf(wires.publicModelId), fixtures: [{ text: `${started}${anthropicError('overloaded_error', 'Overloaded').text}` }],
  }, false, wireMembers.slice(0, 1), (run) => assert.equal(refusedWith(run), 200, outcomeText(run)));
  for (const [delivery, stream] of [['create', false], ['stream', true]] as const) {
    const call = { ...streamOf(wires.publicModelId), operation: `messages.${delivery}` };
    const slow = anthropicHttp(429, 'rate_limit_error', 'Slow down');
    scenario(`a rate-limited member moves to a member on another wire on ${delivery}`, { ...call, fixtures: [slow, onWire(1, stream)] }, true, wireMembers, bothWires);
    const back = { ...streamOf(chatFirst.publicModelId), operation: `messages.${delivery}` };
    scenario(`a rate-limited member on another wire moves to a member on the client's own on ${delivery}`, { ...back, fixtures: [anthropicHttp(429, 'rate_limit_error', 'Slow down'), onWire(0, stream)] }, true, [...wireMembers].reverse(),
      (run) => assert.deepEqual(paths(run), ['completions', 'messages']));
    const signed = { ...call, input: { ...call.input, messages: signedTurn(wires.publicModelId) } };
    const on = (i: number, fidelity: string): any => ({ ...signed, fidelity, providers: [wireMembers[i].providerId],
      nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': wireMembers[i].providerId } });
    scenario(`signed thinking returns to the wire that signed it on ${delivery}`, { ...on(0, 'strict'), fixtures: [onWire(0, stream)] }, true, wireMembers.slice(0, 1), (run) => {
      assert.ok(JSON.stringify(run.upstream[0]!.body).includes(SIGNED));
    });
    scenario(`another wire never gets signed thinking, and its loss is reported on ${delivery}`, { ...on(1, 'best_effort'), fixtures: [onWire(1, stream)] }, true, wireMembers.slice(1), (run) => {
      assert.ok(!JSON.stringify(run.upstream[0]!.body).includes(SIGNED));
      assert.ok(reportOf(run).includes(FOREIGN), reportOf(run));
    });
    scenario(`strict refuses signed thinking on another wire on ${delivery}`, { ...on(1, 'strict'), fixtures: [] }, false, []);
    const foreignTurn = signedTurn(wires.publicModelId).map((turn) => turn.role === 'assistant' ? { ...turn, content: [{ ...turn.content[0], signature: 'fixture-foreign-signature' }, turn.content[1]] } : turn);
    scenario(`strict refuses another provider's signed thinking on a wire that signs its own on ${delivery}`, { ...on(0, 'strict'), input: { ...call.input, messages: foreignTurn }, fixtures: [] }, false, [], (run) => {
      assert.match(outcomeText(run), /reasoning state from another provider/u);
    });
    scenario(`a rate-limited member keeps a request whose signed thinking another wire would drop on ${delivery}`, { ...signed, fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' },
      // A follow-up turn tries its provider three times.
      fixtures: Array.from({ length: 3 }, () => ({ ...slow, headers: { 'retry-after': '0' } })) }, false, Array.from({ length: 3 }, () => wireMembers[0]), (run) => {
      assert.equal(refusedWith(run), 429, outcomeText(run));
    });
  }

  // The same model for Chat and Responses callers. Its first member signs thinking on the Messages API, which Chat can't carry.
  const sameModel = (dialect: string): any => {
    const group = source.compiled.deploymentGroups.find((g: any) => g.enabled && g.clientDialectId === dialect && g.publicModelId === twoWires.publicModelId);
    assert.deepEqual(group?.operations.length, 2, `a ${dialect} Group for the same model`);
    return group;
  };
  const [signer, chatHost] = wireMembers;
  const nextChatHost = hosts(twoWires).find((d) => dialectOf(d) === chat && d !== chatHost);
  const order = (first: readonly any[]): string[] => [...new Set([...first.map((d) => d.deploymentId), ...twoWires.deploymentIds])];
  const signerFirst = alias(sameModel(chat), 'chat-signer-first', { maxTotalNativeAttempts: 2 }, order([signer, chatHost]));
  const signerSecond = alias(sameModel(chat), 'chat-signer-second', { maxTotalNativeAttempts: 2 }, order([chatHost, signer, nextChatHost]));
  const responsesSigner = alias(sameModel(responses), 'responses-signer-first', { maxTotalNativeAttempts: 2 }, order([signer, chatHost]));
  const signedAnswer = (stream: boolean): any => { const fixture = onWire(0, stream); addSignedThinking(fixture, stream, SIGNED); return fixture; };
  const pinnedTo = (d: any, fidelity: string): any => ({ fidelity, providers: [d.providerId], nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': d.providerId } });
  const unpinned = (fidelity: string): any => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
  const THOUGHT = 'I checked.';
  const ECHO_OMITTED = 'provider.degradation.chat.reasoning_echo_omitted';
  const SIGNATURE_OMITTED = 'provider.degradation.anthropic.thinking_signature_omitted';
  const sentThought = (run: ReferenceRun): boolean[] => run.upstream.map(({ body }) => JSON.stringify(body).includes(THOUGHT));
  const answerOf = (run: ReferenceRun): string => JSON.stringify([run.golden.exchanges, run.results]);
  for (const [delivery, stream] of [['create', false], ['stream', true]] as const) {
    const ask = (model: string, history = false): any => ({ operation: `chat.completions.${delivery}`, input: { model, messages: history
      ? [{ role: 'user', content: 'Ready?' }, { role: 'assistant', content: 'Yes.', reasoning_content: THOUGHT }, { role: 'user', content: 'Go on.' }]
      : [{ role: 'user', content: 'Ready?' }] } });
    for (const fidelity of ['strict', 'best_effort']) {
      scenario(`a Chat caller reads thinking from a member that signs it and is told the signature is left out at ${fidelity} on ${delivery}`, {
        ...ask(signerFirst.publicModelId), ...pinnedTo(signer, fidelity), fixtures: [signedAnswer(stream)],
      }, true, [signer], (run) => {
        assert.ok(answerOf(run).includes('Visible thought.'));
        assert.ok(answerOf(run).includes(SIGNATURE_OMITTED));
        assert.ok(!JSON.stringify(run.results).includes(SIGNED));
      });
      scenario(`echoed reasoning_content goes to a member that takes it back, ahead of one that can't, at ${fidelity} on ${delivery}`, {
        ...ask(signerFirst.publicModelId, true), ...unpinned(fidelity), fixtures: [onWire(1, stream)],
      }, true, [chatHost], (run) => assert.deepEqual(sentThought(run), [true]));
    }
    scenario(`strict refuses echoed reasoning_content on a member that can't take it back on ${delivery}`, {
      ...ask(signerFirst.publicModelId, true), ...pinnedTo(signer, 'strict'), fixtures: [],
    }, false, [], (run) => {
      assert.equal(refusedWith(run), 422, outcomeText(run));
      assert.ok(outcomeText(run).includes(`None of the requested providers (${signer.providerId}) can serve this request.`), outcomeText(run));
    }, { errorStatus: 422 });
    scenario(`best effort leaves echoed reasoning_content out on a member that can't take it back, and reports it on ${delivery}`, {
      ...ask(signerFirst.publicModelId, true), ...pinnedTo(signer, 'best_effort'), fixtures: [onWire(0, stream)],
    }, true, [signer], (run) => {
      assert.deepEqual(sentThought(run), [false]);
      assert.ok(reportOf(run).includes(ECHO_OMITTED), reportOf(run));
    });
    scenario(`strict passes over a member that can't take echoed reasoning_content back on failover on ${delivery}`, {
      ...ask(signerSecond.publicModelId, true), ...unpinned('strict'),
      fixtures: [...Array.from({ length: 3 }, () => ({ ...unavailable, headers: { 'retry-after': '0' } })), nativeFixture({ dialect: chat, upstreamModelId: nextChatHost.upstreamModelId }, stream)],
    }, true, [chatHost, chatHost, chatHost, nextChatHost], (run) => assert.deepEqual(sentThought(run), [true, true, true, true]));
    const include = ['reasoning.encrypted_content'];
    scenario(`a Responses caller gets signed thinking from the member that signs it on ${delivery}`, {
      operation: `responses.${delivery}`, input: { model: responsesSigner.publicModelId, input: 'Ready?', store: false, include }, ...pinnedTo(signer, 'strict'), fixtures: [signedAnswer(stream)],
    }, true, [signer], (run) => {
      assert.ok(answerOf(run).includes('Visible thought.'));
      assert.ok(answerOf(run).includes(`tokedex.minimax-thinking.v1:${SIGNED}`));
    });
    scenario(`signed thinking a Responses caller sends back returns to the member that signed it on ${delivery}`, {
      operation: `responses.${delivery}`, ...pinnedTo(signer, 'strict'), fixtures: [onWire(0, stream)],
      input: { model: responsesSigner.publicModelId, store: false, include, input: [
        { role: 'user', content: 'Ready?' },
        { type: 'reasoning', id: 'rs_fixture', summary: [], content: [{ type: 'reasoning_text', text: THOUGHT }], encrypted_content: `tokedex.minimax-thinking.v1:${SIGNED}` },
        { type: 'message', role: 'assistant', content: 'Yes.' }, { role: 'user', content: 'Go on.' },
      ] },
    }, true, [signer], (run) => {
      const [sent] = run.upstream.map(({ body }) => JSON.stringify(body));
      assert.ok(sent!.includes(SIGNED) && sent!.includes(THOUGHT), sent);
    });
  }

  // What only some of the model's members take: an image, an effort level and a forced tool choice.
  const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const imageReaders = hosts(twoWires).filter((d) => d.operations[0].effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'behavior.chat.image-input.v1'));
  const responsesSecond = alias(sameModel(responses), 'responses-signer-second', { maxTotalNativeAttempts: 2 }, order([chatHost, signer]));
  const imageCalls: Record<string, (delivery: string) => any> = {
    Chat: (delivery) => ({ operation: `chat.completions.${delivery}`, input: { model: signerSecond.publicModelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: IMAGE } }] }] } }),
    Responses: (delivery) => ({ operation: `responses.${delivery}`, input: { model: responsesSecond.publicModelId, store: false, input: [{ role: 'user', content: [{ type: 'input_text', text: 'What is this?' }, { type: 'input_image', image_url: IMAGE, detail: 'auto' }] }] } }),
    Messages: (delivery) => ({ operation: `messages.${delivery}`, input: { model: chatFirst.publicModelId, max_tokens: 64, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMAGE.split(',')[1] } }, { type: 'text', text: 'What is this?' }] }] } }),
  };
  for (const [api, call] of Object.entries(imageCalls)) {
    for (const [delivery, stream] of [['create', false], ['stream', true]] as const) for (const fidelity of ['strict', 'best_effort']) {
      scenario(`a ${api} caller's image goes to the member on another wire that reads images at ${fidelity} on ${delivery}`, {
        ...call(delivery), ...unpinned(fidelity), fixtures: [onWire(0, stream)],
      }, true, [signer], (run) => assert.ok(JSON.stringify(run.upstream[0]!.body).includes(IMAGE.split(',')[1]!)));
    }
    scenario(`a ${api} caller's image pinned to a member that reads none is refused, naming the ones that do`, {
      ...call('create'), ...pinnedTo(chatHost, 'best_effort'), fixtures: [],
    }, false, [], (run) => {
      assert.equal(refusedWith(run), 422, outcomeText(run));
      assert.deepEqual(recommends(run), imageReaders.map((d) => d.providerId).sort(), outcomeText(run));
    }, { errorStatus: 422 });
  }

  const levels = (d: any): string[] => d.operations.flatMap((op: any) => op.effectiveBehaviorBindings).flatMap((binding: any) => binding.parameterBindings)
    .filter((p: any) => p.parameterId === 'reasoning.effort')
    .flatMap((p: any) => source.compiled.parameterDomainDefinitions.find((row: any) => row.parameterDomainId === p.parameterDomainId).domain.values ?? []);
  assert.deepEqual(levels(signer), ['none'], 'the signing member turns thinking off but takes no level');
  const maxHosts = hosts(twoWires).filter((d) => levels(d).includes('max'));
  assert.ok(maxHosts.length > 0, 'another member takes effort max');
  const EFFORT_OMITTED = 'provider.degradation.anthropic.reasoning_effort_omitted';
  const effortCalls: Record<string, (effort: string) => any> = {
    Chat: (effort) => chatCall(signerFirst.publicModelId, { reasoning_effort: effort }),
    Responses: (effort) => respond(responsesSigner.publicModelId, { reasoning: { effort } }),
    Messages: (effort) => ({ operation: 'messages.create', input: { model: wires.publicModelId, max_tokens: 64, output_config: { effort }, messages: [{ role: 'user', content: 'Hello' }] } }),
  };
  for (const fidelity of ['strict', 'best_effort']) {
    for (const [api, call] of Object.entries(effortCalls)) {
      // At best effort only a Chat caller's level rules a member out: the others are served without it, and told so.
      if (api !== 'Chat' && fidelity === 'best_effort') continue;
      scenario(`a ${api} caller's effort max goes to a member that takes it, ahead of one that ignores levels, at ${fidelity}`, {
        ...call('max'), ...unpinned(fidelity), fixtures: [nativeFixture({ dialect: chat, upstreamModelId: maxHosts[0].upstreamModelId }, false)],
      }, true, maxHosts.slice(0, 1), (run) => assert.equal((run.upstream[0]!.body as any).reasoning_effort, 'max'));
    }
    scenario(`effort none turns thinking off on a member that ignores levels at ${fidelity}`, {
      ...effortCalls['Chat']!('none'), ...pinnedTo(signer, fidelity), fixtures: [onWire(0, false)],
    }, true, [signer], (run) => assert.deepEqual((run.upstream[0]!.body as any).thinking, { type: 'disabled' }));
  }
  for (const [api, call] of Object.entries(effortCalls)) for (const effort of ['low', 'max']) {
    for (const fidelity of api === 'Chat' ? ['strict', 'best_effort'] : ['strict']) {
      scenario(`a ${api} caller's effort ${effort} pinned to a member that ignores levels is refused at ${fidelity}, naming the members that take it`, {
        ...call(effort), ...pinnedTo(signer, fidelity), fixtures: [],
      }, false, [], (run) => {
        assert.equal(refusedWith(run), 422, outcomeText(run));
        assert.ok(maxHosts.every((d) => (recommends(run) as string[]).includes(d.providerId)) && !(recommends(run) as string[]).includes(signer.providerId), outcomeText(run));
      }, { errorStatus: 422 });
    }
    if (api === 'Responses') scenario(`best effort leaves out a ${api} caller's effort ${effort} pinned to a member that ignores levels, and reports it`, {
      ...call(effort), ...pinnedTo(signer, 'best_effort'), fixtures: [onWire(0, false)],
    }, true, [signer], (run) => {
      assert.ok(!JSON.stringify(run.upstream[0]!.body).includes('"effort"'), JSON.stringify(run.upstream[0]!.body));
      assert.ok(reportOf(run).includes(EFFORT_OMITTED), reportOf(run));
    });
    if (api === 'Messages') for (const [state, thinking] of [['on', {}], ['off', { thinking: { type: 'disabled' } }]] as const) {
      const asked = call(effort);
      scenario(`best effort sends a Messages caller's effort ${effort} with thinking ${state} unchanged to a member that ignores levels, and reports it`, {
        ...asked, input: { ...asked.input, ...thinking }, ...pinnedTo(signer, 'best_effort'), fixtures: [onWire(0, false)],
      }, true, [signer], (run) => {
        assert.deepEqual((run.upstream[0]!.body as any).output_config, { effort });
        assert.ok(reportOf(run).includes('provider.degradation.reasoning.effort_unhonoured'), reportOf(run));
      });
    }
  }

  // A member on another API reports the same loss under its own code, and loses hints this one's API carries.
  const [levelless] = hosts(twoWires).filter((d) => dialectOf(d) === chat && levels(d).length === 0);
  assert.ok(levelless, 'a Chat Completions member takes no effort level');
  const moving = Object.fromEntries([messages, responses].map((dialect) => [dialect,
    alias(sameModel(dialect), `levelless-second-${dialect === messages ? 'messages' : 'responses'}`, { maxTotalNativeAttempts: 2 }, order([signer, levelless]))]));
  const adaptive = { thinking: { type: 'adaptive' } };
  const cached = { metadata: { user_id: 'fixture-user' }, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }] }] };
  for (const [delivery, stream] of [['create', false], ['stream', true]] as const) {
    const ask = (fields: any): any => ({ operation: `messages.${delivery}`, input: { model: moving[messages]!.publicModelId, max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }], ...fields } });
    for (const [asked, call, lost] of [
      ["Responses caller's effort max", { ...respond(moving[responses]!.publicModelId, { reasoning: { effort: 'max' } }), operation: `responses.${delivery}` }, ['reasoning_effort_omitted']],
      ["Messages caller's effort max", ask({ output_config: { effort: 'max' } }), ['reasoning_effort_omitted']],
      ["Messages caller's adaptive thinking and effort max", ask({ ...adaptive, output_config: { effort: 'max' } }), ['reasoning_control_omitted', 'reasoning_effort_omitted']],
      ["Messages caller's adaptive thinking, cache mark and metadata", ask({ ...adaptive, ...cached }), ['cache_control_omitted', 'reasoning_control_omitted', 'request_metadata_omitted']],
    ] as const) {
      scenario(`a 429 on ${delivery} moves a ${asked} to another wire`, {
        ...call, ...unpinned('best_effort'), fixtures: [anthropicHttp(429, 'rate_limit_error', 'Slow down'), nativeFixture({ dialect: chat, upstreamModelId: levelless.upstreamModelId }, stream)],
      }, true, [signer, levelless], (run) => {
        for (const loss of lost) assert.ok(reportOf(run).includes(`provider.degradation.openai.${loss}`), reportOf(run));
        assert.ok(!reportOf(run).includes('effort_unhonoured'), reportOf(run));
      });
    }
  }

  const keyRefused = alias(sameModel(chat), 'cache-key-refused-second', { maxTotalNativeAttempts: 2 }, order([signer, levelless, chatHost]));
  scenario('a 429 passes over a member that refuses the prompt cache key', {
    ...chatCall(keyRefused.publicModelId, { prompt_cache_key: 'fixture-key' }), ...unpinned('best_effort'), fixtures: [anthropicHttp(429, 'rate_limit_error', 'Slow down'), onWire(1, false)],
  }, true, [signer, chatHost]);
  const budgeted = { thinking: { type: 'enabled', budget_tokens: 1024 } };
  const budgetCall = (fields: any): any => ({ operation: 'messages.create', input: { model: moving[messages]!.publicModelId, max_tokens: 2048, messages: [{ role: 'user', content: 'Hello' }], ...budgeted, ...fields } });
  const BUDGET_IGNORED = 'provider.degradation.reasoning.thinking_budget_unhonoured';
  scenario('best effort sends a thinking budget pinned to a member that ignores budgets, and reports it', {
    ...budgetCall({}), ...pinnedTo(signer, 'best_effort'), fixtures: [onWire(0, false)],
  }, true, [signer], (run) => {
    assert.deepEqual((run.upstream[0]!.body as any).thinking, budgeted.thinking);
    assert.ok(reportOf(run).includes(BUDGET_IGNORED), reportOf(run));
  });
  scenario('strict refuses a thinking budget pinned to a member that ignores budgets', {
    ...budgetCall({}), ...pinnedTo(signer, 'strict'), fixtures: [],
  }, false, [], (run) => assert.equal(refusedWith(run), 422, outcomeText(run)), { errorStatus: 422 });
  const [budgetless] = imageReaders.filter((d) => dialectOf(d) === chat);
  scenario('a 429 moves a thinking budget from a member that drops it to one that ignores it', {
    ...budgetCall({ messages: imageCalls['Messages']!('create').input.messages }), ...unpinned('best_effort'), fixtures: [anthropicHttp(429, 'rate_limit_error', 'Slow down'), onWire(0, false)],
  }, true, [budgetless, signer], (run) => assert.ok(reportOf(run).includes(BUDGET_IGNORED), reportOf(run)));

  const forcedCall = { ...chatCall(signerFirst.publicModelId, { tools: [lookup], tool_choice: 'required' }) };
  for (const refusing of [signer, chatHost]) {
    scenario(`a forced tool choice pinned to ${refusing.providerId} names no provider that ignores it`, { ...forcedCall, ...pinnedTo(refusing, 'best_effort'), fixtures: [] }, false, [], (run) => {
      assert.equal(refusedWith(run), 422, outcomeText(run));
      assert.ok(!(recommends(run) as string[] | undefined ?? []).includes(signer.providerId), outcomeText(run));
    }, { errorStatus: 422 });
  }

  const DETAIL_OMITTED = 'provider.degradation.anthropic.image_detail_omitted';
  const [detailHost] = imageReaders.filter((d) => dialectOf(d) === chat);
  assert.ok(detailHost, 'a Chat Completions member reads images');
  const detailCall = (api: string, detail: string, delivery: string): any => api === 'Chat'
    ? { operation: `chat.completions.${delivery}`, input: { model: signerFirst.publicModelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: IMAGE, detail } }] }] } }
    : { operation: `responses.${delivery}`, input: { model: responsesSigner.publicModelId, store: false, input: [{ role: 'user', content: [{ type: 'input_text', text: 'What is this?' }, { type: 'input_image', image_url: IMAGE, detail }] }] } };
  const sentDetail = (run: ReferenceRun): boolean[] => run.upstream.map(({ body }) => JSON.stringify(body).includes('"detail"'));
  for (const api of ['Chat', 'Responses']) for (const [detail, delivery] of [['low', 'create'], ['high', 'create'], ['high', 'stream']] as const) {
    const call = detailCall(api, detail, delivery);
    const stream = delivery === 'stream';
    for (const fidelity of ['strict', 'best_effort']) {
      scenario(`a ${api} image at ${detail} detail goes to a member whose API takes it at ${fidelity} on ${delivery}`, {
        ...call, ...unpinned(fidelity), fixtures: [nativeFixture({ dialect: chat, upstreamModelId: detailHost.upstreamModelId }, stream)],
      }, true, [detailHost], (run) => assert.deepEqual(sentDetail(run), [true]));
    }
    scenario(`strict refuses a ${api} image at ${detail} detail pinned to a member that takes none on ${delivery}`, {
      ...call, ...pinnedTo(signer, 'strict'), fixtures: [],
    }, false, [], (run) => {
      assert.equal(refusedWith(run), 422, outcomeText(run));
      assert.match(outcomeText(run), /low or high detail/u);
    }, { errorStatus: 422 });
    scenario(`best effort sends a pinned ${api} image without its ${detail} detail and reports it on ${delivery}`, {
      ...call, ...pinnedTo(signer, 'best_effort'), fixtures: [onWire(0, stream)],
    }, true, [signer], (run) => {
      assert.deepEqual(sentDetail(run), [false]);
      assert.ok(reportOf(run).includes(DETAIL_OMITTED), reportOf(run));
    });
    if (detail === 'high' && delivery === 'create') continue;
    const limited = anthropicHttp(429, 'rate_limit_error', 'Slow down');
    scenario(`a 429 on ${delivery} moves a ${api} image at ${detail} detail to a member that takes none`, {
      ...call, ...unpinned('best_effort'), fixtures: [limited, onWire(0, stream)],
    }, true, [detailHost, signer], (run) => {
      assert.deepEqual(sentDetail(run), [true, false]);
      assert.ok(reportOf(run).includes(DETAIL_OMITTED), reportOf(run));
    });
    if (stream) continue;
    scenario(`strict answers a 429 rather than drop a ${api} image's ${detail} detail`, {
      ...call, ...unpinned('strict'), fixtures: [limited],
    }, false, [detailHost], (run) => assert.equal(refusedWith(run), 429, outcomeText(run)), { errorStatus: 429, providerSubkind: 'RateLimit' });
  }

  const lone = (name: string, fixture: any, status: number, providerSubkind: string): void => scenario(name, {
    ...streamOf(errorAlone.publicModelId), fixtures: [fixture],
  }, false, hosts(messagesHosted).slice(0, 1), (run) => assert.equal(refusedWith(run), status, outcomeText(run)), { errorStatus: status, providerSubkind });
  lone('a lone member\'s overloaded error event is answered as its HTTP 529 would be', anthropicError('overloaded_error', 'Overloaded'), 503, 'ServiceUnavailable');
  lone('a lone member\'s HTTP 529 overloaded error', anthropicHttp(529, 'overloaded_error', 'Overloaded'), 503, 'ServiceUnavailable');
  lone('a lone member\'s rate limit error event is answered as its HTTP 429 would be', anthropicError('rate_limit_error', 'Slow down'), 429, 'RateLimit');
  lone('a lone member\'s HTTP 429 rate limit error', anthropicHttp(429, 'rate_limit_error', 'Slow down'), 429, 'RateLimit');
  lone('a lone member\'s billing error event is answered as its HTTP 402 would be', anthropicError('billing_error', 'Your credit balance is too low'), 502, 'BadRequest');
  lone('a lone member\'s HTTP 402 billing error', anthropicHttp(402, 'billing_error', 'Your credit balance is too low'), 502, 'BadRequest');
  lone('a lone member\'s timeout error event is answered as its HTTP 504 would be', anthropicError('timeout_error', 'Request timed out'), 503, 'ServerError');
  lone('a lone member\'s HTTP 504 timeout error', anthropicHttp(504, 'timeout_error', 'Request timed out'), 503, 'ServerError');
  // A member that serves the model only buffered binds no streaming contract: a stream passes over it to a
  // member that streams, as the walk cases above do, and a stream pinned to it is refused before dispatch.
  const streams = (d: any): boolean => d.operations[0].effectiveBehaviorBindings.some((binding: any) => /\.streaming\.v\d+$/u.test(binding.behaviorContractId));
  // Nothing is dispatched, so a sibling that needs a tenant slot doesn't rule the Group out as it does in `available`.
  const partlyBuffered = messagesGroups.find((g: any) => g.enabled && g.addressable !== false
    && hosts(g).some(streams) && hosts(g).some((d) => !streams(d)));
  assert.ok(partlyBuffered, 'a Messages Group with a member that streams and one that serves the model only buffered');
  retained.add(partlyBuffered.groupId);
  const bufferedOnly = hosts(partlyBuffered).find((d) => !streams(d));
  scenario('a stream pinned to a member that serves the model only buffered is refused before dispatch', {
    ...streamOf(partlyBuffered.publicModelId), providers: [bufferedOnly.providerId], nativeHeaders: { 'x-tokedex-provider': bufferedOnly.providerId }, fixtures: [],
  }, false, []);
  const responsesHosted = select(responses, (g) => singleWireOperation<CompiledGroupOperation>(g).providerDialectId === responses && g.routing.whenUnavailableGroupId === undefined);
  const responsesAlone = alias(responsesHosted, 'responses-stream-error-alone', { maxTotalNativeAttempts: 1 });
  for (const [label, store] of [['', false], [' with store left out', undefined], [' with store true', true]] as const) {
    scenario(`a lone Responses member's error event is the provider's error, not a refusal${label}`, {
      operation: 'responses.stream', input: { model: responsesAlone.publicModelId, input: 'Hello', ...(store === undefined ? {} : { store }) },
      fixtures: [errorStream({ code: 'server_error', message: 'The server had an error', param: null, sequence_number: 0 })],
    }, false, hosts(responsesHosted).slice(0, 1), (run) => assert.equal(refusedWith(run), 503, outcomeText(run)), { errorStatus: 503, providerSubkind: 'ServerError' });
  }
  // OpenAI's SDKs type a stream error's code as string | null: a null code moves on as a string code does.
  // Every shipped Responses Group on two providers needs a tenant slot, so the walk is a fallback to a sibling Group.
  const [responsesHost] = hosts(responsesHosted);
  const responsesFirst = alias(responsesHosted, 'responses-error-first', { routingStrategyRef: SINGLE_STRATEGY, maxTotalNativeAttempts: 1, maxRequestNativeAttempts: 2,
    fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: ['fixture-responses-error-second'] }] });
  alias(responsesHosted, 'responses-error-second', { routingStrategyRef: SINGLE_STRATEGY, maxTotalNativeAttempts: 1 });
  for (const [label, code] of [['a null code', null], ['a string code', 'server_error']] as const) {
    scenario(`a Responses stream that is only an error event with ${label} moves to the fallback Group`, {
      operation: 'responses.stream', input: { model: responsesFirst.publicModelId, input: 'Hello', store: false },
      fixtures: [errorStream({ code, message: 'The server had an error', param: null, sequence_number: 0 }), success(responsesHosted, 0, true)],
    }, true, [responsesHost, responsesHost]);
  }
  scenario('a lone Responses member\'s error event with a null code is the provider\'s error, not a refusal', {
    operation: 'responses.stream', input: { model: responsesAlone.publicModelId, input: 'Hello', store: false },
    fixtures: [errorStream({ code: null, message: 'The server had an error', param: null, sequence_number: 0 })],
  }, false, hosts(responsesHosted).slice(0, 1), (run) => assert.equal(refusedWith(run), 503, outcomeText(run)), { errorStatus: 503, providerSubkind: 'ServerError' });

  // A caller's provider order: curl sends the header, the SDKs the option, naming the same providers.
  const ordering = (order: readonly string[]): any => ({ nativeHeaders: { 'x-tokedex-provider-order': order.join(', ') }, providerOrder: order });
  const followUp = alias(multi, 'follow-up', { maxTotalNativeAttempts: 2 });
  const last = hosts(multi).at(-1);
  scenario("a Responses call in the caller's provider order serves its first named provider", { ...respond(followUp.publicModelId), ...ordering([last.providerId]),
    fixtures: [success(multi, hosts(multi).length - 1)] }, true, [last]);
  // A follow-up bound to the deployment that stored its turn stays there whatever order it names, retries it in
  // place, and never fails over. Retry-After: 0 replaces the strategy's backoff.
  const busy = { ...unavailable, headers: { 'retry-after': '0' } };
  for (const delivery of ['create', 'stream']) {
    scenario(`a bound follow-up ignores the provider order, retries in place and never fails over on ${delivery}`, {
      steps: [respond(followUp.publicModelId, { store: true }),
        { ...respond(followUp.publicModelId, { previous_response_id: '$previous' }), operation: `responses.${delivery}`, ...ordering([last.providerId]) }],
      fixtures: [success(multi), busy, busy, busy],
    }, false, Array(4).fill(hosts(multi)[0]), (run) => assert.match(outcomeText(run), /unavailable|503/iu));
  }
  const chatOrdered = select(chat, (g, ds) => singleWireOperation<any>(g).providerDialectId === chat && g.routingStrategy.routingStrategyId === 'routing.ordered.v1'
    && new Set(ds.map((d) => d.providerId)).size >= 2);
  retained.add(chatOrdered.groupId);
  // The first deployment of the last provider that is not the Group's first.
  const chatLastProvider = hosts(chatOrdered).filter((d) => d.providerId !== hosts(chatOrdered)[0].providerId).at(-1).providerId;
  const chatLast = hosts(chatOrdered).find((d) => d.providerId === chatLastProvider);
  scenario("a Chat call in the caller's provider order serves its first named provider", { ...chatCall(chatOrdered.publicModelId), ...ordering([chatLast.providerId]),
    fixtures: [success(chatOrdered, hosts(chatOrdered).indexOf(chatLast))] }, true, [chatLast]);

  // The pin also binds a follow-up: one whose stored turn the first provider served stays there.
  const away = hosts(multi)[1].providerId;
  scenario('a follow-up pinned away from the provider that answered names that provider', {
    steps: [respond(next.publicModelId, { store: true }), { ...respond(next.publicModelId, { previous_response_id: '$previous' }), nativeHeaders: { 'x-tokedex-provider': away }, providers: [away] }],
    fixtures: [success(multi), success(multi, 1)],
  }, false, [hosts(multi)[0]], (run) => assert.match(outcomeText(run), new RegExp(`provider_not_served[\\s\\S]*${hosts(multi)[0].providerId}`, 'u')), { errorStatus: 422 });

  const pdf = select(chat, (g, ds) => ds.length === 1 && g.capabilities.includes('input.file') && ds[0].trustedImplementationId === 'openai.direct');
  const reads = select(chat, (g, ds) => ds.length === 1 && g.canonicalModelId !== pdf.canonicalModelId && g.capabilities.includes('input.file') && sameProjection(g, pdf));
  const routed = fileRouted(tenant.deploymentGroups.find((g: any) => g.groupId === reads.groupId), registries.behaviorContract.behaviorContracts, 'file-route');
  tenant.deploymentGroups.push(...routed);
  const hidden = { ...reads, ...routed[0] };
  const fileModel = modelGroup('document', [hidden, pdf]);
  scenario('ModelGroup members use only their own file bindings', { ...chatCall(fileModel, { messages: [{ role: 'user',
    content: [{ type: 'file', file: { filename: 'fixture.pdf', file_data: PDF } }] }] }), fixtures: [success(pdf)] }, true, [hosts(pdf)[0]]);

  // A router over members that can and can't carry a custom tool: each request keeps the authored order among
  // the members that can serve it, on the first attempt and on fallback.
  const customContracts = new Set(registries.behaviorContract.behaviorContracts
    .filter((contract: any) => contract.capabilityId === 'tools.custom-roundtrip').map((contract: any) => contract.behaviorContractId));
  const translatesCustom = (g: any, ds: any[]): boolean => ds.length === 1 && singleWireOperation<CompiledGroupOperation>(g).providerDialectId === chat && g.capabilities.includes('tools.custom-roundtrip')
    && g.capabilities.includes('tools.function-roundtrip') && g.canonicalModelId !== pdf.canonicalModelId;
  const carrier = select(chat, translatesCustom);
  const nextCarrier = select(chat, (g, ds) => translatesCustom(g, ds) && g.canonicalModelId !== carrier.canonicalModelId);
  const functionsOnly = select(chat, (g, ds) => translatesCustom(g, ds) && ![carrier, nextCarrier].some((taken) => taken.canonicalModelId === g.canonicalModelId));
  const withoutCustom = alias(functionsOnly, 'functions-only', {});
  const authored = tenant.deploymentGroups.find((g: any) => g.groupId === withoutCustom.groupId);
  authored.behaviorSelections = authored.behaviorSelections.filter((selection: any) => !customContracts.has(selection.behaviorContractId));
  const customRouter = modelGroup('custom-tools', [withoutCustom, carrier, nextCarrier], { fallback: ['provider-unavailable'] });
  const customFallback = modelGroup('custom-tools-fallback', [carrier, withoutCustom, nextCarrier], { fallback: ['provider-unavailable'] });
  const customNowhere = modelGroup('no-custom-tools', [withoutCustom]);
  const customCall = (model: string, fidelity: string, delivery = 'create'): any => ({ ...chatCall(model, { tools: [{ type: 'custom', custom: { name: 'lookup', description: 'Look up a phrase.' } }] }),
    operation: `chat.completions.${delivery}`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
  const calledWith = (g: any, stream: boolean): any => nativeToolFixture({ dialect: singleWireOperation<CompiledGroupOperation>(g).providerDialectId, upstreamModelId: hosts(g)[0].upstreamModelId }, stream,
    JSON.stringify({ input: 'a "quoted" λ' }));
  // Every attempt sent the tool as a function of one string, and the caller got a custom call back.
  const translated = (run: ReferenceRun): void => {
    for (const { body } of run.upstream) {
      const [tool] = (body as any).tools;
      assert.deepEqual([tool.type, tool.function.name, tool.function.parameters.required], ['function', 'lookup', ['input']]);
    }
    assert.match(outcomeText(run), /"custom":\{[^}]*"name":"lookup"/u);
  };
  scenario('a router over mixed custom tool support serves plain text from its first member', { ...chatCall(customRouter), fixtures: [success(withoutCustom)] }, true, hosts(withoutCustom));
  scenario('a router over mixed custom tool support serves function tools from its first member', { ...chatCall(customRouter, { tools }), fixtures: [success(withoutCustom)] }, true, hosts(withoutCustom));
  for (const delivery of ['create', 'stream']) {
    const streamed = delivery === 'stream';
    scenario(`a router over mixed custom tool support sends a custom tool to its first member that carries one on ${delivery}`, {
      ...customCall(customRouter, 'best_effort', delivery), fixtures: [calledWith(carrier, streamed)] }, true, hosts(carrier), translated);
    scenario(`a custom tool's fallback skips the router member that can't carry it on ${delivery}`, {
      ...customCall(customFallback, 'best_effort', delivery), fixtures: [unavailable, calledWith(nextCarrier, streamed)] }, true, [...hosts(carrier), ...hosts(nextCarrier)], translated);
  }
  scenario('a router whose members only translate custom tools refuses one under strict', { ...customCall(customRouter, 'strict'), fixtures: [] }, false, [],
    (run) => assert.match(outcomeText(run), /custom/iu));
  scenario('a router with no member that carries custom tools refuses one under best effort', { ...customCall(customNowhere, 'best_effort'), fixtures: [] }, false, [],
    (run) => assert.match(outcomeText(run), /custom/iu));

  // A custom tool whose format is a grammar. A member that sends custom tools to a Responses API as a function of one
  // string can't carry the grammar, so a router passes over it for the next member, which describes the grammar to the
  // model, on the first attempt and on fallback. A router whose members all refuse it refuses before dispatch.
  const sendsGrammarless = (g: any, ds: any[]): boolean => ds.length === 1 && singleWireOperation<CompiledGroupOperation>(g).providerDialectId === responses
    && g.capabilities.includes('tools.custom-roundtrip') && ds[0].operations.some((operation: any) => operation.operationId === singleWireOperation<CompiledGroupOperation>(g).operationId
      && operation.continuationDomainId !== 'xai.responses.conversation'
      && operation.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'behavior.openai.responses.translated.custom-roundtrip.v1'));
  const grammarless = select(chat, sendsGrammarless);
  const nextGrammarless = select(chat, (g, ds) => sendsGrammarless(g, ds) && g.canonicalModelId !== grammarless.canonicalModelId);
  const grammarMembers = [grammarless, carrier, nextCarrier];
  const grammarFallbackMembers = [carrier, grammarless, nextCarrier];
  const grammarRouter = modelGroup('custom-grammar', grammarMembers, { fallback: ['provider-unavailable'] });
  const grammarFallback = modelGroup('custom-grammar-fallback', grammarFallbackMembers, { fallback: ['provider-unavailable'] });
  const grammarNowhere = modelGroup('no-custom-grammar', [grammarless, nextGrammarless]);
  const GRAMMAR = { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "patch"' } };
  const grammarCall = (model: string, delivery = 'create', format: any = GRAMMAR): any => {
    const call = customCall(model, 'best_effort', delivery);
    return { ...call, input: { ...call.input, tools: [{ type: 'custom', custom: { ...call.input.tools[0].custom, format } }] } };
  };
  // Admission refused the member that can't carry the grammar before ranking, and admitted the others. Each
  // attempt described the grammar to the model, and the caller got a custom call back.
  const described = (members: readonly any[]) => (run: ReferenceRun): void => {
    assert.deepEqual(run.logs.flatMap((entry) => entry.modelGroupAdmissions ?? []),
      members.map((g) => g === grammarless ? { groupId: g.groupId, admitted: false, code: 'fidelity_unsupported' } : {
        groupId: g.groupId, admitted: true,
        members: [{ deploymentId: hosts(g)[0].deploymentId, degradations: ['provider.degradation.openai.custom_tool_as_string_function'] }],
      }));
    translated(run);
    for (const { body } of run.upstream) assert.match(JSON.stringify((body as any).tools[0].function.parameters), /grammar/u);
  };
  for (const delivery of ['create', 'stream']) {
    const streamed = delivery === 'stream';
    scenario(`a grammar custom tool skips the router member that can't carry it on ${delivery}`, {
      ...grammarCall(grammarRouter, delivery), fixtures: [calledWith(carrier, streamed)] }, true, hosts(carrier), described(grammarMembers));
    scenario(`a grammar custom tool's fallback skips the router member that can't carry it on ${delivery}`, {
      ...grammarCall(grammarFallback, delivery), fixtures: [unavailable, calledWith(nextCarrier, streamed)] }, true, [...hosts(carrier), ...hosts(nextCarrier)], described(grammarFallbackMembers));
  }
  scenario('a router keeps its first member for a custom tool without a grammar', {
    ...grammarCall(grammarRouter, 'create', { type: 'text' }), fixtures: [calledWith(grammarless, false)] }, true, hosts(grammarless),
  (run) => assert.match(outcomeText(run), /"custom":\{[^}]*"name":"lookup"/u));
  scenario('a router with no member that carries a custom tool grammar refuses it before dispatch', { ...grammarCall(grammarNowhere), fixtures: [] }, false, [],
    (run) => assert.match(outcomeText(run), /\$\.tools\[0\]\.format/u), { issuePath: '$.tools[0].format' });

  const prices = new Map<string, any>(modelMetadata.endpoints.map((e: any) => [e.endpointId, e.prices]));
  // These decimal rates put the binary64 blend immediately below 0.34.
  const boundary = select(messages, (g, ds) => ds.length === 1 && singleWireOperation<any>(g).providerDialectId === messages
    && prices.get(ds[0].endpointId)?.input === '0.1' && prices.get(ds[0].endpointId)?.output === '0.5');
  const above = select(messages, (g, ds) => ds.length === 1 && singleWireOperation<any>(g).providerDialectId === messages
    && g.canonicalModelId !== boundary.canonicalModelId && Number(prices.get(ds[0].endpointId)?.input) > 1);
  const priceModel = modelGroup('price-blend', [boundary, above], { facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 2, outputWeight: 3 } } },
    pipeline: [{ filter: { price: { '>=': 0.34 } } }] });
  scenario('token-blend filter preserves binary64 boundary', { operation: 'messages.create',
    input: { model: priceModel, max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }] }, fixtures: [success(above)] }, true, [hosts(above)[0]]);

  const variants = new Map<string, any>(modelMetadata.models.map((m: any) => [m.modelId, m.variants]));
  const domains = new Map<string, any>(compiled.parameterDomainDefinitions.map((p: any) => [p.parameterDomainId, p.domain]));
  function accepts(g: any, d: any, effort: string): boolean {
    return d.operations.find((op: any) => op.operationId === singleWireOperation<any>(g).operationId)?.effectiveBehaviorBindings
      .flatMap((binding: any) => binding.parameterBindings).some((p: any) => p.parameterId === 'reasoning.effort' && domains.get(p.parameterDomainId)?.values?.includes(effort));
  }
  const reviewed = reviewedStrategy('model-group.quality.v1');
  const ranked = select(responses, (g, ds) => {
    const measured = variants.get(g.canonicalModelId);
    return measured?.length === 1 && measured[0].intelligenceIndex && measured[0].effort
      && ds.some((d) => accepts(g, d, measured[0].effort)) && ds.some((d) => !accepts(g, d, measured[0].effort));
  });
  const effort = variants.get(ranked.canonicalModelId)[0].effort;
  const allowed = hosts(ranked).find((d) => accepts(ranked, d, effort));
  const rankedModel = modelGroup('effort-selection', [ranked], { strategyRef: reviewed });
  scenario('provider filter admits the measured effort on the selected deployment', {
    ...respond(rankedModel), providers: [allowed.providerId], nativeHeaders: { 'x-tokedex-provider': allowed.providerId },
    fixtures: [success(ranked, hosts(ranked).indexOf(allowed))],
  }, true, [allowed]);
  const denied = hosts(ranked).find((d) => !accepts(ranked, d, effort));
  scenario('provider filter excludes a deployment that cannot send the measured effort', {
    ...respond(rankedModel), providers: [denied.providerId], nativeHeaders: { 'x-tokedex-provider': denied.providerId }, fixtures: [],
  }, false, []);

  // A Group offers every effort some member admits. When the only reachable member binds no effort,
  // an effort is refused before dispatch, in both modes, naming what the reachable members admit.
  const bindsEffort = (g: any, d: any): boolean => d.operations.find((op: any) => op.operationId === singleWireOperation<any>(g).operationId)?.effectiveBehaviorBindings
    .flatMap((binding: any) => binding.parameterBindings).some((p: any) => p.parameterId === 'reasoning.effort');
  const mixed = select(chat, (g, ds) => ds.some((d) => bindsEffort(g, d)) && ds.some((d) => !bindsEffort(g, d)));
  const [unbound] = hosts(mixed).filter((d) => !bindsEffort(mixed, d));
  const exactEffort = ['low', 'medium', 'high', 'max'].find((value) => hosts(mixed).some((d) => accepts(mixed, d, value)))!;
  retained.add(mixed.groupId);
  for (const fidelity of ['strict', 'best_effort']) {
    scenario(`an effort no reachable member admits is refused under ${fidelity}`, {
      ...chatCall(mixed.publicModelId, { reasoning_effort: exactEffort }), fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity }, fixtures: [],
    }, false, [], (run) => assert.match(outcomeText(run), /reasoning-effort-value-unadmitted|reasoning effort/iu),
    { credentials: { [unbound.credentialResolverRef.reference]: FIXTURE_PROVIDER_KEY } });
  }

  // The reachable member binds a narrower set of efforts: the refusal names that set.
  const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const narrowerOnly = (g: any, ds: any[]): [any, string] | undefined => {
    for (const narrow of ds.filter((d) => bindsEffort(g, d))) {
      const effort = EFFORTS.find((value) => !accepts(g, narrow, value) && ds.some((d) => d !== narrow && accepts(g, d, value)));
      if (effort !== undefined) return [narrow, effort];
    }
    return undefined;
  };
  const narrowed = select(chat, (g, ds) => narrowerOnly(g, ds) !== undefined);
  const [narrow, wider] = narrowerOnly(narrowed, hosts(narrowed))!;
  retained.add(narrowed.groupId);
  scenario('an effort only an unreachable member admits is refused, naming the reachable member\'s efforts', {
    ...chatCall(narrowed.publicModelId, { reasoning_effort: wider }), fixtures: [],
  }, false, [], (run) => assert.match(outcomeText(run), /reasoning effort/iu),
  { credentials: { [narrow.credentialResolverRef.reference]: FIXTURE_PROVIDER_KEY } });

  const bestEffort = select(responses, (g) => singleWireOperation<any>(g).providerDialectId === google && singleWireOperation<any>(g).fidelityAdmission?.defaultMode === 'best_effort'
    && singleWireOperation<any>(g).fidelityAdmission.degradationDecisions.some((d: any) => d.degradationId === 'drop-reasoning-summary'));
  const strictModel = modelGroup('strict', [bestEffort]);
  const summary = respond(strictModel, { reasoning: { summary: 'auto' } });
  // A request naming no policy admits each candidate under its own Group's default, here best effort.
  scenario('a headerless ModelGroup request admits the summary under its candidate\'s best-effort default', { ...summary, fixtures: [success(bestEffort)] }, true, [hosts(bestEffort)[0]]);
  scenario('explicit strict refuses the same summary', { ...summary, fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' }, fixtures: [] }, false, [], (run) => assert.match(outcomeText(run), /summary/iu));
  scenario('explicit best-effort admits the same summary', { ...summary, fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' }, fixtures: [success(bestEffort)] }, true, [hosts(bestEffort)[0]]);

  const noKey = modelGroup('missing-credential', [bestEffort], { strategyRef: reviewedStrategy('model-group.ordered.v1') });
  scenario('a reviewed ModelGroup without credentials rejects before dispatch', { ...respond(noKey), fixtures: [] }, false, [],
    (run) => assert.equal(refusedWith(run), 404, outcomeText(run)), { credentials: {}, errorStatus: 404 });
  const limitedGroup = select(responses, (g, ds) => ds.length === 1 && ds[0].limits.maxOutputTokens > 0
    && singleWireOperation<any>(g).providerDialectId === messages && g.capabilities.includes('input.file'));
  const noFiles = select(responses, (g) => singleWireOperation<any>(g).providerDialectId === chat && !g.capabilities.includes('input.file')
    && g.canonicalModelId !== limitedGroup.canonicalModelId);
  const ordered = modelGroup('ordered-refusal', [limitedGroup, noFiles]);
  scenario('strict refusal reports the first authored candidate issue', { ...respond(ordered, {
    max_output_tokens: hosts(limitedGroup)[0].limits.maxOutputTokens + 1,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'fixture.pdf', file_data: PDF }] }],
  }), fixtures: [] }, false, [], undefined, { issuePath: '$.maxOutputTokens' });
  scenario('an oversized stored turn refuses before dispatch', { ...respond(next.publicModelId, { store: true, input: { $repeat: 'a', count: 1_500_001 } }),
    fixtures: [] }, false, [], (run) => assert.match(outcomeText(run), /too large|413/iu));

  const conventions = new Map<string, any>(OPENAI_COMPATIBLE_HOSTS.map((host: any) => [host.providerId, host]));
  // Only the member translating named choice needs a credential. Its siblings may need tenant slots.
  const namedMember = (g: any) => hosts(g).findIndex((d) => d.enabled && !Object.keys(d.slots ?? {}).length
    && conventions.get(d.providerId)?.namedToolChoiceAsRequired && honouring(g, d, 'tools.named-function-choice') === 'exact');
  const named = compiled.deploymentGroups.find((g: any) => g.enabled && g.addressable !== false && g.clientDialectId === chat
    && g.capabilities.includes('tools.named-function-choice') && namedMember(g) >= 0);
  assert.ok(named, 'missing Chat member translating named tool choice to required');
  const namedIndex = namedMember(named);
  const namedHost = hosts(named)[namedIndex];
  retained.add(named.groupId);
  scenario('named tool is the only required upstream declaration', { ...chatCall(named.publicModelId, { tools, tool_choice: { type: 'function', function: { name: 'beta' } } }),
    fixtures: [success(named, namedIndex)] }, true, [namedHost], ({ upstream }) => {
    const body = upstream[0]!.body as any;
    assert.equal(body.tool_choice, 'required');
    assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['beta']);
  }, { credentials: { [namedHost.credentialResolverRef.reference]: FIXTURE_PROVIDER_KEY } });
  const cache = select(responses, (g, ds) => singleWireOperation<any>(g).providerDialectId === chat && ds.length === 1 && conventions.get(ds[0].providerId)?.promptCacheKeyHeader === 'x-session-affinity');
  retained.add(cache.groupId);
  scenario('Responses cache key is dispatched in the reviewed Chat header', { ...respond(cache.publicModelId, { prompt_cache_key: 'fixture-client-key' }), fixtures: [success(cache)] },
    true, hosts(cache), ({ upstream }) => {
      assert.ok(new Headers(upstream[0]!.headers).has(conventions.get(hosts(cache)[0].providerId).promptCacheKeyHeader));
      assert.equal(Object.hasOwn(upstream[0]!.body as object, 'prompt_cache_key'), false);
    });
  // Two Responses hosts that refuse each other's encrypted reasoning hold separate
  // continuation domains in one Group. A member's refusal of a replayed item is
  // retried on the other domain's member, the host that may have issued it; any
  // other 400 is not. Every Responses host scopes the caller's cache key.
  // Both members must take Responses reasoning: the replay carries an encrypted reasoning item.
  const spanning = pickSpanningResponsesGroup(compiled, responses);
  assert.ok(spanning, 'missing installed Responses Group spanning two continuation domains');
  retained.add(spanning.groupId);
  const replay = respond(spanning.publicModelId, { prompt_cache_key: 'fixture-client-key', include: ['reasoning.encrypted_content'], input: [
    { type: 'message', role: 'user', content: 'Hello' },
    { type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: 'Zml4dHVyZS1lbmNyeXB0ZWQtcmVhc29uaW5n' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi.' }] },
    { type: 'message', role: 'user', content: 'Again.' },
  ] });
  const refusal = (code: string) => ({ status: 400, json: { error: { type: 'invalid_request_error', code, param: null, message: 'The encrypted content for item rs_fixture could not be verified.' } } });
  scenario('a refused encrypted reasoning item is retried on the other continuation domain', { ...replay,
    // A templated origin is dispatched with the fixture tenant its slot resolves to.
    fixtures: [refusal('invalid_encrypted_content'), success(spanning, 1)] }, true, hosts(spanning).map((d) => ({ providerApiOrigin: d.providerApiOrigin.replace(/\{\w+\}/gu, 'fixture-tenant') })), ({ upstream }) => {
    for (const { body } of upstream) {
      assert.equal((body as any).input[1].encrypted_content, 'Zml4dHVyZS1lbmNyeXB0ZWQtcmVhc29uaW5n');
      assert.match((body as any).prompt_cache_key, /^[0-9a-f]{64}$/u);
    }
    assert.notEqual((upstream[0]!.body as any).prompt_cache_key, (upstream[1]!.body as any).prompt_cache_key);
  });
  scenario('another 400 on a Group spanning continuation domains is not retried', { ...replay,
    fixtures: [refusal('invalid_value')] }, false, [hosts(spanning)[0]], (run) => assert.equal(refusedWith(run), 400, outcomeText(run)), { errorStatus: 400 });
  const count = select(messages, (g, ds) => ds.length === 1 && singleWireOperation<any>(g).providerDialectId === google);
  retained.add(count.groupId);

  const authority: any = await seededData('routing', () =>
    retainAuthorityClosure(compileProviderConfiguration({ catalogue: source.catalogue, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
        ...tenant, modelGroups, modelGroupStrategies: strategies,
      }) as never, adapterRegistry: registries.adapter, behaviorContractRegistry: registries.behaviorContract,
      projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy,
      modelGroupStrategyRegistry: registries.modelGroupStrategy, modelMetadata }), [...retained]));
  const wire = structuredClone(unseal(authority));
  const target = wire.deployments.find((d: any) => d.deploymentId === count.deploymentIds[0]);
  target.wireModelId = 'tenant/fixture';
  delete target.nativeBatch;
  return {
    routing: { authority, cases },
    countTokens: {
      authority: sealArtifact('compiled-provider-configuration.v1', wire),
      cases: [{
        name: 'count tokens escapes the wire model as one URL segment and sends its full name in the body', operation: 'messages.count_tokens',
        input: { model: count.publicModelId, messages: [{ role: 'user', content: 'Count this.' }] }, fixtures: [{ json: { totalTokens: 17 } }], accepted: true,
        checkGateway: attempts(hosts(count), ({ results, upstream }) => {
          assert.equal((results[0] as any).input_tokens, 17);
          assert.match(upstream[0]!.url, /\/models\/tenant%2Ffixture:countTokens$/u);
          assert.equal((upstream[0]!.body as any).generateContentRequest.model, 'models/tenant/fixture');
        }),
      }],
    },
  };
}

const POLICY_DIALECT = 'anthropic.messages';
const RECEIPTS = { batch: { receiptSecret: 'obvious-fixture-receipt' } };

/** Every public address an authority lists: discovery answers them verbatim. */
function publicIds(authority: any): string[] {
  return [...new Set([...authority.deploymentGroups, ...(authority.modelGroups ?? [])].map((row: any) => row.publicModelId).filter(Boolean))].sort();
}

interface PolicyCases {
  readonly policy: ReturnType<DifferentialFamily['build']>;
  readonly transport: ReturnType<DifferentialFamily['build']>;
  readonly order: ReturnType<DifferentialFamily['build']>;
}

// Invent operator policy and public addresses; keep the installed deployment
// bindings and the independently published measurements the SDKs read.
async function policyCases(): Promise<PolicyCases> {
  const source = installedCatalogue();
  const { compiled, registries, modelMetadata } = source;
  const deployments = new Map<string, any>(compiled.deployments.map((row: any) => [row.deploymentId, row]));
  const metrics = new Map<string, any>(modelMetadata.models.map((row: any) => [row.modelId, row.variants]));
  const prices = new Map<string, any>(modelMetadata.endpoints.map((row: any) => [row.endpointId, row.prices]));
  const groups = onOneWire(compiled).deploymentGroups.filter((group: any) => group.enabled && group.addressable !== false && group.clientDialectId === POLICY_DIALECT);
  const hosts = (group: any): any[] => group.deploymentIds.map((id: string) => deployments.get(id)).filter((row: any) => row.enabled);
  const member = (group: any, extra: any = {}): any => ({ modelId: group.canonicalModelId,
    deploymentGroups: [{ clientDialectId: group.clientDialectId, groupId: group.groupId }], ...extra });
  const strategies: Record<string, any> = {};
  const modelGroups: any[] = [];
  const cases: any[] = [];
  const batchCases: any[] = [];
  const tenant = structuredClone(unseal(source.tenantConfiguration));
  function add(name: string, members: any[], { facts = {}, pipeline = [], providers, fallback = [] }: any = {}): string {
    const strategy = `fixture-policy-${name}`;
    const model = `fixture/${name}`;
    strategies[strategy] = { language: 'strategy-tree.v1', strategy: { pipeline }, facts, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: fallback };
    modelGroups.push({ modelGroupId: `fixture-${name}`, publicModelId: model, enabled: true, discovery: { listed: true },
      strategyRef: { operator: strategy }, ...(providers === undefined ? {} : { providers }), maxRequestNativeAttempts: fallback.length ? 2 : 1,
      fallbackEligibleFailureClasses: fallback, models: members });
    return model;
  }
  const success = (host: any, group: any): any => nativeFixture({ dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: host.upstreamModelId }, false);
  /** A generation (or Batch) case: the reference attempts these hosts, in order, with their upstream models. */
  const policyCase = ({ model, expected, fixtures, refusal, scenario, operation = 'messages.create', body, batch }: any): any => {
    const request = body ?? { messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 64 };
    const input = batch ? { model, clientDialectId: POLICY_DIALECT, operation: 'messages', items: [{ customId: 'item', body: request }] } : { model, ...request };
    return {
      name: [model, scenario, batch ? 'batches.create' : operation].filter(Boolean).join(' '),
      operation: batch ? 'batches.create' : operation, input, fixtures, accepted: refusal === undefined, calls: expected.length,
      ...(batch ? RECEIPTS : {}),
      checkGateway: (run: ReferenceRun) => {
        const made = run.upstream.map(({ url, body: sent }: any) => [origin(url), batch ? sent.requests[0].params.model : sent.model]);
        assert.deepEqual(made, expected.map((host: any) => [origin(host.providerApiOrigin), host.upstreamModelId]), 'reference provider attempt sequence');
        if (refusal !== undefined) assert.match(outcomeText(run), refusal);
      },
    };
  };
  const multi = groups.find((group: any) => {
    const candidates = hosts(group);
    const rates = candidates.map((host) => prices.get(host.endpointId));
    return singleWireOperation<any>(group).providerDialectId === 'openai.chat-completions'
      && group.routing.maxTotalNativeAttempts >= 2 && group.routing.withinGroupRetryableFailureClasses.includes('rate-limited')
      && candidates.length >= 4 && candidates.every((host) => !Object.keys(host.slots ?? {}).length)
      && new Set(candidates.map((host) => host.providerId)).size === candidates.length
      && rates.every((rate) => rate?.input != null && rate?.output != null)
      && new Set(rates.map((rate) => JSON.stringify([rate.input, rate.output]))).size > 1;
  });
  assert.ok(multi, 'same model on four differently priced Chat hosts');
  const [a, b, c, permitted] = hosts(multi);
  const selected = add('intersection', [member(multi, { providers: [a.providerId, b.providerId, permitted.providerId] })], {
    providers: [b.providerId, c.providerId, permitted.providerId],
    pipeline: [{ filter: { and: [{ provider: { in: [a.providerId, c.providerId, permitted.providerId] } }, { price: { '>=': 0 } }] } }],
    facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 1, outputWeight: 1 } } },
  });
  cases.push({ model: selected, expected: [permitted], fixtures: [success(permitted, multi)] });
  const retry = add('permitted-retry', [member(multi, { providers: [b.providerId, permitted.providerId] })], {
    providers: [b.providerId, c.providerId, permitted.providerId], fallback: ['rate-limited'],
  });
  cases.push({ model: retry, expected: [b, permitted], fixtures: [{ status: 429, json: { error: { message: 'fixture rate limit' } } }, success(permitted, multi)] });

  const direct = groups.filter((group: any) => hosts(group).length === 1 && hosts(group)[0].trustedImplementationId === 'anthropic.direct'
    && singleWireOperation<any>(group).providerDialectId === POLICY_DIALECT && hosts(group)[0].nativeBatch?.status === 'supported');
  const blend = (group: any): number => {
    const { input, output } = prices.get(hosts(group)[0].endpointId);
    return (Number(input) * 2 + Number(output) * 3) / 5;
  };
  const boundary = direct.find((group: any) => blend(group) < Number(blend(group).toPrecision(15)));
  assert.ok(boundary, 'a token blend that falls just below its decimal threshold');
  const threshold = Number(blend(boundary).toPrecision(15));
  const above = direct.find((group: any) => blend(group) > threshold);
  assert.ok(above);
  const priceModel = add('price-boundary', [member(boundary), member(above)], {
    facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 2, outputWeight: 3 } } },
    pipeline: [{ filter: { price: { '>=': threshold } } }],
  });
  cases.push({ model: priceModel, expected: hosts(above), fixtures: [success(hosts(above)[0], above)] });

  const chatGroups = compiled.deploymentGroups.filter((group: any) => group.enabled && group.addressable !== false && group.clientDialectId === 'openai.chat-completions'
    && hosts(group).length === 1 && group.capabilities.includes('input.file'));
  const capable = chatGroups.find((group: any) => hosts(group)[0].trustedImplementationId === 'openai.direct');
  // A ModelGroup's candidates on one client dialect must share a projection contract.
  const projectionOf = (group: any): string => JSON.stringify(tenant.deploymentGroups.find((entry: any) => entry.groupId === group.groupId).projectionContractRef);
  const reads = chatGroups.find((group: any) => group.canonicalModelId !== capable?.canonicalModelId && projectionOf(group) === projectionOf(capable));
  assert.ok(reads && capable, 'two Chat Groups that read files');
  const routed = fileRouted(tenant.deploymentGroups.find((group: any) => group.groupId === reads.groupId), registries.behaviorContract.behaviorContracts, 'file-helper');
  tenant.deploymentGroups.push(...routed);
  const helper = { ...reads, ...routed[0] };
  const pdfModel = add('authored-file', [member(helper), member(capable)]);
  for (const file of [{ filename: 'fixture.pdf', file_data: PDF }, { file_id: 'file-fixture' }]) {
    cases.push({ model: pdfModel, scenario: 'file_id' in file ? 'provider file ID' : 'inline PDF', operation: 'chat.completions.create',
      body: { messages: [{ role: 'user', content: [{ type: 'file', file }] }] }, expected: hosts(capable), fixtures: [success(hosts(capable)[0], capable)] });
  }
  const measured = direct.flatMap((group: any) => {
    const variant = metrics.get(group.canonicalModelId)?.find((row: any) => row.costPerTask && row.timePerTask);
    return variant ? [{ group, variant, host: hosts(group)[0] }] : [];
  });
  const primary = measured[0];
  const next = measured.find(({ group, variant }: any) => group.canonicalModelId !== primary.group.canonicalModelId
    && variant.costPerTask.usd !== primary.variant.costPerTask.usd && variant.timePerTask.seconds !== primary.variant.timePerTask.seconds);
  assert.ok(next, 'two native Messages models with distinct published task metrics');
  const pair = [primary, next];
  const facts: [string, (variant: any) => number][] = [
    ['cost-per-task', (variant) => Number(variant.costPerTask.usd)],
    ['time-per-task', (variant) => variant.timePerTask.seconds],
  ];
  for (const [fact, value] of facts) {
    const [lower, higher] = [...pair].sort((left, right) => value(left.variant) - value(right.variant));
    // Listed without a ranking variant, so it never ranks or dispatches, however many hosts serve it.
    const missing = groups.find((group: any) => singleWireOperation<CompiledGroupOperation>(group).providerDialectId === POLICY_DIALECT
      && !pair.some((row: any) => row.group.canonicalModelId === group.canonicalModelId));
    assert.ok(missing, 'a third native Messages model');
    const model = add(fact, [member(missing), ...[lower, higher].map(({ group, variant }: any) => member(group, { rankingVariantId: variant.variantId }))], {
      facts: { [fact]: { metric: modelMetadata.qualityMetric } },
      pipeline: [{ filter: { [fact]: { '>=': value(lower.variant) } } }, { sort: [{ [fact]: 'desc' }] }],
      fallback: ['rate-limited'],
    });
    const strict = add(`${fact}-strict`, [lower, higher].map(({ group, variant }: any) => member(group, { rankingVariantId: variant.variantId })), {
      facts: { [fact]: { metric: modelMetadata.qualityMetric } }, pipeline: [{ filter: { [fact]: { '>': value(lower.variant) } } }],
    });
    cases.push({ model: strict, expected: [higher.host], fixtures: [success(higher.host, higher.group)] });
    cases.push({ model, expected: [higher.host, lower.host], fixtures: [
      { status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'fixture rate limit' } } }, success(lower.host, lower.group),
    ] });
  }
  const overflow = add('overflow', pair.map(({ group }: any) => member(group)), { fallback: ['context-length-exceeded'] });
  const invalid = (message: string): any => ({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message } } });
  cases.push({ model: overflow, expected: pair.map(({ host }: any) => host), fixtures: [invalid('prompt is too long: 8000 tokens > 4096 maximum'), success(next.host, next.group)] });
  cases.push({ model: overflow, scenario: 'not a context overflow', expected: [primary.host], fixtures: [invalid('max_tokens must be a positive integer')],
    refusal: /max_tokens must be a positive integer/u });
  const confinedFallback = add('confined-fallback', [member(primary.group), member(multi, { providers: [permitted.providerId] })], {
    providers: [primary.host.providerId, a.providerId, permitted.providerId], fallback: ['context-length-exceeded'],
  });
  cases.push({ model: confinedFallback, expected: [primary.host, permitted], fixtures: [invalid('prompt is too long: 8000 tokens > 4096 maximum'), success(permitted, multi)] });
  const empty = add('empty', [member(primary.group, { providers: [] })], { providers: [primary.host.providerId] });
  cases.push({ model: empty, expected: [], fixtures: [], refusal: /provider limit|provider.confined/iu });

  // A router the request's pin narrows: its first candidate is on no provider the pin names.
  assert.ok(![a, b, c, permitted].some((host: any) => host.providerId === primary.host.providerId), 'a router candidate on a provider the multi-provider Group lacks');
  const narrowed = add('pin-narrowed', [member(primary.group), member(multi)]);
  // The multi-provider Group at an invented address, so pinned cases name no catalogue model.
  const pinnable = 'fixture/pinnable';
  // A router whose first candidate is the multi-provider Group: a caller's order sorts that Group's providers, never the candidates.
  const orderRouter = add('order-router', [member(multi), member(primary.group)]);

  const batch = add('batch', [member(primary.group, { providers: [] }), member(next.group)]);
  batchCases.push({ model: batch, expected: [next.host], fixtures: [{ json: { id: 'fixture-policy-job', processing_status: 'in_progress' } }], batch: true });
  batchCases.push({ model: empty, expected: [], fixtures: [], refusal: /batch_provider_error/u, batch: true });

  // The first fallback has its own rule. A different downstream failure must
  // stop the walk, while the same class may return to the root's next sibling.
  const primaryGroup = tenant.deploymentGroups.find((group: any) => group.groupId === multi.groupId);
  const { whenUnavailableGroupId: _availability, capabilityRoutes: _inputs, ...routing } = primaryGroup.routing;
  const sourceGroup = { ...primaryGroup, routing };
  const fallbackIds = ['root', 'first', 'sibling', 'nested'].map((part) => `fixture-walk-${part}`);
  const fallbackModel = 'fixture/fallback-root';
  const helperGroups = fallbackIds.map((id, index) => ({ ...sourceGroup, groupId: id,
    publicModelId: index ? `fixture/${id}` : fallbackModel, deploymentIds: [...sourceGroup.deploymentIds.slice(index), ...sourceGroup.deploymentIds.slice(0, index)],
    // One attempt per Group, so each failure moves the walk on. A strategy without follow-up retries: those are not
    // combined with cross-group fallback.
    routing: { ...sourceGroup.routing, routingStrategyRef: SINGLE_STRATEGY, maxTotalNativeAttempts: 1,
      ...(index < 2 ? { maxRequestNativeAttempts: index === 0 ? 4 : 2, fallbackRules: [{ failureClassId: 'provider-unavailable',
        fallbackGroupIds: index === 0 ? fallbackIds.slice(1, 3) : fallbackIds.slice(3) }] } : { fallbackRules: [] }) },
  }));
  helperGroups.push({ ...sourceGroup, groupId: 'fixture-pinnable', publicModelId: pinnable });
  // An In order Group walks its members in the order they are compiled: here the reverse of the source Group's.
  const ordered = 'fixture/ordered';
  const orderedIds = [...sourceGroup.deploymentIds].reverse();
  const orderedHosts = orderedIds.map((id: string) => deployments.get(id)).filter((row: any) => row?.enabled);
  helperGroups.push({ ...sourceGroup, groupId: 'fixture-ordered', publicModelId: ordered, deploymentIds: orderedIds,
    routing: { ...sourceGroup.routing, maxTotalNativeAttempts: 2 } });
  const down = { status: 503, json: { error: { message: 'fixture unavailable' } } };
  for (const operation of ['messages.create', 'messages.stream']) {
    cases.push({ model: fallbackModel, scenario: 'a different downstream failure stops the walk', operation, expected: [a, b],
      fixtures: [down, { status: 429, json: { error: { message: 'fixture rate limit' } } }], refusal: /rate.limit/iu });
  }
  cases.push({ model: fallbackModel, scenario: 'the same failure returns to the next sibling', expected: [a, b, permitted, c], fixtures: [down, down, down, success(c, multi)] });
  const authority: any = await seededData('routing-policy', () =>
    retainAuthorityClosure(compileProviderConfiguration({ catalogue: source.catalogue, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
        ...tenant, deploymentGroups: [...tenant.deploymentGroups, ...helperGroups], modelGroups, modelGroupStrategies: strategies,
      }) as never, adapterRegistry: registries.adapter, behaviorContractRegistry: registries.behaviorContract,
      projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy,
      modelGroupStrategyRegistry: registries.modelGroupStrategy, modelMetadata }), [multi.groupId, fallbackIds[0]!, 'fixture-pinnable', 'fixture-ordered']));

  // A request's own provider pin, as curl sends it in x-tokedex-provider and
  // the SDKs as their providers option: both name the same providers.
  const pinCase = ({ scenario, model = pinnable, pin, header = pin?.join(', '), expected, fixtures = [], refusal, status, credentials }: any): any => ({
    name: `${model} pinned ${scenario} messages.create`,
    operation: 'messages.create', input: { model, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 64 },
    nativeHeaders: { 'x-tokedex-provider': header }, ...(pin === undefined ? {} : { providers: pin }),
    fixtures, accepted: refusal === undefined, calls: expected.length,
    ...(status === undefined ? {} : { errorStatus: status }), ...(credentials === undefined ? {} : { credentials }),
    checkGateway: (run: ReferenceRun) => {
      const made = run.upstream.map(({ url, body: sent }: any) => [origin(url), sent.model]);
      assert.deepEqual(made, expected.map((host: any) => [origin(host.providerApiOrigin), host.upstreamModelId]), 'reference provider attempt sequence');
      if (refusal !== undefined) assert.match(outcomeText(run), refusal);
    },
  });
  const rateLimited = { status: 429, json: { error: { message: 'fixture rate limit' } } };
  const keyed = fixtureCredentials(authority, FIXTURE_PROVIDER_KEY);
  const withoutB = Object.fromEntries(Object.entries(keyed).filter(([reference]) => reference !== b.credentialResolverRef.reference));
  const pinCases = [
    pinCase({ scenario: 'to one provider serves there', pin: [b.providerId], expected: [b], fixtures: [success(b, multi)] }),
    // The order inside the pin is no preference: the Group's own routing orders the providers it allows.
    pinCase({ scenario: 'to two providers moves only between them', pin: [c.providerId, b.providerId], expected: [b, c], fixtures: [rateLimited, success(c, multi)] }),
    pinCase({ scenario: 'to one provider never fails over outside it', pin: [b.providerId], expected: [b], fixtures: [rateLimited], refusal: /rate.limit|429/iu }),
    pinCase({ scenario: 'to an id that is no provider is refused', pin: ['nowhere'], expected: [], refusal: /nowhere/u, status: 400 }),
    pinCase({ scenario: 'that is not provider ids is refused', header: 'Fireworks AI', expected: [], refusal: /provider ids/u, status: 400 }),
    pinCase({ scenario: 'to a provider that does not serve the model names those that do', pin: [primary.host.providerId], expected: [],
      refusal: new RegExp(`does not serve[\\s\\S]*${[a, b, c, permitted].map((host) => host.providerId).sort().join(', ')}`, 'u'), status: 422 }),
    pinCase({ scenario: 'to a provider without a key names those with one', pin: [b.providerId], expected: [], credentials: withoutB,
      refusal: new RegExp(`not configured[\\s\\S]*${[a, c, permitted].map((host) => host.providerId).sort().join(', ')}`, 'u'), status: 422 }),
    pinCase({ scenario: 'narrows a router to the candidates it serves', model: narrowed, pin: [b.providerId], expected: [b], fixtures: [success(b, multi)] }),
    // A model's details list the providers this caller can be routed to, leaving out one without a key.
    {
      name: `${pinnable} details list the providers with a key`, operation: 'models.retrieve', input: { model: pinnable }, fixtures: [], accepted: true, calls: 0,
      // Provider ids are catalogue facts the case names, not host-minted identities.
      credentials: withoutB, supplied: [pinnable, ...[a, b, c, permitted].map((host: any) => host.providerId)],
      checkGateway: ({ results }: ReferenceRun) => {
        const detail = results[0] as any;
        // Results are normalized, so provider ids read as placeholders: three of the four, B without its key left out.
        assert.equal(detail.provider_ids.length, 3, JSON.stringify(detail.provider_ids));
        assert.deepEqual(detail.providers.map((provider: any) => provider.id), detail.provider_ids);
        assert.equal(detail.routing.set_by, 'catalogue');
      },
    },
    // In order serves the first authored provider and moves to the next on a retryable failure.
    pinCase({ scenario: 'by no pin serves in the authored order', model: ordered, expected: [orderedHosts[0]], fixtures: [success(orderedHosts[0], multi)] }),
    pinCase({ scenario: 'by no pin moves to the next authored provider', model: ordered, expected: orderedHosts.slice(0, 2),
      fixtures: [rateLimited, success(orderedHosts[1], multi)] }),
    {
      // The catalogue authored this order; only an operator's source edit would make it the operator's.
      name: `${ordered} details report the catalogue's provider order`, operation: 'models.retrieve', input: { model: ordered }, fixtures: [], accepted: true, calls: 0,
      supplied: [ordered, ...[a, b, c, permitted].map((host: any) => host.providerId)],
      checkGateway: ({ results }: ReferenceRun) => {
        const detail = results[0] as any;
        assert.equal(detail.routing.strategy, 'routing.ordered.v1');
        assert.equal(detail.routing.set_by, 'catalogue');
        assert.equal(detail.routing.order.length, orderedHosts.length, JSON.stringify(detail.routing));
      },
    },
    {
      name: 'details of a model this router does not serve are refused', operation: 'models.retrieve', input: { model: 'fixture/nowhere' },
      fixtures: [], accepted: false, calls: 0, errorStatus: 404,
      checkGateway: (run: ReferenceRun) => assert.equal(refusedWith(run), 404, outcomeText(run)),
    },
  ];

  // A request's own provider order, as curl sends it in x-tokedex-provider-order
  // and the SDKs as their providerOrder option, or as a Router derives it from
  // its per-model config. `fixture/ordered` lists the providers in reverse,
  // standing for an operator's order, which the caller's order beats.
  const orderCase = ({ scenario, model = ordered, order, header = order?.join(', '), routerOrder, pin, operation = 'messages.create',
    messages: turns = [{ role: 'user', content: 'Ready?' }], expected, fixtures = [], refusal, status }: any): any => {
    const derived = header === undefined ? routerOrder?.[model] : undefined;
    const nativeHeaders = { ...(header === undefined ? {} : { 'x-tokedex-provider-order': header }), ...(pin === undefined ? {} : { 'x-tokedex-provider': pin.join(', ') }) };
    return {
      name: `${model} ${scenario} ${operation}`,
      operation, input: { model, messages: turns, max_tokens: 64 },
      ...(Object.keys(nativeHeaders).length === 0 ? {} : { nativeHeaders }),
      ...(order === undefined ? {} : { providerOrder: order }), ...(pin === undefined ? {} : { providers: pin }),
      ...(routerOrder === undefined ? {} : { router: { providerOrder: routerOrder } }),
      ...(derived === undefined ? {} : { curlHeaders: { 'x-tokedex-provider-order': derived.join(', ') } }),
      fixtures, accepted: refusal === undefined, calls: expected.length, ...(status === undefined ? {} : { errorStatus: status }),
      checkGateway: (run: ReferenceRun) => {
        const made = run.upstream.map(({ url, body: sent }: any) => [origin(url), sent.model]);
        assert.deepEqual(made, expected.map((host: any) => [origin(host.providerApiOrigin), host.upstreamModelId]), 'reference provider attempt sequence');
        if (refusal !== undefined) assert.match(outcomeText(run), refusal);
      },
    };
  };
  const [first, second] = orderedHosts;
  assert.ok(![b, c].includes(first), 'the reversed Group starts on a provider the caller orders behind');
  const answer = (host: any, stream = false): any => nativeFixture({ dialect: singleWireOperation<any>(multi).providerDialectId, upstreamModelId: host.upstreamModelId }, stream);
  const followUp = [{ role: 'user', content: 'Ready?' }, { role: 'assistant', content: 'Ready.' }, { role: 'user', content: 'Go on.' }];
  // Retry-After: 0 replaces the backoff, so these retries do not wait; one case waits out the strategy's backoff.
  const busy = (status: number, retryAfter: string | undefined = '0'): any => ({ status, ...(retryAfter === undefined ? {} : { headers: { 'retry-after': retryAfter } }),
    json: { error: { message: status === 429 ? 'fixture rate limit' : 'fixture unavailable' } } });
  const third = orderedHosts[2];
  const retirement = Date.UTC(2027, 0, 16);
  const day = 86_400_000;
  const retiring = withDeployments(authority, orderedHosts.map((host: any, index: number) => ({
    ...host, deprecatedAt: index === 0 ? '2027-01-16' : '2027-02-16',
  })));
  const dated = (scenario: string, nowMs: number, expected: any[], options: { operation?: string; pin?: string[]; order?: string[] } = {}) => ({
    ...orderCase({ scenario, expected, fixtures: [...expected.slice(1).map(() => busy(429)), answer(expected.at(-1), options.operation === 'messages.stream')], ...options }),
    router: { nowMs },
  });
  const retirementCutoff = retirement - 14 * day;
  const retirementCases = [
    dated('keeps price order 15 days before retirement', retirement - 15 * day, [first, second]),
    dated('keeps price order until the last millisecond before the cutoff', retirementCutoff - 1, [first]),
    dated('tries two other hosts exactly 14 days before retirement', retirementCutoff, [second, third]),
    dated('streams on another host 13 days before retirement', retirement - 13 * day, [second], { operation: 'messages.stream' }),
    dated('still prefers other hosts after retirement', retirement + day, [second]),
    dated('keeps the explicit caller order', retirementCutoff, [first, third], { order: [first.providerId, third.providerId] }),
    dated('demotes only the unnamed hosts after a partial order', retirementCutoff, [third, second], { order: [third.providerId] }),
    dated('demotes among the providers allowed by a filter', retirementCutoff, [third, first], { pin: [first.providerId, third.providerId] }),
    dated('keeps the order when every host is retiring', Date.UTC(2027, 1, 2), [first, second]),
  ];
  const orderCases = [
    // A first turn makes one attempt per provider, in the caller's order.
    orderCase({ scenario: "in the caller's order serves its first named provider", order: [c.providerId, a.providerId], expected: [c], fixtures: [answer(c)] }),
    orderCase({ scenario: "naming some providers puts the rest in the Group's order", order: [b.providerId], expected: [b, first],
      fixtures: [busy(429), answer(first)] }),
    orderCase({ scenario: "fails over in the caller's order", order: [c.providerId, a.providerId], expected: [c, a], fixtures: [busy(429), answer(a)] }),
    orderCase({ scenario: 'naming a provider that does not serve the model is ignored', order: [primary.host.providerId, c.providerId], expected: [c],
      fixtures: [answer(c)] }),
    orderCase({ scenario: 'naming an id that is no provider is refused', order: ['nowhere'], expected: [], refusal: /nowhere/u, status: 400 }),
    orderCase({ scenario: 'that is not provider ids is refused', header: 'Fireworks AI', expected: [], refusal: /provider ids/u, status: 400 }),
    // The pin filters and the order ranks what the pin leaves; the order inside the pin is still no preference.
    orderCase({ scenario: 'with a pin is ranked by the order among the pinned providers', model: pinnable, pin: [b.providerId, permitted.providerId],
      order: [permitted.providerId, b.providerId], expected: [permitted, b], fixtures: [busy(429), answer(b)] }),
    orderCase({ scenario: "in the Router's order for this model serves its first provider", routerOrder: { [ordered]: [c.providerId] }, expected: [c],
      fixtures: [answer(c)] }),
    orderCase({ scenario: "in a call's own order overrides the Router's", routerOrder: { [ordered]: [a.providerId] }, order: [c.providerId], expected: [c],
      fixtures: [answer(c)] }),
    orderCase({ scenario: "keeps its own order when the Router orders another model", routerOrder: { [pinnable]: [c.providerId] }, expected: [first],
      fixtures: [answer(first)] }),
    orderCase({ scenario: "orders a router member's providers, not the router's members", model: orderRouter,
      order: [primary.host.providerId, c.providerId], expected: [c], fixtures: [answer(c)] }),
    // A follow-up turn retries its provider in place before it fails over, so the provider's prompt cache is kept.
    ...['messages.create', 'messages.stream'].map((operation) => orderCase({ scenario: 'a follow-up retries its provider then fails over', operation,
      messages: followUp, expected: [first, first, first, second],
      // The buffered call waits out the strategy's backoff; the stream's Retry-After: 0 replaces it.
      fixtures: [...Array(3).fill(busy(503, operation === 'messages.create' ? undefined : '0')), answer(second, operation === 'messages.stream')] })),
    orderCase({ scenario: 'a follow-up in the caller order retries its first named provider', order: [c.providerId], messages: followUp,
      expected: [c, c], fixtures: [busy(429), answer(c)] }),
    orderCase({ scenario: 'a follow-up with a credential fault moves on at once', messages: followUp, expected: [first, second],
      fixtures: [{ status: 401, json: { error: { message: 'fixture invalid key' } } }, answer(second)] }),
    orderCase({ scenario: 'a follow-up whose Retry-After exceeds the cap moves on', messages: followUp, expected: [first, second],
      fixtures: [busy(429, '11'), answer(second)] }),
    orderCase({ scenario: 'a first turn makes one attempt per provider', expected: [first, second], fixtures: [busy(429), answer(second)] }),
  ];

  // A deployment without its native Batch transport: submission refuses, and discovery shows Batch supported but unavailable.
  const fields = structuredClone(unseal(authority));
  delete fields.deployments.find((host: any) => host.deploymentId === next.host.deploymentId).nativeBatchTransport;
  const withoutTransport: any = sealArtifact('compiled-provider-configuration.v1', fields);
  const listing = (result: any): any => result.find((row: any) => row.id === batch && row.client_dialect_id === POLICY_DIALECT)?.native_batch;
  return {
    policy: { authority, cases: [...[...cases, ...batchCases].map(policyCase), ...pinCases] },
    order: { authority: retiring, cases: [
      ...orderCases.map((entry) => ({ ...entry, router: { ...entry.router, nowMs: retirement - 15 * day } })),
      ...retirementCases,
    ] },
    transport: {
      authority: withoutTransport,
      cases: [
        policyCase({ model: batch, expected: [], fixtures: [], refusal: /batch_unsupported/u, batch: true }),
        {
          name: 'discovery lists Batch as supported but unavailable', operation: 'models.list', input: {}, fixtures: [], accepted: true, calls: 0,
          supplied: publicIds(withoutTransport),
          checkGateway: ({ results }: ReferenceRun) => {
            assert.ok(listing(results[0])?.some((op: any) => op.operation === 'messages' && op.status === 'supported' && !op.available), JSON.stringify(listing(results[0])));
          },
        },
      ],
    },
  };
}

/** The routing authority with one defect; every SDK must refuse to serve it, before any request. */
function defective(authority: any, defect: 'zero native-attempt ceiling' | 'duplicate Group identity'): ReturnType<DifferentialFamily['build']> {
  const fields = structuredClone(unseal(authority));
  if (defect === 'zero native-attempt ceiling') fields.deploymentGroups[0].totalNativeAttemptCeiling = 0;
  else fields.deploymentGroups.push(fields.deploymentGroups[0]);
  return {
    authority: sealArtifact('compiled-provider-configuration.v1', fields),
    cases: [{ name: defect, operation: 'models.list', input: {}, fixtures: [], accepted: false, calls: 0, reference: 'typescript', modes: ['embedded'] }],
  };
}

/** Share only the compiled authorities. Every worker builds its assertions against the installed inputs. */
export async function routingFamilies(): Promise<readonly DifferentialFamily[]> {
  const [{ routing, countTokens }, { policy, order, transport }] = await Promise.all([routingCases(), policyCases()]);
  return [
    { family: 'routing', modes: ['embedded', 'gateway-client'], test: 'embedded catalogue routing agrees with the TypeScript public SDK', build: () => routing },
    { family: 'routing-count-tokens', modes: ['embedded', 'gateway-client'], test: 'embedded catalogue routing agrees with the TypeScript public SDK', build: () => countTokens },
    { family: 'routing-zero-attempt-ceiling', modes: ['embedded'], test: 'embedded catalogue routing agrees with the TypeScript public SDK', build: () => defective(routing.authority, 'zero native-attempt ceiling') },
    { family: 'routing-duplicate-group', modes: ['embedded'], test: 'embedded catalogue routing agrees with the TypeScript public SDK', build: () => defective(routing.authority, 'duplicate Group identity') },
    { family: 'model-groups', modes: ['embedded', 'gateway-client'], test: 'operator ModelGroups apply provider limits, task metrics and evidence-bound fallback in both SDK modes', build: () => policy },
    { family: 'provider-order', modes: ['embedded', 'gateway-client'], test: "callers order a model's providers, and follow-up turns retry in place, in both SDK modes", build: () => order },
    { family: 'model-groups-batch-transport', modes: ['embedded', 'gateway-client'], test: 'operator ModelGroups apply provider limits, task metrics and evidence-bound fallback in both SDK modes', build: () => transport },
  ];
}
