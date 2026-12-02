import { registerFixtureBehaviorAuthority } from './compiled-validation.fixtures.js';
import { readFileSync } from 'node:fs';

import { validateCatalogueFile, type CatalogueContents } from './catalogue-file.js';

type CatalogueSet = 'production' | 'fixtures' | 'test';

const FILES: Readonly<Record<CatalogueSet, URL>> = {
  production: new URL('../../../catalogue/production/expected/compiled.v1.json', import.meta.url),
  fixtures: new URL('../../../catalogue/fixtures/expected/compiled.golden.v1.json', import.meta.url),
  test: new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url),
};

const read = new Map<CatalogueSet, CatalogueContents>();

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// Frozen because every caller in the process shares it.
function contents(set: CatalogueSet): CatalogueContents {
  let value = read.get(set);
  if (value === undefined) {
    value = deepFreeze(validateCatalogueFile(JSON.parse(readFileSync(FILES[set], 'utf8'))));
    registerFixtureBehaviorAuthority(value.registries.behaviorContract, value.registries.adapter);
    read.set(set, value);
  }
  return value;
}

/** Each section of the one catalogue file, by the file name it was historically written to. */
const SECTIONS: Readonly<Record<string, (value: CatalogueContents) => unknown>> = {
  'compiled.v1.json': (value) => value.compiled,
  'compiled.golden.v1.json': (value) => value.compiled,
  'catalogue.v1.json': (value) => value.catalogue,
  'tenant.v1.json': (value) => value.tenantConfiguration,
  'adapter-registry.v1.json': (value) => value.registries.adapter,
  'behavior-contract-registry.v1.json': (value) => value.registries.behaviorContract,
  'projection-contract-registry.v1.json': (value) => value.registries.projectionContract,
  'routing-strategy-registry.v1.json': (value) => value.registries.routingStrategy,
  'model-group-strategy-registry.v1.json': (value) => value.registries.modelGroupStrategy,
  'model-metadata.v1.json': (value) => value.modelMetadata,
};

function section(set: CatalogueSet, name: string): unknown {
  const pick = SECTIONS[name];
  const value = pick === undefined ? undefined : pick(contents(set));
  if (value === undefined) throw new Error(`the ${set} catalogue has no ${name} section`);
  return structuredClone(value);
}

/**
 * One section of the generated production catalogue, named by the file it was
 * historically written to (`compiled.v1.json`, `tenant.v1.json`, a registry
 * file, ...). The compiled document is hydrated. Each call returns a fresh
 * copy, so callers may mutate it.
 */
export function productionArtifact(name: string): unknown {
  return section('production', name);
}

/** The fixture counterpart of `productionArtifact`; the compiled document is `compiled.golden.v1.json`. */
export function fixtureArtifact(name: string): unknown {
  return section('fixtures', name);
}

/** The test catalogue counterpart of `productionArtifact`: synthetic fixture models, so a production refresh never moves it. */
export function testArtifact(name: string): unknown {
  return section('test', name);
}

/** The whole test catalogue, validated and deep-frozen, since every caller shares it. */
export function testCatalogue(): CatalogueContents {
  return contents('test');
}

/** The whole production catalogue, validated and deep-frozen; for invariants that must hold on whatever production ships. */
export function productionCatalogue(): CatalogueContents {
  return contents('production');
}
