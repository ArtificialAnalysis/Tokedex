import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { contentDigest } from '@tokedex/provider-configuration';
import { implementationClosureDigest } from '../framework/implementation-closure.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { createPostSdkAnthropicHistoryDiagnosticManifestV2, POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 } from './history-diagnostic-manifest-v2.js';
import { postSdkEvidenceDestinationIdV2, parsePostSdkHistoryDiagnosticLiveAuthorityV2, runPostSdkHistoryDiagnosticLiveWithDependenciesV2 } from './live-run-v2.js';

async function authority(directory: string) {
  const root = new URL('../../../../../package.json', import.meta.url); const repo = new URL('.', root);
  const records = await Promise.all(POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.map(async repoRelativePath => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repo), 'utf8') })));
  const closure = implementationClosureDigest(records.map(record => ({ repoRelativePath: record.repoRelativePath, contentDigest: contentDigest('live-conformance-implementation-source.v1', record) })));
  const plan = planScenarios(createPostSdkAnthropicHistoryDiagnosticManifestV2({ compiled: COMPILED_PROVIDER_CONFIGURATION, reviewId: 'review.post-sdk.anthropic.history-diagnostic.buffered.v2', implementationClosureDigest: closure }), COMPILED_PROVIDER_CONFIGURATION);
  const digest = `sha256:${'a'.repeat(64)}`;
  return parsePostSdkHistoryDiagnosticLiveAuthorityV2(name => ({
    AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_LIVE_RUN: 'post-sdk.anthropic.history-diagnostic.buffered.v2', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_AUTHORIZATION_ID: 'authorization.history.diagnostic', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_RUN_ID: 'run.history.diagnostic', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_EVIDENCE_ID: 'evidence.history.diagnostic', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_EVIDENCE_DESTINATION_ID: postSdkEvidenceDestinationIdV2(directory), AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_EVIDENCE_DIRECTORY: directory, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_BUDGET_ID: 'budget.history.diagnostic', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_REVIEWED_SOURCE_DIGEST: plan.source.reviewedSourceDigest, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_COMPILED_CONFIGURATION_REVISION: plan.source.compiledConfigurationRevision, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_COMPILED_CONFIGURATION_DIGEST: plan.source.compiledConfigurationDigest, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_MANIFEST_DIGEST: plan.manifestDigest, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_SCENARIO_CONTRACT_REGISTRY_DIGEST: plan.scenarioContractRegistryDigest, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_PLAN_DIGEST: plan.planDigest, AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_SOURCE_REPOSITORY_ID: 'ArtificialAnalysis/aa-router', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_SOURCE_OBJECT_FORMAT: 'sha1', AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_SOURCE_COMMIT_OID: 'b'.repeat(40), AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_SOURCE_TREE_OID: 'c'.repeat(40),
  })[name] ?? (name.includes('DIGEST') ? digest : undefined));
}

test('history diagnostic closure changes for every sealed source', async () => {
  const root = new URL('../../../../../package.json', import.meta.url); const repo = new URL('.', root);
  const records = await Promise.all(POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.map(async repoRelativePath => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repo), 'utf8') })));
  const digest = (items: readonly typeof records[number][]) => implementationClosureDigest(items.map(record => ({ repoRelativePath: record.repoRelativePath, contentDigest: contentDigest('live-conformance-implementation-source.v1', record) })));
  const sealed = digest(records);
  for (const [index, record] of records.entries()) { const mutated = [...records]; mutated[index] = { ...record, sourceText: `${record.sourceText}\n// mutation` }; assert.notEqual(digest(mutated), sealed, record.repoRelativePath); }
});

test('history diagnostic sealed fake outcomes persist closed receipts', async () => {
  for (const [body, reason, counts] of [[{ content: [{ type: 'text', text: 'alpha' }] }, 'diagnostic-observed', [1, 1, 1]], [{ content: [{ type: 'text', text: 'beta' }] }, 'history-text-mismatch', [1, 1, 1]],
    [{ content: [{ type: 'text', text: ' \n ' }], stop_reason: 'max_tokens' }, 'history-text-mismatch-length', [1, 1, 1]],
    [{ content: [{ type: 'text', text: ' \n ' }] }, 'history-text-mismatch-empty', [1, 1, 1]],
    [{ content: [{ type: 'text', text: '**ALPHA**' }] }, 'history-text-mismatch-formatting', [1, 1, 1]], [{}, 'provider-return-failed', [1, 1, 1]], [undefined, 'network', [1, 1, 1]], [null, 'missing-credential', [1, 0, 0]]] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-history-diagnostic-'));
    try {
      const sealed = await authority(directory); let reads = 0;
      const run = runPostSdkHistoryDiagnosticLiveWithDependenciesV2({ authority: sealed, dependencies: { verifySource: () => undefined, credential: () => { reads += 1; return body === null ? undefined : 'synthetic'; }, fetch: globalThis.fetch, nativeFetch: async ({ request }) => { assert.equal(request.redirect, 'error'); const native = await request.json() as { model: string; max_tokens: number; messages: unknown[] }; assert.equal(native.model, 'claude-sonnet-5'); assert.equal(native.max_tokens, 1024); assert.equal(native.messages.length, 3); if (body === undefined) throw new Error('network'); return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 }, ...body }); } } });
      if (reason === 'diagnostic-observed') await run; else await assert.rejects(run, new RegExp(reason, 'u'));
      const [file] = await readdir(directory); assert.ok(file); const evidence = JSON.parse(await readFile(join(directory, file), 'utf8')) as { reason: string; reservedCalls: number; attemptedCalls: number; settledCalls: number; diagnostic?: unknown };
      assert.equal(evidence.reason, reason); assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], counts); assert.equal(evidence.diagnostic, undefined); assert.equal(reads, 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('history diagnostic rejects mismatched authority and source before credentials', async () => {
  for (const failure of ['plan', 'source'] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-history-diagnostic-authority-'));
    try {
      const sealed = await authority(directory);
      let credentialReads = 0;
      let nativeCalls = 0;
      await assert.rejects(runPostSdkHistoryDiagnosticLiveWithDependenciesV2({
        authority: failure === 'plan' ? { ...sealed, planDigest: `sha256:${'0'.repeat(64)}` } : sealed,
        dependencies: {
          verifySource: () => { if (failure === 'source') throw new Error('synthetic source mismatch'); },
          credential: () => { credentialReads += 1; return 'synthetic'; },
          fetch: globalThis.fetch,
          nativeFetch: async () => { nativeCalls += 1; return new Response('{}'); },
        },
      }));
      assert.deepEqual([credentialReads, nativeCalls], [0, 0]);
      assert.deepEqual(await readdir(directory), []);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});
