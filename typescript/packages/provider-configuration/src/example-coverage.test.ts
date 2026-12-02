import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import * as z from 'zod';

import { hydrateCompiledSection, type CatalogueRegistries } from './catalogue-file.js';
import {
  ANNOTATED_EXAMPLE,
  annotatedProperties,
  assertAnnotatedPropertyComments,
  readAnnotatedExampleText,
  digestsInComments,
  quotesDigest,
  ANNOTATED_SECTIONS,
  collectSchemaPaths,
  collectValuePaths,
  describePaths,
  fieldGuidePathRows,
  fieldGuideSection,
  readAnnotatedExample,
  readExcerptedCatalogueFile,
  readFieldGuide,
  readGenerated,
  readStoredSection,
  sectionOf,
  type AnnotatedSection,
} from './example-coverage.fixtures.js';
import { repeatedJsonKeys } from './json-keys.js';
import { exampleValueMismatches, illustrationExemptions, OPERATOR_ILLUSTRATION_MODEL_GROUP_IDS } from './example-fidelity.fixtures.js';
import {
  compileProviderConfiguration,
  sealArtifact,
  type TenantConfiguration,
  type CompiledProviderConfiguration,
  assertArtifactDigest,
  assertSecretFreeArtifact,
  type JsonValue,
} from './index.js';


/** What the generated file stores, plus, for the compiled section, the hydrated document readers get. */
const generatedPaths = (artifact: AnnotatedSection): Set<string> => {
  const paths = collectValuePaths(readStoredSection(artifact.section), '', new Set(), z.toJSONSchema(artifact.schema));
  if (artifact.hydratedSchema !== undefined) collectValuePaths(readGenerated(artifact.generated), '', paths, z.toJSONSchema(artifact.hydratedSchema));
  return paths;
};


test('every generated catalogue field reaches its annotated section and the field guide', () => {
  const guide = readFieldGuide();
  const example = readAnnotatedExample();
  for (const artifact of ANNOTATED_SECTIONS) {
    const stored = collectValuePaths(readStoredSection(artifact.section), '', new Set(), z.toJSONSchema(artifact.schema));
    const shown = collectValuePaths(sectionOf(example, artifact.section), '', new Set(), z.toJSONSchema(artifact.schema));
    const missingFromExample = [...stored].filter((path) => !shown.has(path)).sort();
    assert.equal(
      missingFromExample.length,
      0,
      describePaths(`${ANNOTATED_EXAMPLE} section ${artifact.section} does not show every field the generated file stores`, missingFromExample),
    );

    const documented = new Set(fieldGuidePathRows(fieldGuideSection(guide, artifact.guideHeading)));
    const missingFromGuide = [...generatedPaths(artifact)].filter((path) => !documented.has(path)).sort();
    assert.equal(
      missingFromGuide.length,
      0,
      describePaths(`Field guide section "${artifact.guideHeading}" does not explain every field of ${artifact.section}`, missingFromGuide),
    );
  }
});

// The pricing shapes production carries. The test catalogue must store each,
// so the test above makes the example show them; a catalogue without them
// would let that test pass on less.
const REQUIRED_PRICING_PATHS = [
  'endpoints[].prices.tiers[].aboveInputTokens',
  'endpoints[].prices.tiers[].input',
  'endpoints[].prices.tiers[].output',
  'endpoints[].prices.tiers[].cachedInput',
  'endpoints[].prices.tiers[].cacheWrite',
  'endpoints[].prices.tiers[].cacheWriteLong',
  'endpoints[].prices.toolCalls.web_search',
  'endpoints[].prices.toolCalls.file_search',
  'endpoints[].sources.tiers',
  'endpoints[].sources.tiers.kind',
  'endpoints[].sources.tiers.capturedAt',
  'endpoints[].sources.toolCalls',
  'endpoints[].sources.toolCalls.kind',
  'endpoints[].sources.toolCalls.documentation',
  'endpoints[].sources.toolCalls.retrievedAt',
] as const;

test('the excerpted catalogue stores a price tier and hosted-tool fees, with their sources', () => {
  const artifact = ANNOTATED_SECTIONS.find(({ section }) => section === 'modelMetadata');
  assert.ok(artifact !== undefined);
  const stored = collectValuePaths(readStoredSection(artifact.section), '', new Set(), z.toJSONSchema(artifact.schema));
  assert.deepEqual(REQUIRED_PRICING_PATHS.filter((path) => !stored.has(path)), []);
});



test('each annotated section is schema-valid and sealed on its own, and the example carries no credential', () => {
  const example = readAnnotatedExample();
  const registries = sectionOf(example, 'registries') as CatalogueRegistries;
  for (const artifact of ANNOTATED_SECTIONS) {
    const section = sectionOf(example, artifact.section);
    artifact.schema.parse(section);
    // The compiled seal covers the hydrated plan, so the excerpt is read through the example's own registries.
    const sealed = artifact.hydratedSchema === undefined
      ? section
      : artifact.hydratedSchema.parse(hydrateCompiledSection(section, registries));
    assertArtifactDigest(
      artifact.digestDomain,
      sealed as { readonly contentDigest: string; readonly revision: string; readonly revisionInputs: Readonly<Record<string, JsonValue>> },
    );
  }
  assertSecretFreeArtifact(example as JsonValue);
});


test('coverage collapses record keys and preserves missing and stale fixed fields', () => {
  const schema = z.toJSONSchema(z.strictObject({ definitions: z.record(z.string(), z.strictObject({ enabled: z.boolean() })) }));
  const known = collectSchemaPaths(schema);
  const value = collectValuePaths({ definitions: { alpha: { enabled: true }, beta: { enabled: false } } }, '', new Set(), schema);
  assert.deepEqual([...value].sort(), ['definitions', 'definitions{}', 'definitions{}.enabled']);
  assert.ok([...value].every((path) => known.has(path)));
  assert.equal(collectValuePaths({ definitions: { alpha: {} } }, '', new Set(), schema).has('definitions{}.enabled'), false);
  for (const extra of [{ definitions: { alpha: { enabled: true, removed: 1 } } }, { definitions: {}, removed: 1 }]) {
    const stale = [...collectValuePaths(extra, '', new Set(), schema)].filter((path) => !known.has(path));
    assert.equal(stale.length, 1);
    assert.ok(stale[0]!.endsWith('removed'));
  }
});


test('example ModelGroup and strategy blocks compile against the installed reviewed closure', () => {
  const file = readAnnotatedExample();
  const example = sectionOf(file, 'authoring.tenantConfiguration') as TenantConfiguration;
  const { revision: _revision, contentDigest: _digest, ...body } = readGenerated('tenant.v1.json') as TenantConfiguration;
  const compiled = compileProviderConfiguration({ catalogue: readGenerated('catalogue.v1.json') as never,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...body, modelGroups: example.modelGroups, modelGroupStrategies: example.modelGroupStrategies }),
    adapterRegistry: readGenerated('adapter-registry.v1.json'), behaviorContractRegistry: readGenerated('behavior-contract-registry.v1.json'), projectionContractRegistry: readGenerated('projection-contract-registry.v1.json'),
    routingStrategyRegistry: readGenerated('routing-strategy-registry.v1.json'), modelGroupStrategyRegistry: readGenerated('model-group-strategy-registry.v1.json'), modelMetadata: readGenerated('model-metadata.v1.json') });
  const annotated = hydrateCompiledSection(sectionOf(file, 'compiled'), sectionOf(file, 'registries') as CatalogueRegistries) as CompiledProviderConfiguration;
  for (const id of OPERATOR_ILLUSTRATION_MODEL_GROUP_IDS) {
    const shown = annotated.modelGroups!.find((group) => group.modelGroupId === id);
    const derived = compiled.modelGroups!.find((group) => group.modelGroupId === id);
    assert.ok(shown, `${id} must be shown in the compiled example`);
    assert.ok(derived, `${id} must compile from the tenant example`);
    assert.deepEqual(shown, derived);
  }
  const { closureStrategies } = illustrationExemptions(file, readExcerptedCatalogueFile());
  assert.deepEqual([...closureStrategies].sort(), ['ordered-fallback']);
  for (const id of closureStrategies) {
    const closed = (plan: CompiledProviderConfiguration) => plan.modelGroupStrategies?.find((entry) => entry.modelGroupStrategyId === id);
    assert.ok(closed(annotated), `${id} must be in the example's compiled closure`);
    assert.deepEqual(closed(annotated), closed(compiled));
  }
});


test('the fidelity check names a changed value, an invented record, an omitted field, an emptied list, a reordered excerpt, an edited reviewed strategy, misplaced operator ids and a stale seal citation', () => {
  const planted = structuredClone(readAnnotatedExample()) as any;
  planted.modelMetadata.endpoints[0].prices.input = '997';
  planted.modelMetadata.models.push({ modelId: 'fixture-invented', variants: [] });
  delete planted.authoring.catalogue.models[0].displayName;
  planted.registries.adapter.manifests = [];
  planted.compiled.closure.behaviorContractIds.reverse();
  // A reviewed strategy an operator ModelGroup references is still the catalogue's.
  const reviewedStrategy = (id: string) => planted.registries.modelGroupStrategy.strategies.find((strategy: { id: string }) => strategy.id === id);
  reviewedStrategy('model-group.ordered.v1').maximumNativeAttempts = 998;
  // An operator ModelGroup id is exempt only as a ModelGroup.
  planted.compiled.deploymentGroups.push({ groupId: 'openai-fast' });
  planted.authoring.catalogue.models[1].modelId = 'openai-fast';
  // A citation of a section's seal from another section must stay the catalogue's value; the reseal never moves it.
  planted.compiled.revisionInputs.behaviorContractRegistry.revision = `sha256:${'0'.repeat(64)}`;
  const mismatches = exampleValueMismatches(planted, readExcerptedCatalogueFile(), ['compiled', 'registries.adapter', 'registries.modelGroupStrategy', 'modelMetadata', 'authoring.catalogue']);
  const expected = [
    /^compiled\.closure\.behaviorContractIds: shows /u,
    /^registries\.adapter\.manifests: shows no records, the catalogue holds \d+$/u,
    /^modelMetadata\.endpoints\[endpointId=[^\]]+\]\.prices\.input: shows "997"/u,
    /^modelMetadata\.models\[modelId=fixture-invented\]: not in the catalogue$/u,
    /^authoring\.catalogue\.models\[modelId=[^\]]+\]: omits displayName$/u,
    /^registries\.modelGroupStrategy\.strategies\[id=model-group\.ordered\.v1\]\.maximumNativeAttempts: shows 998/u,
    /^compiled\.deploymentGroups\[groupId=openai-fast\]: not in the catalogue$/u,
    /^authoring\.catalogue\.models\[modelId=openai-fast\]: not in the catalogue$/u,
    /^compiled\.revisionInputs\.behaviorContractRegistry\.revision: shows "sha256:0{64}"/u,
  ];
  assert.equal(mismatches.length, expected.length, mismatches.join('\n'));
  for (const pattern of expected) assert.ok(mismatches.some((line) => pattern.test(line)), `${pattern} in\n${mismatches.join('\n')}`);
});


test('a digest planted in a comment is named by line, and one inside a string beside a URL is not', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const text = ['{', `  // copied seal: "${digest}"`, `  "origin": "https://example.invalid", "contentDigest": "${digest}" // a note`, '}'].join('\n');
  assert.deepEqual(digestsInComments(text), ['line 2']);
  const original = readAnnotatedExampleText();
  const anchor = '"schemaVersion": "compiled-catalogue.v1",';
  const planted = original.replace(anchor, `${anchor}\n  // stale: ${digest}`);
  assert.deepEqual(digestsInComments(planted), [`line ${original.slice(0, original.indexOf(anchor)).split('\n').length + 1}`]);
  assert.equal(quotesDigest(`${readFieldGuide()}\n${digest}`), true);
});

/**
 * Calls one export in a worker and reports what it threw, so a scan that never
 * ends is stopped at the bound rather than hanging the suite.
 */
async function inBoundedWorker(module: string, name: string, args: readonly unknown[], boundMs = 15_000): Promise<string> {
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.tsx).then(({ register }) => { register(); return import(workerData.module); }).then((exports) => {
      try { exports[workerData.name](...workerData.args); parentPort.postMessage('no error'); } catch (error) { parentPort.postMessage(String(error)); }
    });`, { eval: true, workerData: { tsx: import.meta.resolve('tsx/esm/api'), module, name, args } });
  return new Promise<string>((resolve) => {
    const timer = setTimeout(() => { void worker.terminate(); resolve('timed out'); }, boundMs);
    worker.once('message', (message: string) => { clearTimeout(timer); void worker.terminate(); resolve(message); });
    worker.once('error', (error) => { clearTimeout(timer); resolve(`worker failed: ${String(error)}`); });
  });
}

/** Text that ends inside a string, on a lone backslash, or inside a comment opener. */
const MALFORMED = [
  ['an unterminated string', '{"a": "no close', /line 1: unterminated string/u],
  ['a lone trailing backslash', '{"a": "ends in a backslash\\', /line 1: unterminated string/u],
  ['a lone slash', '{"a": 1 /', /line 1: only \/\/ line comments are allowed/u],
  ['an unclosed block comment', '{"a": 1 /* open', /line 1: only \/\/ line comments are allowed/u],
] as const;

test('every example scanner refuses malformed text within a bound, naming the problem', async () => {
  const fixtures = new URL('./example-coverage.fixtures.ts', import.meta.url).href;
  const keys = new URL('./json-keys.ts', import.meta.url).href;
  const directory = mkdtempSync(join(tmpdir(), 'malformed-example-'));
  try {
    for (const [label, text, expected] of MALFORMED) {
      assert.match(await inBoundedWorker(keys, 'repeatedJsonKeys', [text]), expected, `repeatedJsonKeys: ${label}`);
      assert.match(await inBoundedWorker(fixtures, 'digestsInComments', [text]), expected, `digestsInComments: ${label}`);
      // These parse the text first, so JSON.parse names the problem.
      assert.match(await inBoundedWorker(fixtures, 'annotatedProperties', [text]), /SyntaxError/u, `annotatedProperties: ${label}`);
      const path = join(directory, `${label.replaceAll(' ', '-')}.jsonc`);
      writeFileSync(path, text);
      assert.match(await inBoundedWorker(fixtures, 'readAnnotatedExample', [pathToFileURL(path).href]), expected, `readAnnotatedExample: ${label}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the digest check refuses an unterminated string instead of scanning past it, within a bound', async () => {
  const fixtures = new URL('./example-coverage.fixtures.ts', import.meta.url).href;
  const truncated = `${readAnnotatedExampleText()}\n"unterminated`;
  // The newline cases carry an even number of quotes, so only the line rule can refuse them.
  for (const text of [truncated, '{\n  "a": "no close\n  "b": "x" "\n}', '{\n  "a": "escaped newline\\\n  "b": "x" "\n}', '{ "a": "ends in an escape\\']) {
    const outcome = await inBoundedWorker(fixtures, 'digestsInComments', [text]);
    assert.match(outcome, /line \d+: unterminated string/u);
  }
});



test('removing a real property explanation fails with its path and line', () => {
  const original = readAnnotatedExampleText();
  const line = annotatedProperties(original).find(({ path }) => path === 'schemaVersion')!.line;
  const mutated = original.replace('// Version the one-file boundary so readers never have to guess its shape.', '');
  assert.notEqual(mutated, original);
  assert.throws(() => assertAnnotatedPropertyComments(mutated), (error: unknown) => error instanceof Error && error.message.includes(`schemaVersion (line ${line})`));
});

test('comment coverage handles properties, leading blocks, trailing comments and repeated arrays', () => {
  const text = `{
    /* A group of examples. */
    "groups": [
      {
        "enabled": true, // Whether the example serves.
        // Names of the example's members.
        "names": ["https://example.invalid/a/*literal*/"],
        "first": 1, "second": 2 // Only second has a trailing explanation.
      },
      {"enabled": false, "names": [], "first": 3, "second": 4}
    ],
    //
    "empty": 1,
    "other": 2
  }`;
  const missing = annotatedProperties(text).filter(({ comment }) => comment === undefined);
  assert.deepEqual(missing.map(({ path }) => path), ['groups[].first', 'empty', 'other']);
  assert.throws(() => assertAnnotatedPropertyComments(text), /groups\[\]\.first \(line 8\)[\s\S]*empty \(line 13\)[\s\S]*other \(line 14\)/u);
});



test('the example reader refuses a key repeated within any object, which JSON.parse would let the last copy win', () => {
  assert.deepEqual(repeatedJsonKeys('{"a": {"b": 1, "c": [{"b": 2}, {"d": 3, "\\u0064": 4}]}, "e": "a", "f": {"a": 1}}'), ['a.c[1].d']);
  assert.throws(() => repeatedJsonKeys('{"a": {"b": 1}'), /line 1: 1 object or array left open/u);
  assert.throws(() => repeatedJsonKeys('{"a": 1}}'), /line 1: \} closes nothing/u);
  const original = readAnnotatedExampleText();
  const forged = original.replace('"schemaVersion": "adapter-registry-snapshot.v1",', '"schemaVersion": "adapter-registry-snapshot.v1",\n      "schemaVers\\u0069on": "adapter-registry-snapshot.v1",');
  assert.notEqual(forged, original);
  const directory = mkdtempSync(join(tmpdir(), 'annotated-example-'));
  try {
    const path = join(directory, ANNOTATED_EXAMPLE);
    writeFileSync(path, forged);
    assert.throws(() => readAnnotatedExample(pathToFileURL(path).href), /repeats a key within one object: registries\.adapter\.schemaVersion$/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
