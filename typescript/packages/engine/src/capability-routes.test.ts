import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { FidelityError, createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';

import { compileTestWithGroups, withXaiFileRoute, XAI_CHAT_GROUP, XAI_FILE_GROUP } from '../../provider-configuration/src/capability-routes.fixtures.js';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { CompiledGroupConfiguration, CompiledGroupEngine } from './compiled-group-engine.js';
import { CompiledPublicGroup } from './groups/approved-groups.js';
import type { CompiledPublicAddress } from './host/execution-context.js';
import { CompiledGroupError, CompiledProviderExcludedError } from './groups/compiled-group-errors.js';

// xAI's Chat route reads no files; its Responses route does. With
// a file route added, the test catalogue's xAI Chat Group routes a
// request carrying a PDF to an unaddressed Chat Group on the Responses
// deployment, so a Chat client reads the PDF on the same model.
const MODEL = 'fixture/fixture-xai-chat';
const ADDRESS: CompiledPublicAddress = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: MODEL };
const PDF = { type: 'input_file' as const, filename: 'audit.pdf', source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' } };

function engine(excludedProviders?: readonly string[], readiness?: (id: string) => boolean) {
  const state = { dispatched: undefined as string | undefined, abort: new AbortController() };
  const compiled = new CompiledGroupEngine(validateCompiledProviderConfiguration(compileTestWithGroups(readiness === undefined ? withXaiFileRoute : (groups) =>
    withXaiFileRoute(groups).map((group) => {
      if (group.groupId !== XAI_CHAT_GROUP) return group;
      const { capabilityRoutes: _fileRoute, ...routing } = group.routing;
      return { ...group, routing: { ...routing, whenUnavailableGroupId: XAI_FILE_GROUP } };
    }))), {
    ...testCatalogueRegistries(testCatalogue()),
    modelMetadata: testCatalogueModelMetadata(testCatalogue()),
    validator: { validate: validateCompiledProviderConfiguration },
  }, { authentication: { ...testStaticAuthentication(), ...(readiness === undefined ? {} : { isReady: ({ deployment }) => readiness(deployment.deploymentId) }) },
    continuationStore: createInMemoryContinuationLeaseStore(), now: () => 1_000, randomUuid: () => 'capability-route-test',
    fetchImpl: async (input) => { state.dispatched = String(input); state.abort.abort(); throw new Error('offline dispatch boundary'); },
  });
  const context = () => ({ ownerKey: 'test-owner', signal: state.abort.signal, ...(excludedProviders === undefined ? {} : { excludedProviders }) });
  // Where the request was sent, or why it was refused before dispatch.
  const outcome = async (run: () => Promise<unknown>) => {
    state.dispatched = undefined; state.abort = new AbortController();
    try {
      await run();
      assert.fail('request neither refused nor reached dispatch');
    } catch (error) {
      if (state.dispatched !== undefined) return { served: state.dispatched };
      if (error instanceof CompiledGroupError || error instanceof FidelityError) return { refused: error.message };
      throw error;
    }
  };
  return {
    compiled,
    respond: (request: CanonicalResponseRequest) => outcome(() => compiled.respond(ADDRESS, request, context())),
    stream: (request: CanonicalResponseRequest) => outcome(async () => {
      for await (const _event of compiled.stream(ADDRESS, { ...request, stream: true }, context())) { /* drain */ }
    }),
  };
}

const ask = (...content: readonly unknown[]): CanonicalResponseRequest => ({
  model: MODEL, fidelity: 'strict', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What does it say?' }, ...content] }],
} as CanonicalResponseRequest);




it('member admission reads the Group that serves the request', () => {
  const { compiled } = engine();
  const members = (request: CanonicalResponseRequest) => {
    const target = compiled.resolve(ADDRESS, request);
    assert.ok(target instanceof CompiledPublicGroup);
    return target.group.deploymentIds;
  };
  assert.deepEqual(compiled.admittingDeploymentIds(ADDRESS, ask(PDF)), ['xai-responses--fixture-xai-chat--default']);
  assert.deepEqual(compiled.admittingDeploymentIds(ADDRESS, ask()), members(ask()));
  assert.notDeepEqual(members(ask()), members(ask(PDF)));
});

it('the file route admits reviewed Responses reasoning efforts and refuses unsupported values before dispatch', async () => {
  const { respond } = engine();
  assert.deepEqual(await respond({ ...ask(), reasoning: { effort: 'high' } }), { served: 'https://api.x.ai/v1/chat/completions' });
  for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
    assert.deepEqual(await respond({ ...ask(PDF), reasoning: { effort } }), { served: 'https://api.x.ai/v1/responses' });
  }
  const refused = await respond({ ...ask(PDF), reasoning: { effort: 'none' } });
  assert.ok('refused' in refused, JSON.stringify(refused));
  assert.match(refused.refused, /reasoning\.effort/u);
});

it('refuses a request whose capability route reaches only an excluded provider, and leaves other requests served', async () => {
  const source = validateCompiledProviderConfiguration(compileTestWithGroups());
  const { compiled } = engine();
  const providersServing = (request: CanonicalResponseRequest) => {
    const target = compiled.resolve(ADDRESS, request);
    assert.ok(target instanceof CompiledPublicGroup);
    return [...new Set(target.group.deploymentIds.map((id) => source.deployments.find((deployment) => deployment.deploymentId === id)!.providerId))];
  };
  const routed = providersServing(ask(PDF));
  const excluded = engine(routed);
  // A dispatch would fail at the offline boundary instead, so this refusal is pre-dispatch.
  const context = { ownerKey: 'test-owner', excludedProviders: routed };
  await assert.rejects(() => excluded.compiled.respond(ADDRESS, ask(PDF), context), CompiledProviderExcludedError);
  await assert.rejects(async () => {
    for await (const _event of excluded.compiled.stream(ADDRESS, { ...ask(PDF), stream: true }, context)) { /* drain */ }
  }, CompiledProviderExcludedError);
  await assert.rejects(() => excluded.compiled.countTokens(ADDRESS, ask(PDF), context), CompiledProviderExcludedError);
  // The Chat route stays served only when another provider serves it.
  if (providersServing(ask()).every((providerId) => routed.includes(providerId))) {
    await assert.rejects(() => excluded.compiled.respond(ADDRESS, ask(), context), CompiledProviderExcludedError);
  } else assert.deepEqual(await excluded.respond(ask()), { served: 'https://api.x.ai/v1/chat/completions' });
  const unrelated = engine(['fixture-unserved-provider']);
  assert.deepEqual(await unrelated.respond(ask(PDF)), { served: 'https://api.x.ai/v1/responses' });
});

it('a handle from another configuration cannot reach its capability route', async () => {
  let dispatched = false;
  const configuration = (edit?: Parameters<typeof compileTestWithGroups>[0]) => CompiledGroupConfiguration.compile(validateCompiledProviderConfiguration(compileTestWithGroups(edit)), {
    ...testCatalogueRegistries(testCatalogue()),
    modelMetadata: testCatalogueModelMetadata(testCatalogue()),
    validator: { validate: validateCompiledProviderConfiguration },
  }, { authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(), now: () => 1_000, randomUuid: () => 'capability-route-test',
    fetchImpl: async () => { dispatched = true; throw new Error('offline dispatch boundary'); },
  });
  const stale = configuration().resolve(ADDRESS);
  // The Chat Group is disabled in the replacement; the Group it routes files to is not.
  const replaced = configuration((groups) => withXaiFileRoute(groups).map((group) => (group.groupId === XAI_CHAT_GROUP ? { ...group, enabled: false, discovery: { ...group.discovery, listed: false } } : group)));
  const context = { ownerKey: 'test-owner', signal: new AbortController().signal };
  await assert.rejects(replaced.respond(stale, ask(PDF), context), /execution requires a Group admitted by this compiled configuration/u);
  await assert.rejects(replaced.countTokens(stale, ask(PDF), context), /execution requires a Group admitted by this compiled configuration/u);
  assert.equal(dispatched, false);
});

it('uses the ready transport for a named model and lists the model when only its second transport is ready', async () => {
  const primary = engine(undefined, () => true);
  assert.deepEqual(await primary.respond(ask()), { served: 'https://api.x.ai/v1/chat/completions' });
  const second = engine(undefined, (id) => id.startsWith('xai-responses--'));
  assert.equal(second.compiled.all().find((row) => row.groupId === XAI_CHAT_GROUP)?.available, true);
  assert.deepEqual(await second.respond(ask()), { served: 'https://api.x.ai/v1/responses' });
  assert.deepEqual(await second.stream(ask()), { served: 'https://api.x.ai/v1/responses' });
  const disabled = engine(undefined, () => false);
  assert.equal(disabled.compiled.all().find((row) => row.groupId === XAI_CHAT_GROUP)?.available, false);
  assert.ok('refused' in await disabled.respond(ask()));
});
