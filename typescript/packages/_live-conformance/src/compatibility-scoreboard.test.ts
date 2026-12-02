import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';

import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createPostSdkArtifactRichRepresentativesV2 } from './post-sdk/artifact-representatives-v2.js';

import {
  assertTrustedGatewayCaptureProjectionsV2,
  assertTrustedProjection,
  createCompatibilityScoreboard,
  createExtraGatewayCapture,
  gatewayRunnerResultsFromVitestJson,
  mapGatewayRunnerEvidence,
  NODE_GATEWAY_RUNNER,
  isPublicCapturedEvidence,
  projectGatewayEvidence,
  parseDerivedRichGatewayTitles,
  parseTopLevelRunnerResults,
  type GatewayRunnerResult,
  type GatewayArtifactRunnerCell,
  type ScoreboardEvidence,
  type ScoreboardSource,
} from './compatibility-scoreboard.js';

const source: ScoreboardSource = {
  revision: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  reviewedSourceDigest: COMPILED_PROVIDER_CONFIGURATION.revisionInputs.reviewedSourceDigest,
  compiledConfigurationRevision: COMPILED_PROVIDER_CONFIGURATION.revision,
  compiledConfigurationDigest: COMPILED_PROVIDER_CONFIGURATION.contentDigest,
};

test('every trusted gateway capture projection matches current compiled authority', () => {
  assert.doesNotThrow(() => assertTrustedGatewayCaptureProjectionsV2());
  const extra = createExtraGatewayCapture({
    runtime: 'docker', label: 'synthetic capture', runnerId: 'synthetic.runner',
    project: 'synthetic', testFiles: ['unused.ts'], testTitlePrefix: 'synthetic ', testTitleSuffix: '',
    toolRoundtripTitle: 'synthetic roundtrip', preparation: [], timeoutMs: 1,
  });
  const forged: ScoreboardEvidence = {
    evidenceId: 'forged.capture', source, dialect: 'openai.chat-completions',
    providerFamily: 'openai', modelId: 'not-captured', feature: 'tools',
    runtime: 'docker', kind: 'offline', result: 'passed', runnerId: 'synthetic.runner',
  };
  assert.throws(() => extra.createCompatibilityScoreboard({ source, compiled: COMPILED_PROVIDER_CONFIGURATION, evidence: [forged] }), /trusted runner capture/);
});

test('trusted gateway capture distinguishes canonical identity from public selectors and wire names', () => {
  const authority = testCatalogue();
  const { group, deployments: [deployment] } = selectGroup(authority,
    traits.onClientDialect('openai.chat-completions'), traits.onProvider('openai'),
    { label: 'distinct canonical, public and wire identities', test: (view) => view.deployments.every((entry) =>
      entry.modelId !== entry.upstreamModelId && entry.modelId !== view.group.publicModelId) });
  assert.ok(deployment);
  const expected = { ...deployment, groupId: group.groupId,
    ...group.projectionContract };
  assert.doesNotThrow(() => assertTrustedProjection(authority.compiled, expected));
  assert.notEqual(deployment.modelId, deployment.upstreamModelId);
  assert.notEqual(deployment.modelId, group.publicModelId);
  const otherDeployment = authority.compiled.deployments.find((entry) => entry.modelId !== deployment.modelId)!;
  for (const edit of [
    { modelId: deployment.upstreamModelId },
    { modelId: group.publicModelId },
    { modelId: 'aa-release:wrong' },
    { modelId: otherDeployment.modelId },
    { upstreamModelId: 'wrong-wire-model' },
    { modelId: otherDeployment.modelId, upstreamModelId: otherDeployment.upstreamModelId },
  ]) {
    assert.throws(() => assertTrustedProjection({
      ...authority.compiled,
      deployments: authority.compiled.deployments.map((entry) => entry === deployment ? { ...entry, ...edit } : entry),
    }, expected), /trusted projection .* does not match compiled authority/u);
  }
});

test('scoreboard refuses unauthorised green evidence and rejects source/config mismatches', () => {
  const openAiModel = createCompatibilityScoreboard({ source, compiled: COMPILED_PROVIDER_CONFIGURATION }).cells.find((cell) => cell.providerFamily === 'openai')!.catalogueModelId;
  const stale: ScoreboardEvidence = {
    evidenceId: 'offline.gateway.capture.v1', source: { ...source, revision: 'different' },
    dialect: 'openai.chat-completions', providerFamily: 'openai', modelId: openAiModel,
    feature: 'text', runtime: 'node', kind: 'offline', result: 'unrun', runnerId: 'gateway-matrix',
  };
  const staleBoard = createCompatibilityScoreboard({ source, compiled: COMPILED_PROVIDER_CONFIGURATION, evidence: [stale] });
  assert.equal(staleBoard.cells.find((cell) => cell.dialect === stale.dialect && cell.catalogueModelId === stale.modelId && cell.feature === stale.feature)?.offline, 'stale');
  assert.throws(() => createCompatibilityScoreboard({ source, compiled: COMPILED_PROVIDER_CONFIGURATION, evidence: [{ ...stale, source, result: 'passed' }] }), /trusted runner capture/);
  assert.throws(() => createCompatibilityScoreboard({ source: { ...source, compiledConfigurationDigest: 'sha256:wrong' }, compiled: COMPILED_PROVIDER_CONFIGURATION }), /does not match/);
});

test('neutral evidence projection never grants public capture provenance, including frozen copies', () => {
  const authority = testCatalogue();
  const compiled = authority.compiled;
  const fixtureSource: ScoreboardSource = {
    revision: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    reviewedSourceDigest: compiled.revisionInputs.reviewedSourceDigest,
    compiledConfigurationRevision: compiled.revision,
    compiledConfigurationDigest: compiled.contentDigest,
  };
  const { group, deployments: [deployment] } = selectGroup(authority,
    traits.onClientDialect('openai.chat-completions'), traits.onProvider('openai'));
  assert.ok(deployment);
  const cell: GatewayArtifactRunnerCell = {
    ...deployment,
    groupId: group.groupId,
    ...group.projectionContract,
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'openai', feature: 'tools' },
    additionalFeatures: ['multiturn'],
  };
  const id = 'openai-chat-to-anthropic-messages-tool-roundtrip';
  const records = projectGatewayEvidence(fixtureSource, 'node', 'post-sdk-gateway-artifacts.v1', [cell], [id], new Set([id]));
  assert.ok(records.length > 0);
  for (const record of [...records, ...records.map((entry) => Object.freeze({ ...entry }))]) {
    assert.equal(isPublicCapturedEvidence(record), false);
    assert.throws(() => createCompatibilityScoreboard({ source: fixtureSource, compiled, evidence: [record] }), /trusted runner capture/);
  }
  assert.equal(isPublicCapturedEvidence(null), false);
  assert.equal(isPublicCapturedEvidence(undefined), false);
});

// A reported test: its suite titles and its own, and its Vitest status.
const result = (path: readonly string[], status = 'passed'): GatewayRunnerResult => ({ path, status });

test('top-level gateway TAP parser rejects skipped, failed, duplicate, and missing required cases', () => {
  const prefix = 'built Docker gateway executes ';
  const suffix = ' through its one sealed final SDK fetch';
  const ids = ['alpha', 'beta'];
  const entry = (id: string, status = 'passed') => result([`${prefix}${id}${suffix}`], status);
  const valid = [entry('alpha'), entry('beta')];
  assert.deepEqual([...parseTopLevelRunnerResults(valid, prefix, suffix, ids)], ids);
  assert.throws(() => parseTopLevelRunnerResults([entry('alpha', 'skipped'), entry('beta')], prefix, suffix, ids), /failed mapped tests/);
  assert.throws(() => parseTopLevelRunnerResults([entry('alpha'), entry('beta', 'todo')], prefix, suffix, ids), /failed mapped tests/);
  assert.throws(() => parseTopLevelRunnerResults([entry('alpha'), entry('alpha')], prefix, suffix, ids), /failed mapped tests/);
  assert.throws(() => parseTopLevelRunnerResults([entry('alpha', 'failed')], prefix, suffix, ids), /failed mapped tests/);
  assert.throws(() => parseTopLevelRunnerResults([result(['another suite', `${prefix}alpha${suffix}`]), entry('beta')], prefix, suffix, ids), /did not report required/);
  assert.throws(() => parseTopLevelRunnerResults([...valid, entry('forged')], prefix, suffix, ids, true), /unexpected forged/);
  assert.throws(() => parseTopLevelRunnerResults(valid, prefix, suffix, ['alpha', 'alpha']), /must be unique/);
});

test('rich gateway capture requires every selected three-turn representative on the exact runtime', () => {
  const ids = createPostSdkArtifactRichRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION).map((cell) => cell.id);
  for (const [runtime, prefix] of [['node', 'built Node CLI'], ['docker', 'built Docker gateway'], ['worker', 'packed Worker']] as const) {
    const entry = (id: string) => result([`${prefix} verifies ${id} across three public turns`]);
    const results = ids.map(entry);
    assert.deepEqual([...parseDerivedRichGatewayTitles(results, runtime, ids)], ids);
    assert.throws(() => parseDerivedRichGatewayTitles(ids.slice(1).map(entry), runtime, ids), /did not report/);
    assert.throws(() => parseDerivedRichGatewayTitles([...results, entry(ids[0]!)], runtime, ids), /failed mapped tests/);
    assert.throws(() => parseDerivedRichGatewayTitles(results.map(({ path, status }) => result(path.map((title) => title.replace('across three public turns', 'across two public turns')), status)), runtime, ids), /did not report/);
    assert.throws(() => parseDerivedRichGatewayTitles(results, runtime === 'node' ? 'docker' : 'node', ids), /did not report/);
  }
});

// The capture's runner moved from one node:test file read through Node's TAP
// reporter to Vitest part files read through Vitest's JSON reporter. For the
// same passing runs the evidence must not change. node-tap-capture-evidence.json
// is what the TAP capture minted from a recorded run of the former single file;
// node-vitest-report.json is a recorded report of the part files (normalized:
// relative names, no timings). See fixtures/compatibility-scoreboard/README.md.
// The TAP runner is retired, so a cell that became representative after it
// has no TAP row: the Vitest report alone is its evidence. Every row the TAP
// capture wrote must still map exactly, in order.
test('a recorded Vitest report of the built Node CLI runner maps to the evidence the TAP capture wrote', () => {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/compatibility-scoreboard/${name}`, import.meta.url), 'utf8');
  const evidence = mapGatewayRunnerEvidence(source, COMPILED_PROVIDER_CONFIGURATION, NODE_GATEWAY_RUNNER,
    gatewayRunnerResultsFromVitestJson(fixture('node-vitest-report.json')));
  const recorded = JSON.parse(fixture('node-tap-capture-evidence.json')) as readonly ScoreboardEvidence[];
  assert.ok(evidence.length > 0);
  assert.ok(evidence.every((entry) => !isPublicCapturedEvidence(entry)), 'a pure mapping mints no captured evidence');
  const captured = new Set(recorded.map((entry) => entry.evidenceId));
  // A Vitest-only row is a whole cell the TAP capture never saw, and it passed.
  // An id is `<runner>:<runtime>:<cell>`, and a rich cell's rows add `:<feature>`.
  const cellOf = (evidenceId: string) => evidenceId.split(':').slice(0, 3).join(':');
  const capturedCells = new Set(recorded.map((entry) => cellOf(entry.evidenceId)));
  const vitestOnly = evidence.filter((entry) => !captured.has(entry.evidenceId));
  assert.deepEqual(vitestOnly.filter((entry) => capturedCells.has(cellOf(entry.evidenceId))).map((entry) => entry.evidenceId), [],
    'a cell the TAP capture saw maps to exactly its recorded rows');
  assert.ok(vitestOnly.every((entry) => entry.result === 'passed' && entry.runtime === 'node'), 'every Vitest-only row is a passing Node row');
  assert.deepEqual(evidence.filter((entry) => captured.has(entry.evidenceId)), recorded.map(({ source: capturedSource, ...entry }) => ({
    ...entry,
    source: {
      ...capturedSource,
      reviewedSourceDigest: source.reviewedSourceDigest,
      compiledConfigurationRevision: source.compiledConfigurationRevision,
      compiledConfigurationDigest: source.compiledConfigurationDigest,
    },
  })));
});
