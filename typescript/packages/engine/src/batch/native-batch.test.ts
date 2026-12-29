import assert from 'node:assert/strict';
import { it } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { sealArtifact } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { createEngine } from '../engine.js';
import { assertNoEngineParts, recordingHost } from '../host-view.fixtures.js';
import { TEST_CANDIDATE_HEADER, testCandidateAuthentication, testStaticAuthentication, type TestCredentialLog } from '../compiled-authentication.fixtures.js';
import type { CompiledAuthenticationResolver } from '../bindings/compiled-bindings.js';
import { classifyBatchFailure } from './batch-jobs.js';
import { requestsBatchSearch } from './native-batch.js';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import { ProviderPinError } from '../groups/provider-pin.js';
import { reviewedValidator } from '../compiled-validator.fixtures.js';
import { DialectRoutePlan, DialectRouteTable } from '../serving/dialect-bindings.js';
import { openAiChatDialectBinding } from '../serving/standard-bindings.js';

const catalogue = testCatalogue();
const fixtureBinding = (model: string, clientDialectId = 'openai.chat-completions') => {
  const group = catalogue.compiled.deploymentGroups.find((entry) =>
    entry.publicModelId === model && entry.clientDialectId === clientDialectId);
  assert.ok(group);
  const deployment = catalogue.compiled.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0]);
  assert.ok(deployment);
  return { group, deployment };
};
const first = fixtureBinding('fixture/fixture-openai-chat-none-tools');
const second = fixtureBinding('fixture/fixture-openai-responses-native');
const responses = fixtureBinding('fixture/fixture-openai-responses-native', 'openai.responses');
const modelGroup = catalogue.compiled.modelGroups?.find((group) =>
  group.models.length === 2 && group.models.some((model) => model.modelId === first.deployment.modelId)
  && group.models.some((model) => model.modelId === second.deployment.modelId));
assert.ok(modelGroup);

const address = {
  tenantId: catalogue.compiled.tenantId,
  clientDialectId: first.group.clientDialectId,
  publicModelId: first.group.publicModelId,
};
const aggregateAddress = { ...address, publicModelId: modelGroup.publicModelId };
const submission = {
  operation: 'chat.completions',
  items: [
    { customId: 'first', body: { model: 'caller-attempted-model', messages: [{ role: 'user', content: 'Hello' }] } },
    { customId: 'second', body: { messages: [{ role: 'user', content: 'Goodbye' }] } },
  ],
} as const;

type Status = NonNullable<(typeof catalogue.compiled.deployments)[number]['nativeBatch']>['status'];

function compiled(firstStatus?: Status, secondStatus?: Status, wireModelId?: string) {
  const { revision: _revision, contentDigest: _digest, ...body } = catalogue.compiled;
  return sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    deployments: body.deployments.map((deployment) => {
      const status = deployment.deploymentId === first.deployment.deploymentId ? firstStatus
        : deployment.deploymentId === second.deployment.deploymentId || deployment.deploymentId === responses.deployment.deploymentId ? secondStatus
          : undefined;
      return status === undefined ? deployment : {
        ...deployment,
        ...(deployment.deploymentId === first.deployment.deploymentId && wireModelId !== undefined ? { wireModelId } : {}),
        nativeBatch: { status, sourceUrls: ['https://evidence.invalid/batch'] },
      };
    }),
  });
}

function harness(input: ReturnType<typeof compiled>, fetchImpl: typeof fetch, unavailableDeploymentId?: string, authentication?: CompiledAuthenticationResolver) {
  const authorizedDeployments: string[] = [];
  const readinessChecks: string[] = [];
  const engine = createEngine({
    mode: 'compiled',
    compiled: {
      input,
      composition: {
        ...testCatalogueRegistries(catalogue),
        modelMetadata: testCatalogueModelMetadata(catalogue),
        validator: reviewedValidator,
      },
      ports: {
        authentication: authentication ?? testStaticAuthentication((identity) => {
          authorizedDeployments.push(identity.deployment.deploymentId);
          return () => 'fixture-key';
        }, (identity) => {
          readinessChecks.push(identity.deployment.deploymentId);
          return identity.deployment.deploymentId !== unavailableDeploymentId;
        }),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl,
      },
    },
  });
  return { engine, authorizedDeployments, readinessChecks };
}

it('discovers reviewed Batch authority and local readiness without resolving credentials or dispatching', () => {
  for (const status of ['supported', 'unsupported', 'unverified', undefined] as const) {
    const { engine, authorizedDeployments } = harness(compiled(status), async () => assert.fail('discovery must not dispatch'));
    const row = engine.all().find((row) => row.groupId === first.group.groupId);
    assert.ok(row);
    const expectedStatus = status ?? 'unverified';
    assert.deepEqual(row.nativeBatch, [{ operation: 'chat.completions', status: expectedStatus, available: expectedStatus === 'supported',
      ...(expectedStatus === 'supported' ? {} : { unavailableReason: expectedStatus }) }]);
    assert.deepEqual(authorizedDeployments, []);
    const plan = new DialectRoutePlan(engine, new DialectRouteTable([openAiChatDialectBinding()]));
    assert.deepEqual(plan.discovery().find((entry) => entry.groupId === first.group.groupId)?.nativeBatch, row.nativeBatch);
  }
});

it('distinguishes credential and wire readiness from supported Batch authority', () => {
  const missingCredentials = harness(compiled('supported'), async () => assert.fail('discovery must not dispatch'), first.deployment.deploymentId);
  assert.deepEqual(missingCredentials.engine.all().find((row) => row.groupId === first.group.groupId)?.nativeBatch,
    [{ operation: 'chat.completions', status: 'supported', available: false, unavailableReason: 'credentials-unavailable' }]);
  assert.deepEqual(missingCredentials.authorizedDeployments, []);
  const incompatible = harness(compiled('supported', undefined, 'fixture-batch-wire'), async () => assert.fail('discovery must not dispatch'));
  assert.equal(incompatible.engine.all().find((row) => row.groupId === first.group.groupId)?.nativeBatch?.[0]?.unavailableReason, 'wire-binding-unavailable');
});


for (const selection of ['all', 'selected'] as const) it(`discovers ${selection}-provider routers without request credential listings`, () => {
  const { revision: _revision, contentDigest: _digest, ...body } = compiled('supported', 'supported');
  const input = sealArtifact('compiled-provider-configuration.v1', { ...body,
    modelGroups: body.modelGroups!.map((group) => ({ ...group,
      ...(selection === 'selected' ? { providers: [first.deployment.providerId] } : {}),
      models: group.models.map((member) => ({ ...member, providers: member.modelId === first.deployment.modelId ? [first.deployment.providerId] : [] })),
    })),
  });
  const readinessChecks: string[] = [];
  let listings = 0;
  const authentication: CompiledAuthenticationResolver = {
    ...testStaticAuthentication(() => assert.fail('discovery must not resolve credentials'), ({ deployment }) => {
      readinessChecks.push(deployment.deploymentId);
      return true;
    }),
    candidates: () => { listings++; assert.fail('inventory has no request workspace for credential listings'); },
  };
  const { engine } = harness(input, async () => assert.fail('discovery must not dispatch'), undefined, authentication);
  const row = engine.modelGroups().find((row) => row.publicModelId === aggregateAddress.publicModelId && row.clientDialectId === aggregateAddress.clientDialectId);
  assert.ok(row?.available);
  assert.ok(row.nativeBatch?.some((batch) => batch.available));
  const permittedIds = new Set(input.deployments.filter((deployment) => deployment.modelId === first.deployment.modelId
    && deployment.providerId === first.deployment.providerId).map((deployment) => deployment.deploymentId));
  assert.ok(readinessChecks.length > 0);
  assert.ok(readinessChecks.every((id) => permittedIds.has(id)), 'denied members never reach credential readiness probes');
  assert.equal(listings, 0);
});

for (const limit of ['router-empty', 'member-empty', 'disjoint'] as const) it(`does not probe denied providers during ModelGroup discovery (${limit})`, () => {
  const { revision: _revision, contentDigest: _digest, ...body } = compiled('supported', 'supported');
  const input = sealArtifact('compiled-provider-configuration.v1', { ...body, modelGroups: body.modelGroups!.map((group) => ({ ...group,
    ...(limit === 'router-empty' ? { providers: [] } : limit === 'disjoint' ? { providers: ['openai'] } : {}),
    models: group.models.map((member) => ({ ...member,
      ...(limit === 'member-empty' ? { providers: [] } : limit === 'disjoint' ? { providers: ['fixture-beta'] } : {}),
    })),
  })) });
  const { engine, readinessChecks, authorizedDeployments } = harness(input, async () => assert.fail('discovery must not dispatch'));
  const rows = engine.modelGroups();
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => !row.available));
  assert.ok(rows.every((row) => !row.nativeBatch?.some((batch) => batch.available)));
  assert.deepEqual(readinessChecks, []);
  assert.deepEqual(authorizedDeployments, []);
});





it('refuses a Batch submission whose order names no provider here, and passes over an ordered provider that cannot run it', async () => {
  const paths: string[] = [];
  const { engine, authorizedDeployments, readinessChecks } = harness(compiled('supported', 'supported'), async (input, init) => {
    const request = new Request(input, init);
    const path = `${request.method} ${new URL(request.url).pathname}`;
    paths.push(path);
    switch (path) {
      case 'POST /v1/files': return Response.json({ id: 'input-file' });
      case 'POST /v1/batches': return Response.json({ id: 'job-fixture', status: 'validating' });
      default: return assert.fail(`Unexpected provider request ${path}`);
    }
  });
  await assert.rejects(() => engine.submitBatch(address, submission, { providerOrder: ['fixture-nowhere'] }),
    (error: unknown) => error instanceof ProviderPinError && error.param === 'x-tokedex-provider-order');
  assert.deepEqual([readinessChecks, authorizedDeployments, paths], [[], [], []], 'refused before any probe, read or call');
  // A provider here that this model's Group does not run is only a preference: the Group's own deployment takes the job.
  const elsewhere = catalogue.compiled.deployments.find((deployment) => deployment.providerId !== first.deployment.providerId)!.providerId;
  const localTool = { type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } };
  const job = await engine.submitBatch(address, {
    ...submission, items: submission.items.map((item) => ({ ...item, body: { ...item.body, tools: [localTool] } })),
  }, { providerOrder: [elsewhere, first.deployment.providerId] });
  assert.equal(job.deploymentId, first.deployment.deploymentId);
});

it('refuses missing, unsupported, unverified, aliased and wrong-operation deployments before authorization', async () => {
  let dispatches = 0;
  const { engine, authorizedDeployments } = harness(compiled(), async () => {
    dispatches += 1;
    throw new Error('Unexpected provider request');
  });
  for (const status of [undefined, 'unsupported', 'unverified'] as const) {
    engine.replace(compiled(status, 'supported'));
    await assert.rejects(() => engine.submitBatch(address, submission), /batch/iu, String(status));
  }

  engine.replace(compiled('supported', undefined, 'fixture-unreviewed-wire-model'));
  await assert.rejects(() => engine.submitBatch(address, submission), /batch/iu);

  engine.replace(compiled('supported'));
  await assert.rejects(() => engine.submitBatch(address, {
    operation: 'responses', items: [{ customId: 'wrong-operation', body: { input: 'Hello' } }],
  }), /batch/iu);
  await assert.rejects(() => engine.submitBatch(address, {
    ...submission, items: [{ customId: 'fallback', body: { messages: [], fallbacks: [{ model: 'other' }] } }],
  }), /fallback|batch/iu);

  assert.deepEqual(authorizedDeployments, []);
  assert.equal(dispatches, 0);
});

it('rejects the entire native batch when any item needs hosted search, before readiness, signing or submission', async () => {
  const { engine, readinessChecks, authorizedDeployments } = harness(compiled('supported'), async () => assert.fail('no batch may start'));
  for (const [operation, body] of [
    ['chat.completions', { web_search_options: {} }],
    ['responses', { tools: [{ type: 'web_search', external_web_access: false }], tool_choice: 'none' }],
    ['responses', { tool_choice: { type: 'allowed_tools', tools: [{ type: 'web_search_preview' }] } }],
    ['responses', { input: [{ type: 'web_search_call' }] }],
    ['responses', { input: [{ type: 'additional_tools', tools: [{ type: 'web_search' }] }] }],
    ['responses', { instructions: [{ type: 'web_search_call' }] }],
    ['responses', { instructions: [{ type: 'tool_search_output', tools: [{ type: 'web_search' }] }] }],
    ['messages', { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
    ['messages', { messages: [{ role: 'assistant', content: [{ type: 'server_tool_use', name: 'web_search' }] }] }],
    ['messages', { messages: [{ role: 'assistant', content: [{ type: 'web_search_tool_result', tool_use_id: 'search', content: [] }] }] }],
    ['generateContent', { tools: [{ googleSearch: {} }] }],
  ] as const) {
    await assert.rejects(() => engine.submitBatch(address, {
      operation, items: [submission.items[0], { customId: 'second', body }],
    }), (error: unknown) => {
      assert.ok(error instanceof CompiledGroupError && error.publicReason === 'web-search-unsupported');
      assert.deepEqual(classifyBatchFailure(error, true), { status: 422, code: 'unsupported', message: 'This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.' });
      return true;
    });
  }
  assert.deepEqual([readinessChecks, authorizedDeployments], [[], []]);
});

const searchTools = [{ type: 'web_search', external_web_access: false }];
const namespace = { type: 'namespace', name: 'research', config: { tools: searchTools } };
for (const [carrier, declarations] of [
  ['namespace config', { tools: [namespace] }],
  ['tool search members', { tools: [{ type: 'tool_search', tools: [namespace] }] }],
  ['deferred config', { tools: [{ type: 'deferred', config: { tools: [namespace] } }] }],
  ['allowed tools config', { tool_choice: { type: 'allowed_tools', config: { tools: searchTools } } }],
  ['additional tools', { input: [{ type: 'additional_tools', tools: [namespace] }] }],
  ['direct members alongside config', { tools: [{ ...namespace, tools: searchTools, config: { tools: [] } }] }],
] as const) {
  it(`refuses hosted search in a Responses batch (${carrier}) before choosing a provider`, async () => {
    let dispatches = 0;
    const { engine, readinessChecks, authorizedDeployments } = harness(compiled(undefined, 'supported'), async () => {
      dispatches++;
      assert.fail('no upload');
    });
    const { clientDialectId, publicModelId } = responses.group;
    await assert.rejects(() => engine.submitBatch({ ...address, clientDialectId, publicModelId }, {
      operation: 'responses',
      items: [
        { customId: 'plain', body: { input: 'Hello' } },
        { customId: 'search', body: { input: 'Check', ...declarations } },
      ],
    }), (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'web-search-unsupported');
    assert.deepEqual([readinessChecks, authorizedDeployments], [[], []]);
    assert.equal(dispatches, 0);
  });
}

it('keeps client functions and their schemas out of hosted search detection in batch namespaces', () => {
  const clientTool = { type: 'function', name: 'web_search', parameters: { examples: [{ type: 'web_search' }] } };
  const local = { type: 'namespace', name: 'local', config: { tools: [clientTool] } };
  assert.equal(requestsBatchSearch({ customId: 'local', body: { tools: [local] } }), false);
  assert.equal(requestsBatchSearch({ customId: 'lookup', body: {
    tools: [{ type: 'tool_search' }, { type: 'deferred', config: { tools: [local] } }],
  } }), false);
});

for (const [shape, conversation] of [['string', 'conv_fixture'], ['object', { id: 'conv_fixture' }]] as const) {
  it(`refuses a Responses conversation override (${shape}) before authorization or dispatch`, async () => {
    let dispatches = 0;
    const { engine, authorizedDeployments, readinessChecks } = harness(compiled(undefined, 'supported'), async () => {
      dispatches += 1;
      return Response.json({ id: 'fixture-resource' });
    });
    await assert.rejects(() => engine.submitBatch({
      tenantId: catalogue.compiled.tenantId,
      clientDialectId: responses.group.clientDialectId,
      publicModelId: responses.group.publicModelId,
    }, {
      operation: 'responses',
      items: [{ customId: 'uses-conversation', body: { input: 'Hello', conversation } }],
    }), /independent non-streaming requests/u);
    assert.deepEqual(readinessChecks, []);
    assert.deepEqual(authorizedDeployments, []);
    assert.equal(dispatches, 0);
  });
}

it('refuses redirects and never retries an ambiguous native job submission', async () => {
  for (const status of [307, 503]) {
    const paths: string[] = [];
    const { engine } = harness(compiled('supported', 'supported'), async (input, init) => {
      const request = new Request(input, init);
      paths.push(new URL(request.url).pathname);
      if (paths.length === 1) return Response.json({ id: 'input-file' });
      assert.equal(request.redirect, 'manual');
      return new Response(null, { status, headers: { location: 'https://untrusted.invalid/job' } });
    });
    await assert.rejects(() => engine.submitBatch(aggregateAddress, submission), new RegExp(String(status), 'u'));
    assert.deepEqual(paths, ['/v1/files', '/v1/batches']);
  }
});

it('refuses a job where the call lists no enabled key, and never signs it with the unscoped credential', async () => {
  for (const keys of [[], [{ candidateId: 'off', enabled: false }]]) {
    const log: TestCredentialLog = { listed: [], signed: [] };
    // The fixture's unscoped `resolve` throws, so a job signed that way fails differently.
    const { engine } = harness(compiled('supported'), async () => assert.fail('nothing is dispatched'), undefined, testCandidateAuthentication(() => ({ keys }), log));
    await assert.rejects(() => engine.submitBatch(address, submission), /no available deployment supports Native Batch/u);
    assert.deepEqual(log.listed.map(({ deploymentId }) => deploymentId), [first.deployment.deploymentId]);
    assert.deepEqual(log.signed, []);
  }
});

it('signs a job with the one key its call lists, and refuses a deployment whose slot is pooled before any authorization', async () => {
  const log: TestCredentialLog = { listed: [], signed: [] };
  const slot = { pooled: false };
  const signedBy: (string | null)[] = [];
  const { engine } = harness(compiled('supported'), async (input, init) => {
    const request = new Request(input, init);
    signedBy.push(request.headers.get(TEST_CANDIDATE_HEADER));
    switch (`${request.method} ${new URL(request.url).pathname}`) {
      case 'POST /v1/files': return Response.json({ id: 'input-file' });
      case 'POST /v1/batches': return Response.json({ id: 'job-fixture', status: 'validating' });
      case 'GET /v1/batches/job-fixture': return Response.json({ id: 'job-fixture', status: 'in_progress' });
      default: return assert.fail('Unexpected provider request');
    }
  }, undefined, testCandidateAuthentication((_identity, scope) => ({ pooled: slot.pooled, keys: [{ candidateId: `key-of-${scope}` }] }), log));

  const job = await engine.submitBatch(address, submission, { credentialScope: 'batch-scope' });
  assert.equal(job.deploymentId, first.deployment.deploymentId);
  assert.deepEqual(signedBy, ['key-of-batch-scope', 'key-of-batch-scope']);
  assert.deepEqual(log.listed, [{ deploymentId: first.deployment.deploymentId, credentialScope: 'batch-scope' }]);
  const reopened = await engine.reopenBatch(job.locator, { credentialScope: 'batch-scope' });
  assert.equal((await reopened.retrieve()).status, 'in_progress');
  assert.equal(signedBy.length, 3);

  // A second key in the slot, in any state: nothing says which key a job belongs to.
  slot.pooled = true;
  const signatures = log.signed.length;
  await assert.rejects(() => engine.submitBatch(address, submission, { credentialScope: 'batch-scope' }), /pooled deployment/u);
  await assert.rejects(() => engine.reopenBatch(job.locator, { credentialScope: 'batch-scope' }), /Native Batch job is unavailable/u);
  assert.equal(log.signed.length, signatures);
  assert.equal(signedBy.length, 3);
});

it('hands a batch host none of the engine\'s working parts', async () => {
  const { received, watch } = recordingHost();
  const host = watch({
    authentication: testStaticAuthentication(() => () => 'fixture-key'),
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      const { method, url } = new Request(input, init);
      if (new URL(url).pathname === '/v1/files') return Response.json({ id: 'input-file' });
      return Response.json({ id: 'job-fixture', status: method === 'POST' ? 'validating' : 'in_progress' });
    },
    onBatchDispatch: () => undefined,
  });
  const { engine } = harness(compiled('supported'), host.fetchImpl, undefined, host.authentication);
  const context = { onBatchDispatch: host.onBatchDispatch };
  const job = await engine.submitBatch(address, submission, context);
  const reopened = await engine.reopenBatch(job.locator, context);
  received.push(job, reopened, await reopened.retrieve(), engine);
  assertNoEngineParts(received);
});
