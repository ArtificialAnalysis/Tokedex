import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createHealthTracker, createInMemoryResponseContinuationStore, STORED_TURN_TOO_LARGE_REFUSAL, type StoredResponseContinuation } from '@tokedex/engine';
import {
  fallbackTargetModelIds,
  indexModelMetadata,
  memberOnlyGroup,
  memberOnlyGroupId,
  retargetGroupReferences,
  sealArtifact,
  type CompiledProviderConfiguration,
  type ModelMetadataIndex,
  type ModelMetadataArtifact,
  type StrategyTree,
  type TenantConfiguration,
} from '@tokedex/provider-configuration';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import {
  directGroupId,
  testModelId,
  openAiPrices,
  price,
  syntheticModelMetadata,
} from '../../../provider-configuration/src/model-group-coverage.fixtures.js';
import { anthropicContractFixtures } from '../../../providers/anthropic/src/contract.fixtures.js';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from './installed-authority.fixtures.js';
import { initializeAdminState, prepareAdminUpdate } from './admin-lifecycle.js';
import { createAdminStrategyManager } from './admin-strategies.js';
import { compileStoredAuthoring } from './authoring.js';
import type { AdminIntent } from './admin-intent.js';
import { createCompiledGatewayApp } from './app.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import type { GatewayDialectBinding as DialectBinding } from './standard-bindings.js';
import { compiledAnthropicMessagesBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';
import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compactAdminAuthoring } from './admin-authoring.fixtures.js';

const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
const MASTER = { authorization: 'Bearer master', 'content-type': 'application/json' };

const DIALECTS = ['openai.chat-completions', 'anthropic.messages', 'openai.responses'] as const;
// Test-catalogue models in the roles these tests need; the first case checks each still has its trait.
/** OpenAI, native on Responses; its Chat Group admits best effort and needs effort none for tools under strict. */
const OPENAI = 'fixture/fixture-openai-chat-none-tools';
/** OpenAI, native on Responses; its Chat Group admits strict only. */
const OPENAI_STRICT = 'fixture/fixture-openai-responses-native';
/** Anthropic; its Chat and Messages Groups admit strict only. */
const ANTHROPIC = 'fixture/fixture-anthropic-adaptive';
/** Anthropic; its Chat, Messages and Responses Groups admit best effort too. */
const ANTHROPIC_LENIENT = 'fixture/fixture-anthropic-manual-budget';
const GOOGLE = 'fixture/fixture-google-thinking-budget';
/** An Anthropic model that names FALLBACK_TARGET as its server-side fallback. */
const NAMED_FALLBACK = 'fixture/fixture-anthropic-named-fallback';
const FALLBACK_TARGET = 'fixture/fixture-anthropic-fallback-target';

const directGroup = (modelId: string, clientDialectId: string) => directGroupId(testCatalogue(), modelId, clientDialectId);

function wireModel(publicModelId: string): string {
  const catalogue = testCatalogue().compiled;
  const group = catalogue.deploymentGroups.find((entry) => entry.publicModelId === publicModelId && entry.clientDialectId === 'openai.chat-completions');
  const deployment = catalogue.deployments.find((entry) => entry.deploymentId === group?.deploymentIds[0]);
  assert.ok(deployment, publicModelId);
  return deployment.upstreamModelId;
}

interface Spec {
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly models: readonly string[];
  readonly enabled?: boolean;
  readonly listed?: boolean;
  readonly strategyId?: string;
  readonly operatorStrategy?: StrategyTree;
  readonly rankingVariants?: Readonly<Record<string, string>>;
}

type TenantBody = Omit<TenantConfiguration, 'revision' | 'contentDigest'>;

function modelGroupPlan(specs: readonly Spec[], edit: (tenant: TenantBody) => TenantBody = (tenant) => tenant): CompiledProviderConfiguration {
  // Every direct Group of the role models, so each member resolves on every dialect it is served on.
  const roles = new Set([OPENAI, OPENAI_STRICT, ANTHROPIC, ANTHROPIC_LENIENT, GOOGLE, NAMED_FALLBACK, FALLBACK_TARGET]);
  const reviewed = testCatalogue().compiled;
  const groupIds = new Set(reviewed.deploymentGroups.filter((group) => roles.has(group.publicModelId)
    && group.addressable !== false).map((group) => group.groupId));
  const groups = new Map(reviewed.deploymentGroups.map((group) => [group.groupId, group]));
  const deployments = new Map(reviewed.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const registry = {
    contracts: new Map(reviewed.behaviorContractDefinitions.map((contract) => [contract.behaviorContractId, contract])),
    domains: new Map(reviewed.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain])),
  };
  // Named native fallbacks need a compatible public Group as well as the
  // Endpoint/deployment dependencies the compact authoring helper retains.
  for (const id of groupIds) {
    const source = groups.get(id)!;
    const targets = new Set(fallbackTargetModelIds(singleWireOperation(source).effectiveBehaviorBindings, registry));
    const members = source.deploymentIds.map((deploymentId) => deployments.get(deploymentId)!);
    for (const candidate of reviewed.deploymentGroups) {
      if (candidate.enabled && targets.has(candidate.canonicalModelId)
        && candidate.clientDialectId === source.clientDialectId
        && singleWireOperation(candidate).nativeOperationId === singleWireOperation(source).nativeOperationId
        && singleWireOperation(candidate).requestContractId === singleWireOperation(source).requestContractId
        && singleWireOperation(candidate).replayContractId === singleWireOperation(source).replayContractId
        && candidate.deploymentIds.some((deploymentId) => {
          const target = deployments.get(deploymentId)!;
          return members.some((member) => target.providerApiId === member.providerApiId && target.providerTenantId === member.providerTenantId);
        })) groupIds.add(candidate.groupId);
    }
  }
  const authoring = compactAdminAuthoring([...groupIds]);
  const { revision: _revision, contentDigest: _digest, ...tenant } = authoring.tenantConfiguration as TenantConfiguration;
  return compileProviderConfiguration({
    catalogue: authoring.catalogue as never,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', edit({
      ...tenant,
      ...(specs.some((spec) => spec.operatorStrategy !== undefined) ? { modelGroupStrategies: Object.fromEntries(specs.flatMap((spec) => spec.operatorStrategy === undefined ? [] : [[`${spec.modelGroupId}-operator`, spec.operatorStrategy]])) } : {}),
      ...(specs.length === 0 ? {} : { modelGroups: specs.map((spec) => ({
        modelGroupId: spec.modelGroupId, publicModelId: spec.publicModelId, enabled: spec.enabled ?? true,
        discovery: { listed: (spec.enabled ?? true) && (spec.listed ?? true) },
        strategyRef: spec.operatorStrategy === undefined ? { modelGroupStrategyId: spec.strategyId ?? 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } : { operator: `${spec.modelGroupId}-operator` },
        maxRequestNativeAttempts: spec.models.length,
        fallbackEligibleFailureClasses: ['provider-unavailable'],
        models: spec.models.map((modelId) => ({ modelId: testModelId(modelId), ...(spec.rankingVariants?.[modelId] === undefined ? {} : { rankingVariantId: spec.rankingVariants[modelId] }), deploymentGroups: DIALECTS.map((clientDialectId) => ({ clientDialectId, groupId: directGroup(modelId, clientDialectId) })) })),
      })) }),
    })),
    adapterRegistry: authoring.adapterRegistry,
    behaviorContractRegistry: authoring.behaviorContractRegistry,
    projectionContractRegistry: authoring.projectionContractRegistry,
    routingStrategyRegistry: authoring.routingStrategyRegistry,
    modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'),
    modelMetadata: authoring.modelMetadata,
  });
}

interface Call { readonly url: string; readonly model: string; readonly body: Record<string, unknown> }

const GOOGLE_RESPONSE = {
  responseId: 'google-1', modelVersion: 'gemini',
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello from Google.' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 },
};

const OPENAI_RESPONSES = (id: string) => ({
  id, object: 'response', created_at: 1, model: 'upstream', status: 'completed',
  output: [{ type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
  usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
});

function provider(failing: ReadonlySet<string> = new Set()) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const google = url.includes('generativelanguage.googleapis.com');
    const model = google ? /models\/([^:]+):/u.exec(url)?.[1] ?? '' : String(body.model);
    calls.push({ url, model, body });
    if ([...failing].some((publicModelId) => wireModel(publicModelId) === model)) return Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 });
    if (url === 'https://api.openai.com/v1/chat/completions') return body.stream === true
      ? new Response(openAiContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : Response.json(openAiContractFixtures.base.basicNativeResponse);
    if (url === 'https://api.openai.com/v1/responses' && body.stream === true) {
      const response = OPENAI_RESPONSES(`resp_${model}_${calls.length}`);
      const events = [
        { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.completed', sequence_number: 1, response },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url === 'https://api.openai.com/v1/responses') return Response.json(OPENAI_RESPONSES(`resp_${model}_${calls.length}`));
    if (url === 'https://api.anthropic.com/v1/messages/count_tokens') return Response.json({ input_tokens: 7 });
    if (url === 'https://api.anthropic.com/v1/messages' && body.stream === true) {
      return new Response(anthropicContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url === 'https://api.anthropic.com/v1/messages') return Response.json(anthropicContractFixtures.base.basicNativeResponse);
    if (google) return Response.json(GOOGLE_RESPONSE);
    throw new Error(`unexpected provider destination: ${url}`);
  };
  return { calls, fetch, models: () => calls.map((call) => call.model) };
}

function deps(
  plan: CompiledProviderConfiguration,
  harness: ReturnType<typeof provider>,
  extra: Partial<CompiledGatewayDeps> & {
    readonly bindings?: readonly DialectBinding[];
    readonly ready?: (deploymentId: string) => boolean;
    readonly metadata?: ModelMetadataIndex;
  } = {},
): CompiledGatewayDeps {
  const validated = validateCompiledProviderConfiguration(plan);
  const { ready, metadata, ...rest } = extra;
  return {
    tenantId: validated.tenantId,
    bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding()],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    compiled: {
      input: plan,
      composition: {
        ...testCatalogueRegistries(testCatalogue()),
        validator: { validate: validateCompiledProviderConfiguration },
        ...(metadata === undefined ? {} : { modelMetadata: metadata }),
      },
      ports: {
        authentication: testStaticAuthentication(undefined, ({ deployment }) => ready?.(deployment.deploymentId) ?? true),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: harness.fetch,
      },
    },
    logger: () => undefined,
    ...(metadata === undefined ? {} : { modelMetadata: metadata }),
    ...rest,
  };
}

const chat = (model: string, extra: Record<string, unknown> = {}) => ({ method: 'POST', headers: MASTER, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], ...extra }) });

test('the role models keep the fidelity and continuation traits these tests rely on', () => {
  const directCompiledGroup = (modelId: string, clientDialectId: string) => testCatalogue().compiled.deploymentGroups
    .find((candidate) => candidate.groupId === directGroup(modelId, clientDialectId))!;
  const operation = (modelId: string, clientDialectId: string) => singleWireOperation(directCompiledGroup(modelId, clientDialectId));
  const modes = (modelId: string, clientDialectId: string) => operation(modelId, clientDialectId).fidelityAdmission.requestModes;
  assert.deepEqual(modes(OPENAI_STRICT, 'openai.chat-completions'), ['strict']);
  for (const dialect of ['openai.chat-completions', 'anthropic.messages']) assert.deepEqual(modes(ANTHROPIC, dialect), ['strict'], dialect);
  for (const dialect of DIALECTS) assert.ok(modes(ANTHROPIC_LENIENT, dialect).includes('best_effort'), dialect);
  assert.ok(modes(OPENAI, 'openai.chat-completions').includes('best_effort'));
  for (const model of [OPENAI, OPENAI_STRICT]) assert.equal(directCompiledGroup(model, 'openai.responses').continuationPolicyId, 'preserve-provider-state', model);
  assert.equal(directCompiledGroup(ANTHROPIC, 'openai.responses').continuationPolicyId, 'canonical-history');
});



test('a ModelGroup is routeable on a dialect only when this gateway binds every candidate there', async () => {
  const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: [OPENAI, ANTHROPIC] }]);
  // A URL-model route admits one native operation: the OpenAI model's Chat Group, not the Anthropic one's.
  const { path: _path, ...chatBinding } = compiledOpenAiChatBinding();
  const nativeOnly: DialectBinding = {
    ...chatBinding,
    routes: [{ kind: 'single-model-segment', prefix: '/v1/test-models/', suffix: ':chat', query: 'none', stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'openai.chat-completions.create' }],
  };
  const harness = provider();
  const { app, runtime } = createCompiledGatewayApp(deps(plan, harness, { bindings: [nativeOnly] }));
  const gatewayStatus = (groupId: string) => runtime.inventory().find((group) => group.groupId === groupId)?.gatewayStatus;
  assert.deepEqual([gatewayStatus(directGroup(OPENAI, 'openai.chat-completions')), gatewayStatus(directGroup(ANTHROPIC, 'openai.chat-completions'))], ['routeable', 'unsupported_by_gateway']);
  const row = runtime.modelGroupInventory().find((entry) => entry.modelGroupId === 'test-pair' && entry.clientDialectId === 'openai.chat-completions');
  assert.equal(row?.gatewayStatus, 'unsupported_by_gateway');
  assert.deepEqual(row?.unboundCandidateGroupIds, [directGroup(ANTHROPIC, 'openai.chat-completions')]);
  const inventory = await (await app.request('/v1/compiled/groups', { headers: MASTER })).json() as {
    model_groups: readonly { modelGroupId: string; clientDialects: readonly { clientDialectId: string; gatewayStatus: string; unboundCandidateGroupIds: readonly string[] }[] }[];
  };
  const dialect = inventory.model_groups.find((entry) => entry.modelGroupId === 'test-pair')?.clientDialects.find((entry) => entry.clientDialectId === 'openai.chat-completions');
  assert.deepEqual([dialect?.gatewayStatus, dialect?.unboundCandidateGroupIds], ['unsupported_by_gateway', [directGroup(ANTHROPIC, 'openai.chat-completions')]]);
  const bound = createCompiledGatewayApp(deps(plan, provider())).runtime.modelGroupInventory()
    .find((entry) => entry.modelGroupId === 'test-pair' && entry.clientDialectId === 'openai.chat-completions');
  assert.deepEqual([bound?.gatewayStatus, bound?.unboundCandidateGroupIds], ['routeable', []]);
  assert.deepEqual(harness.models(), []);
});


test('discovery lists a ModelGroup beside its members with the smallest window, and hides it when unlisted or unready', async () => {
  const plan = modelGroupPlan([
    { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: [OPENAI, ANTHROPIC] },
    { modelGroupId: 'test-quiet', publicModelId: 'test/quiet', models: [OPENAI, OPENAI_STRICT], listed: false },
    { modelGroupId: 'test-dark', publicModelId: 'test/dark', models: [ANTHROPIC_LENIENT, OPENAI_STRICT] },
  ]);
  const unready = new Set([`anthropic-messages--${wireModel(ANTHROPIC_LENIENT)}--default`, `openai-chat-completions--${wireModel(OPENAI_STRICT)}--default`, `openai-responses--${wireModel(OPENAI_STRICT)}--default`]);
  const harness = provider();
  const { app } = createCompiledGatewayApp(deps(plan, harness, { ready: (deploymentId) => !unready.has(deploymentId) }));
  const listing = await (await app.request('/v1/models', { headers: MASTER })).json() as {
    data: readonly { id: string; client_dialect_id: string; context_window?: number }[];
    models: readonly { slug: string; client_dialect_id: string; context_window?: number; auto_compact_token_limit?: number }[];
  };
  const chatRows = listing.data.filter((row) => row.client_dialect_id === 'openai.chat-completions');
  const windowOf = (id: string) => chatRows.find((row) => row.id === id)?.context_window;
  assert.ok(chatRows.some((row) => row.id === OPENAI) && chatRows.some((row) => row.id === ANTHROPIC), 'members keep their own rows');
  assert.equal(windowOf('test/fast'), Math.min(windowOf(OPENAI)!, windowOf(ANTHROPIC)!));
  const codex = listing.models.find((row) => row.slug === 'test/fast' && row.client_dialect_id === 'openai.chat-completions');
  assert.equal(codex?.auto_compact_token_limit, Math.floor(windowOf('test/fast')! * 55 / 100));
  assert.equal(listing.data.some((row) => row.id === 'test/quiet'), false, 'unlisted');
  assert.equal(listing.data.some((row) => row.id === 'test/dark'), false, 'no ready candidate');
  assert.equal((await app.request('/v1/chat/completions', chat('test/quiet'))).status, 200, 'unlisted is still served');
  assert.equal((await app.request('/v1/chat/completions', chat('test/dark'))).status, 404, 'known, but nothing can serve it');

  const inventory = await (await app.request('/v1/compiled/groups', { headers: MASTER })).json() as {
    model_groups: readonly { modelGroupId: string; strategy: { id: string }; clientDialects: readonly { clientDialectId: string; available: boolean; candidates: readonly { groupId: string; available: boolean }[] }[] }[];
  };
  const dark = inventory.model_groups.find((row) => row.modelGroupId === 'test-dark');
  assert.equal(dark?.strategy.id, 'model-group.ordered.v1');
  const darkChat = dark?.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.chat-completions');
  assert.deepEqual([darkChat?.available, darkChat?.candidates.map((candidate) => candidate.available)], [false, [false, false]]);
  const fast = inventory.model_groups.find((row) => row.modelGroupId === 'test-fast')?.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.chat-completions');
  assert.deepEqual([fast?.available, fast?.candidates.map((candidate) => [candidate.groupId, candidate.available])], [true, [[directGroup(OPENAI, 'openai.chat-completions'), true], [directGroup(ANTHROPIC, 'openai.chat-completions'), true]]]);
});

test('the request log names the addressed ModelGroup and the member that served, or every refusal', async () => {
  const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: [OPENAI, ANTHROPIC] }]);
  const entries: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp(deps(plan, provider(new Set([OPENAI])), { logger: (entry) => { entries.push(entry); } }));
  assert.equal((await app.request('/v1/chat/completions', chat('test/pair'))).status, 200);
  assert.deepEqual([entries[0]?.model, entries[0]?.modelGroupId, entries[0]?.groupId, entries[0]?.deploymentId], [
    'test/pair', 'test-pair', directGroup(ANTHROPIC, 'openai.chat-completions'), `anthropic-messages--${wireModel(ANTHROPIC)}--default`,
  ]);
  const refused = await app.request('/v1/chat/completions', {
    method: 'POST', headers: MASTER,
    body: JSON.stringify({ model: 'test/pair', messages: [{ role: 'user', content: 'Hi' }], reasoning_effort: 'minimal' }),
  });
  assert.notEqual(refused.status, 200);
  assert.deepEqual(entries[1]?.modelGroupRefusals?.map((refusal) => refusal.groupId), [directGroup(OPENAI, 'openai.chat-completions'), directGroup(ANTHROPIC, 'openai.chat-completions')]);
  assert.ok(entries[1]?.modelGroupRefusals?.every((refusal) => /^[a-z_-]+$/u.test(refusal.code)));
  // The admissions diagnostic is off unless a composition turns it on.
  assert.ok(entries.every((entry) => entry.requestDigest === undefined && entry.modelGroupAdmissions === undefined));
});

// The endpoint harness's proxy and the Worker pin this same request to the
// same digests, so all three hash the same parts the same way.
const ADMISSION_VECTOR_BODY = '{\n  "model": "aa/fast",\n  "messages": [{ "role": "user", "content": "Weather?" }],\n  "tools": [{ "type": "function", "function": { "name": "weather", "parameters": { "type": "object", "properties": {} } } }]\n}';
const ADMISSION_VECTOR_DIGESTS = {
  strict: '93f27f90e15ff401c151fe88a99ccb719a6dc6f770a0d84097036b90be8a98bc',
  best_effort: '08ea6d9fcb890a536ec4e3ebbd5c68f3d23a987c809b89e60c22745f37228432',
};

test('with the admissions diagnostic on, a ModelGroup request logs the digest of what admission read and every member admission, and neither reaches the caller', async () => {
  const plan = modelGroupPlan([{ modelGroupId: 'aa-fast', publicModelId: 'aa/fast', models: [OPENAI, ANTHROPIC] }]);
  const entries: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp(deps(plan, provider(), { logger: (entry) => { entries.push(entry); }, modelGroupAdmissionLog: true }));
  const send = (policy: 'strict' | 'best_effort') => app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...MASTER, 'x-tokedex-fidelity-policy': policy }, body: ADMISSION_VECTOR_BODY,
  });
  // OPENAI's Chat Group refuses a tool request without effort none under
  // strict, and states effort none for it at best effort; ANTHROPIC admits it.
  const strict = await send('strict');
  assert.equal(strict.status, 200, await strict.clone().text());
  assert.equal(entries[0]?.requestDigest, ADMISSION_VECTOR_DIGESTS.strict);
  assert.equal(
    entries[0]?.requestDigest,
    createHash('sha256').update(`POST\n/v1/chat/completions\nstrict\n${ADMISSION_VECTOR_BODY}`).digest('hex'),
  );
  const admissions = (model: string, degradations: readonly string[]) => {
    const groupId = directGroup(model, 'openai.chat-completions');
    const group = testCatalogue().compiled.deploymentGroups.find((g) => g.groupId === groupId)!;
    return { groupId, admitted: true, members: group.deploymentIds.map((deploymentId) => ({ deploymentId, degradations })) };
  };
  assert.deepEqual(entries[0]?.modelGroupAdmissions, [
    { groupId: directGroup(OPENAI, 'openai.chat-completions'), admitted: false, code: 'fidelity_unsupported' },
    admissions(ANTHROPIC, []),
  ], 'a closed code per refusal, never reason text');
  // The same body under the other policy is another request to admission.
  assert.equal((await send('best_effort')).status, 200);
  assert.equal(entries[1]?.requestDigest, ADMISSION_VECTOR_DIGESTS.best_effort);
  assert.deepEqual(entries[1]?.modelGroupAdmissions, [
    admissions(OPENAI, ['provider.degradation.openai.chat_tools_reasoning_effort_none']),
    admissions(ANTHROPIC, []),
  ]);
  // Log only: nothing of either field reaches the response.
  const exposed = `${JSON.stringify([...strict.headers])}${await strict.text()}`;
  assert.equal(exposed.includes(ADMISSION_VECTOR_DIGESTS.strict), false);
  assert.doesNotMatch(exposed, /modelGroupAdmissions|requestDigest|admitted/u);
  // A request that addresses one Group directly logs neither.
  assert.equal((await app.request('/v1/chat/completions', chat(OPENAI_STRICT))).status, 200);
  assert.equal(entries[2]?.requestDigest, undefined);
  assert.equal(entries[2]?.modelGroupAdmissions, undefined);
  // The gateway parses no content encoding, so a compressed body never reaches
  // admission and has no digest to disagree about.
  const compressed = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...MASTER, 'content-encoding': 'gzip' }, body: gzipSync(Buffer.from(ADMISSION_VECTOR_BODY)),
  });
  assert.equal(compressed.status, 400);
  assert.equal(entries[3]?.requestDigest, undefined);
});

test('Responses continuations stay on the member that served turn one, only through the ModelGroup that stored them', async () => {
  const plan = modelGroupPlan([
    { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: [OPENAI, OPENAI_STRICT, ANTHROPIC] },
    { modelGroupId: 'test-cost', publicModelId: 'test/cost', models: [OPENAI, OPENAI_STRICT, ANTHROPIC] },
  ]);
  const records: StoredResponseContinuation[] = [];
  const backing = createInMemoryResponseContinuationStore();
  const store = {
    ...backing,
    reserveWrite: async (request: Parameters<typeof backing.reserveWrite>[0]) => {
      const reservation = await backing.reserveWrite(request);
      return { ...reservation, commit: async (record: StoredResponseContinuation) => { records.push(record); await reservation.commit(record); } };
    },
  };
  for (const [down, served, kind] of [
    [[OPENAI], OPENAI_STRICT, 'native'],
    [[OPENAI, OPENAI_STRICT], ANTHROPIC, 'canonical'],
  ] as const) {
    const failing = new Set<string>(down);
    const harness = provider(failing);
    const { app } = createCompiledGatewayApp(deps(plan, harness, { responseContinuationStore: store }));
    const turn = (model: string, previous?: string) => app.request('/v1/responses', {
      method: 'POST', headers: MASTER, body: JSON.stringify({ model, input: 'Hi', ...(previous === undefined ? {} : { previous_response_id: previous }) }),
    });
    const first = await turn('test/fast');
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = await first.json() as { id: string };
    const record = records.at(-1)!;
    const stored = kind === 'native' ? record.compiledNativeHandle : record.compiledCanonicalHistory;
    assert.deepEqual([record.publicModelGroup, stored?.modelGroupId], ['test-fast', 'test-fast'], kind);
    failing.clear();
    const before = harness.calls.length;
    const second = await turn('test/fast', id);
    assert.equal(second.status, 200, await second.clone().text());
    assert.deepEqual(harness.models().slice(before), [wireModel(served)], `${kind}: turn two stays on the member that served turn one`);
    if (kind === 'native') assert.equal(harness.calls.at(-1)?.body.previous_response_id, `resp_${wireModel(served)}_2`);
    const refused = harness.calls.length;
    assert.equal((await turn('test/cost', id)).status, 404, `${kind}: another ModelGroup cannot resume it`);
    assert.equal((await turn(served, id)).status, 404, `${kind}: nor can the member's own address`);
    assert.equal(harness.calls.length, refused);
  }
});

test('a stored turn too large for canonical history is served by a ModelGroup member that keeps native state, in either order, buffered and streamed', async () => {
  const plan = modelGroupPlan([
    { modelGroupId: 'test-native-first', publicModelId: 'test/native-first', models: [OPENAI_STRICT, ANTHROPIC] },
    { modelGroupId: 'test-canonical-first', publicModelId: 'test/canonical-first', models: [ANTHROPIC, OPENAI_STRICT] },
  ]);
  const large = 'x'.repeat(1_600_000);
  const tooLarge = { error: { message: STORED_TURN_TOO_LARGE_REFUSAL, type: 'invalid_request_error', code: 'continuation_too_large' } };
  for (const model of ['test/native-first', 'test/canonical-first']) {
    for (const stream of [false, true]) {
      const label = `${model}/${stream ? 'streamed' : 'buffered'}`;
      const turn = (app: ReturnType<typeof createCompiledGatewayApp>['app'], extra: Record<string, unknown> = {}) => app.request('/v1/responses', {
        method: 'POST', headers: MASTER, body: JSON.stringify({ model, input: large, stream, ...extra }),
      });
      const entries: RequestLogEntry[] = [];
      const harness = provider();
      const { app } = createCompiledGatewayApp(deps(plan, harness, { logger: (entry) => { entries.push(entry); }, modelGroupAdmissionLog: true }));
      const served = await turn(app);
      const wire = await served.text();
      assert.equal(served.status, 200, `${label}: ${wire.slice(0, 300)}`);
      assert.ok(wire.includes(`resp_${wireModel(OPENAI_STRICT)}_1`), label);
      assert.deepEqual(harness.models(), [wireModel(OPENAI_STRICT)], `${label}: the canonical-history member is never called`);
      assert.deepEqual(entries[0]?.modelGroupAdmissions?.find((outcome) => !outcome.admitted), {
        groupId: directGroup(ANTHROPIC, 'openai.responses'), admitted: false, code: 'canonical_history_too_large',
      }, label);
      // Unstored, the turn takes the ModelGroup's own order.
      assert.equal((await turn(app, { store: false })).status, 200, label);
      assert.deepEqual(harness.models().slice(1), [wireModel(model === 'test/native-first' ? OPENAI_STRICT : ANTHROPIC)], label);

      // With the native member down, nothing that could store the turn remains:
      // refused before dispatch, as a stored turn too large to keep.
      const down = provider();
      const unready = await turn(createCompiledGatewayApp(deps(plan, down, { ready: (deploymentId) => !deploymentId.includes(wireModel(OPENAI_STRICT)) })).app);
      assert.equal(unready.status, 413, `${label}: ${(await unready.clone().text()).slice(0, 300)}`);
      assert.deepEqual(await unready.json(), tooLarge, label);
      assert.equal(down.calls.length, 0, label);
      // A native member that fails upstream answers with its own failure; the
      // walk still never reaches a member whose commit would fail.
      const failing = provider(new Set([OPENAI_STRICT]));
      const failed = await turn(createCompiledGatewayApp(deps(plan, failing)).app);
      assert.equal(failed.status, 503, `${label}: ${(await failed.clone().text()).slice(0, 300)}`);
      assert.deepEqual(failing.models(), [wireModel(OPENAI_STRICT)], label);
    }
  }
});

test('a ModelGroup refuses a stored turn too large to keep only when no member could store it, and a turn pinned to a native handle is exempt', async () => {
  const plan = modelGroupPlan([
    { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: [OPENAI_STRICT, ANTHROPIC] },
    { modelGroupId: 'test-native', publicModelId: 'test/native', models: [OPENAI, OPENAI_STRICT] },
    { modelGroupId: 'test-canonical', publicModelId: 'test/canonical', models: [ANTHROPIC, ANTHROPIC_LENIENT] },
  ]);
  const large = 'x'.repeat(1_600_000);
  // No member of an all-native ModelGroup stores history.
  const nativeHarness = provider(new Set());
  const allNative = await createCompiledGatewayApp(deps(plan, nativeHarness)).app.request('/v1/responses', {
    method: 'POST', headers: MASTER, body: JSON.stringify({ model: 'test/native', input: large }),
  });
  assert.equal(allNative.status, 200, await allNative.clone().text());
  assert.equal(nativeHarness.calls.length, 1);
  // Every member of an all-canonical ModelGroup does.
  const canonicalHarness = provider(new Set());
  const allCanonical = await createCompiledGatewayApp(deps(plan, canonicalHarness)).app.request('/v1/responses', {
    method: 'POST', headers: MASTER, body: JSON.stringify({ model: 'test/canonical', input: large }),
  });
  assert.equal(allCanonical.status, 413, await allCanonical.clone().text());
  assert.equal(canonicalHarness.calls.length, 0);
  for (const [down, served] of [[[], OPENAI_STRICT], [[OPENAI_STRICT], ANTHROPIC]] as const) {
    const failing = new Set<string>(down);
    const harness = provider(failing);
    const { app } = createCompiledGatewayApp(deps(plan, harness));
    const turn = (input: string, previous?: string) => app.request('/v1/responses', {
      method: 'POST', headers: MASTER, body: JSON.stringify({ model: 'test/fast', input, ...(previous === undefined ? {} : { previous_response_id: previous }) }),
    });
    const first = await turn('Hi');
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = await first.json() as { id: string };
    failing.clear();
    const before = harness.calls.length;
    const second = await turn(large, id);
    // Turn two stays on turn one's member: a native handle stores no history,
    // and canonical history would exceed the bound.
    const label = `${served}: ${(await second.clone().text()).slice(0, 300)}`;
    if (served === OPENAI_STRICT) {
      assert.equal(second.status, 200, label);
      assert.deepEqual(harness.models().slice(before), [wireModel(served)], label);
    } else {
      assert.equal(second.status, 413, label);
      assert.deepEqual(await second.json(), { error: { message: STORED_TURN_TOO_LARGE_REFUSAL, type: 'invalid_request_error', code: 'continuation_too_large' } });
      assert.equal(harness.calls.length, before, label);
    }
  }
});



const ECHO = 'x-tokedex-fidelity-policy';
const bestEffort = (request: { method: string; headers: Record<string, string>; body: string }) => ({
  ...request, headers: { ...request.headers, 'x-tokedex-fidelity-policy': 'best_effort' },
});

test('a ModelGroup echoes the fidelity policy its serving member was admitted under', async () => {
  const plan = modelGroupPlan([
    { modelGroupId: 'test-pair', publicModelId: 'test/pair', models: [OPENAI_STRICT, ANTHROPIC_LENIENT] },
    { modelGroupId: 'test-lenient', publicModelId: 'test/lenient', models: [ANTHROPIC_LENIENT, ANTHROPIC] },
    { modelGroupId: 'test-strict', publicModelId: 'test/strict', models: [ANTHROPIC, ANTHROPIC_LENIENT] },
  ]);
  const failing = new Set<string>();
  const harness = provider(failing);
  const { app } = createCompiledGatewayApp(deps(plan, harness));
  const echo = async (request: Parameters<typeof app.request>[1], path = '/v1/chat/completions') => {
    const response = await app.request(path, request);
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    return response.headers.get(ECHO);
  };
  assert.equal(await echo(chat('test/pair')), 'strict', 'without a header the ModelGroup asks for strict');
  assert.equal(await echo(bestEffort(chat('test/pair'))), 'strict', 'OPENAI_STRICT clamps best effort to strict');
  failing.add(OPENAI_STRICT);
  const before = harness.calls.length;
  assert.equal(await echo(bestEffort(chat('test/pair'))), 'best_effort', 'ANTHROPIC_LENIENT served, so its policy is echoed, not the failed member’s');
  assert.deepEqual(harness.models().slice(before), [OPENAI_STRICT, ANTHROPIC_LENIENT].map(wireModel));
  const streamed = chat('test/pair', { stream: true });
  assert.equal(await echo(bestEffort(streamed)), 'best_effort', 'a stream echoes at commitment');
  failing.clear();
  assert.equal(await echo(bestEffort(streamed)), 'strict');

  const count = (model: string) => bestEffort({
    method: 'POST', headers: { ...MASTER, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(await echo(count('test/lenient'), '/v1/messages/count_tokens'), 'best_effort', 'the counting candidate’s policy');
  assert.equal(await echo(count('test/strict'), '/v1/messages/count_tokens'), 'strict');
  // A member addressed directly keeps its Group's admitted policy echo.
  assert.equal(await echo(bestEffort(chat(OPENAI_STRICT))), 'strict');
});



const LENIENT_CHAT = directGroup(ANTHROPIC_LENIENT, 'openai.chat-completions');
const MEMBER_ONLY = memberOnlyGroupId(LENIENT_CHAT);

// ANTHROPIC_LENIENT's Chat address is re-pointed to GOOGLE, or released; a ModelGroup keeps it.
function displaced(repoint: boolean) {
  return (tenant: TenantBody): TenantBody => {
    const lenient = tenant.deploymentGroups.find((group) => group.groupId === LENIENT_CHAT)!;
    const google = tenant.deploymentGroups.find((group) => group.groupId === directGroup(GOOGLE, 'openai.chat-completions'))!;
    const retargeted = retargetGroupReferences(tenant, new Map([[LENIENT_CHAT, MEMBER_ONLY]]));
    return {
      ...retargeted,
      deploymentGroups: [
        ...retargeted.deploymentGroups.flatMap((group) => (group.groupId !== LENIENT_CHAT ? [group] : repoint ? [{ ...google, groupId: LENIENT_CHAT, publicModelId: lenient.publicModelId }] : [])),
        memberOnlyGroup(lenient),
      ],
    };
  };
}

test('a Group without an address serves only through what names it: 404 direct, unlisted, and shown in the inventory', async () => {
  const fallback = { modelGroupId: 'test-fallback', publicModelId: 'test/fallback', models: [OPENAI, ANTHROPIC_LENIENT] };
  const entries: RequestLogEntry[] = [];
  const harness = provider(new Set([OPENAI]));
  const { app } = createCompiledGatewayApp(deps(modelGroupPlan([fallback], displaced(false)), harness, { logger: (entry) => { entries.push(entry); } }));
  assert.equal((await app.request('/v1/chat/completions', chat(ANTHROPIC_LENIENT))).status, 404);
  assert.deepEqual(harness.models(), []);
  const served = await app.request('/v1/chat/completions', chat('test/fallback'));
  assert.equal(served.status, 200, await served.clone().text());
  assert.deepEqual(harness.models(), [OPENAI, ANTHROPIC_LENIENT].map(wireModel));
  assert.equal(entries.at(-1)?.groupId, MEMBER_ONLY);

  const listing = await (await app.request('/v1/models', { headers: MASTER })).json() as { data: readonly { id: string; client_dialect_id: string }[] };
  const lenientDialects = listing.data.filter((row) => row.id === ANTHROPIC_LENIENT).map((row) => row.client_dialect_id).sort();
  assert.deepEqual(lenientDialects, ['anthropic.messages', 'openai.responses']);
  const inventory = await (await app.request('/v1/compiled/groups', { headers: MASTER })).json() as {
    data: readonly { groupId: string; addressable: boolean; listed: boolean; gatewayStatus: string }[];
    model_groups: readonly { modelGroupId: string; clientDialects: readonly { clientDialectId: string; gatewayStatus: string }[] }[];
  };
  const row = inventory.data.find((group) => group.groupId === MEMBER_ONLY);
  assert.deepEqual([row?.addressable, row?.listed, row?.gatewayStatus], [false, false, 'routeable']);
  assert.ok(inventory.data.filter((group) => group.groupId !== MEMBER_ONLY).every((group) => group.addressable));
  assert.ok(inventory.model_groups.find((entry) => entry.modelGroupId === 'test-fallback')?.clientDialects.every((dialect) => dialect.gatewayStatus === 'routeable'));

  // Re-pointed, the address serves its new target under its own Group.
  const repointed: RequestLogEntry[] = [];
  const direct = provider();
  const moved = createCompiledGatewayApp(deps(modelGroupPlan([fallback], displaced(true)), direct, { logger: (entry) => { repointed.push(entry); } }));
  const response = await moved.app.request('/v1/chat/completions', chat(ANTHROPIC_LENIENT));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(direct.models(), [wireModel(GOOGLE)]);
  assert.equal(repointed.at(-1)?.groupId, LENIENT_CHAT);
});



test('operator selection receipts never reach buffered or streamed public response bodies', async () => {
  const metadata = syntheticModelMetadata(openAiPrices({ [wireModel(OPENAI)]: price(1, 1), [wireModel(OPENAI_STRICT)]: price(2, 2) }));
  const program: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ price: 'asc' }] }] }, facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
  const plan = modelGroupPlan([{ modelGroupId: 'private-selection', publicModelId: 'test/private-selection', models: [OPENAI, OPENAI_STRICT], operatorStrategy: program }]);
  const digest = plan.modelGroups!.find((group) => group.modelGroupId === 'private-selection')!.modelGroupStrategy.modelGroupStrategyVersion;
  for (const stream of [false, true]) for (const [path, body] of [
    ['/v1/chat/completions', { messages: [{ role: 'user', content: 'Hi' }] }],
    ['/v1/responses', { input: 'Hi', store: false }],
    ['/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 64 }],
  ] as const) {
    const harness = provider(new Set([OPENAI]));
    const { app } = createCompiledGatewayApp(deps(plan, harness, { metadata: indexModelMetadata(metadata) }));
    const response = await app.request(path, { method: 'POST', headers: MASTER, body: JSON.stringify({ ...body, model: 'test/private-selection', stream }) });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.deepEqual(harness.models(), [OPENAI, OPENAI_STRICT].map(wireModel));
    assert.doesNotMatch(wire, /"selection"|"strategy"|private-selection-operator|failed:provider-unavailable/);
    assert.equal(wire.includes(digest), false);
    const strategyId = plan.modelGroups!.find((group) => group.modelGroupId === 'private-selection')!.modelGroupStrategy.modelGroupStrategyId;
    assert.equal(response.headers.get('x-tokedex-strategy'), strategyId);
    assert.equal(response.headers.get('x-tokedex-strategy-evidence'), `metadata@${metadata.contentDigest}`);
    assert.equal(wire.includes(metadata.contentDigest), false);
    for (const [name, value] of response.headers) {
      assert.equal(value.includes(metadata.contentDigest), name === 'x-tokedex-strategy-evidence');
      if (name === 'x-tokedex-strategy-evidence') assert.equal(value, `metadata@${metadata.contentDigest}`);
      assert.equal(value.includes(strategyId), name === 'x-tokedex-strategy');
      if (name === 'x-tokedex-strategy') assert.equal(value, strategyId);
      assert.doesNotMatch(name, /selection|position/);
      assert.doesNotMatch(value, /[\"']?position[\"']?\s*[:=]/);
      assert.equal(value.includes(digest), false);
      assert.doesNotMatch(value, /failed:provider-unavailable|served/);
    }
  }
});




test('pinned continuations retain static evidence and metadata logs without claiming live ranking, buffered and streamed', async () => {
  const metadata = indexModelMetadata(testArtifact('model-metadata.v1.json') as ModelMetadataArtifact);
  const tag = `metadata@${metadata.modelMetadataContentDigest}`;
  const base: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
  const cases: Array<[string, Partial<Spec>, string, string | undefined]> = [
    ['cost', { strategyId: 'model-group.cost.v1' }, tag, tag],
    ['operator-static', { operatorStrategy: { ...base, strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] }, facts: { intelligence: { metric: 'aa-intelligence-index.v5' } } } }, tag, tag],
    ['operator-filter', { operatorStrategy: { ...base, strategy: { pipeline: [{ filter: { price: { '>=': 0 } } }] }, facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } } } }, tag, tag],
  ];
  for (const [name, spec, initialEvidence, pinnedEvidence] of cases) for (const stream of [false, true]) {
    const model = `test/pinned-${name}`;
    const plan = modelGroupPlan([{ ...spec, modelGroupId: `pinned-${name}`, publicModelId: model, models: [OPENAI, OPENAI_STRICT], rankingVariants: { [OPENAI]: 'high', [OPENAI_STRICT]: 'high' } }]);
    const entries: RequestLogEntry[] = [];
    const harness = provider();
    const health = createHealthTracker();
    const configured = deps(plan, harness, { metadata, logger: (entry) => { entries.push(entry); } });
    const { app } = createCompiledGatewayApp({ ...configured, compiled: { ...configured.compiled, ports: { ...configured.compiled.ports, health } } });
    try {
      const turn = (previous?: string) => app.request('/v1/responses', { method: 'POST', headers: MASTER, body: JSON.stringify({ model, input: 'Hi', ...(previous === undefined ? {} : { previous_response_id: previous, stream }) }) });
      const first = await turn();
      assert.equal(first.status, 200, await first.clone().text());
      assert.equal(first.headers.get('x-tokedex-strategy-evidence'), initialEvidence, name);
      assert.equal(entries.at(-1)?.modelMetadataRevision, initialEvidence.includes('metadata@') ? metadata.modelMetadataContentDigest : undefined, name);
      const { id } = await first.json() as { id: string };
      const member = harness.models()[0]!;
      const pinned = await turn(id);
      const wire = await pinned.text();
      assert.equal(pinned.status, 200, `${name} stream=${stream}: ${wire}`);
      if (stream) assert.match(wire, /response.completed/);
      assert.doesNotMatch(wire, /"error":/);
      assert.equal(pinned.headers.get('x-tokedex-strategy-evidence'), pinnedEvidence ?? null, `${name} stream=${stream}`);
      assert.equal(entries.at(-1)?.modelMetadataRevision, pinnedEvidence === undefined ? undefined : metadata.modelMetadataContentDigest, `${name} stream=${stream}`);
      assert.deepEqual(harness.models(), [member, member]);
      assert.equal(harness.calls[1]!.body.previous_response_id, `resp_${member}_1`);
    } finally { health.close(); }
  }
});


test('metadata refresh excludes retired member variants consistently in publication, explain and serving', async () => {
  const installed = defaultTestAuthority();
  const tree: StrategyTree = {
    language: 'strategy-tree.v1', strategy: { pipeline: [{ filter: { intelligence: { '>=': 0 } } }, { sort: [{ intelligence: 'desc' }] }] },
    facts: { intelligence: { metric: 'aa-intelligence-index.v5' } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'],
  };
  const aliases: AdminIntent = {
    sourceEdits: {}, modelGroupStrategies: { measured: tree },
    modelGroups: { team: { strategy: { operator: 'measured' }, enabled: true, listed: true,
      members: [OPENAI, OPENAI_STRICT].map((model) => ({ sourceGroupIds: { 'openai.chat-completions': directGroup(model, 'openai.chat-completions') }, rankingVariantId: 'high' })),
      maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] } },
    addresses: { 'openai.chat-completions': { 'team/variant-retirement': { replaces: null, target: { modelGroupId: 'team' } } } },
  };
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } } }, installed, aliases);
  const { revision: _revision, contentDigest: _digest, ...metadata } = installed.authoring.modelMetadata as ModelMetadataArtifact;
  for (const all of [false, true]) {
    const withdrawn = sealArtifact('model-metadata.v3', { ...metadata, models: metadata.models.map((entry) =>
      (entry.modelId === testModelId(OPENAI) || (all && entry.modelId === testModelId(OPENAI_STRICT)))
        ? { ...entry, variants: entry.variants.filter((variant) => variant.variantId !== 'high') } : entry) });
    const changed = { ...installed, authoring: { ...installed.authoring, modelMetadata: withdrawn } };
    const update = prepareAdminUpdate(state, changed);
    const plan = compileStoredAuthoring(update.candidate.compiledAuthoring);
    const published = plan.modelGroups!.filter((entry) => entry.publicModelId === 'team/variant-retirement');
    const explanation = createAdminStrategyManager(changed).explainStrategy(update.candidate, 'measured', 'team')[0]!;
    assert.equal(explanation.available, !all);
    assert.equal(published.length, all ? 0 : 1);
    assert.deepEqual(update.candidate.adminConfiguration.aliases, aliases, 'saved intent survives metadata refresh');
    const excluded = explanation.explanation!.members.filter((member) => member.outcome === 'excluded');
    assert.deepEqual(excluded.map((member) => member.model), (all ? [OPENAI, OPENAI_STRICT] : [OPENAI]).map(testModelId));
    assert.ok(excluded.every((member) => member.reason === 'missing-fact' && member.detail === 'unknown-variant'));
    const disabled = update.review.disabled.filter((entry) => entry.id === 'team' || entry.reference === 'team');
    if (all) {
      assert.ok(disabled.some((entry) => entry.kind === 'model-group' && /no qualifying member/.test(entry.message)));
      assert.ok(disabled.some((entry) => entry.kind === 'address'));
    } else {
      assert.deepEqual(disabled, []);
      const harness = provider();
      const { app } = createCompiledGatewayApp(deps(plan, harness, { metadata: indexModelMetadata(withdrawn) }));
      const response = await app.request('/v1/chat/completions', chat('team/variant-retirement'));
      assert.equal(response.status, 200);
      assert.deepEqual(harness.models(), [wireModel(OPENAI_STRICT)]);
      assert.equal(response.headers.get('x-tokedex-model'), wireModel(OPENAI_STRICT));
    }
  }
});


test('outside-member native fallback selections stay out of public bodies and headers', async () => {
  const publicModelId = 'test/private-native-fallback';
  const plan = modelGroupPlan([], (tenant) => ({ ...tenant,
    modelGroupStrategies: { 'private-native-fallback': { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] } },
    modelGroups: [{ modelGroupId: 'private-native-fallback', publicModelId, enabled: true, discovery: { listed: true },
      strategyRef: { operator: 'private-native-fallback' }, maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [],
      models: [{ modelId: testModelId(NAMED_FALLBACK), deploymentGroups: [{ clientDialectId: 'anthropic.messages', groupId: tenant.deploymentGroups.find((group) => group.clientDialectId === 'anthropic.messages' && group.publicModelId === NAMED_FALLBACK)!.groupId }] }],
    }],
  }));
  const strategy = plan.modelGroups![0]!.modelGroupStrategy;
  for (const stream of [false, true]) {
    const harness = provider();
    const fetch = harness.fetch;
    harness.fetch = async (...args) => {
      const response = await fetch(...args);
      return new Response((await response.text()).replace(/"model"\s*:\s*"[^"]*"/gu, `"model":"${wireModel(FALLBACK_TARGET)}"`), { status: response.status, headers: response.headers });
    };
    const { app } = createCompiledGatewayApp(deps(plan, harness));
    const response = await app.request('/v1/messages', { method: 'POST', headers: { ...MASTER, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: publicModelId, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 32, fallbacks: [{ model: wireModel(FALLBACK_TARGET) }], stream }) });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.deepEqual(harness.models(), [wireModel(NAMED_FALLBACK)]);
    const disclosed = response.headers.get('x-tokedex-strategy');
    if (disclosed !== null) assert.equal(disclosed, strategy.modelGroupStrategyId);
    assert.ok(wire.includes(wireModel(FALLBACK_TARGET)));
    for (const text of [wire, ...[...response.headers].flatMap(([name, value]) => [name, value])]) {
      assert.doesNotMatch(text, /fallbackTarget|"selection"|"position"|"keys"/u);
      assert.equal(text.includes(strategy.modelGroupStrategyVersion), false);
    }
  }
});
