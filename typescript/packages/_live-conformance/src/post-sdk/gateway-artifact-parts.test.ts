import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'vitest';

import { EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2 } from './external-gateway-contract-v2.js';
import {
  GATEWAY_ARTIFACT_PARTS,
  GATEWAY_ARTIFACT_PART_FILE,
  gatewayArtifactPartEntries,
  gatewayArtifactPartOf,
} from './gateway-artifact-parts.js';

// The Node and Docker part files live here.
const PART_DIRECTORY = fileURLToPath(new URL('.', import.meta.url));

type Entry = Readonly<{ id: string; family: string }>;

// An invented inventory, listed out of key order, whose families bundle entries.
const INVENTORY: readonly Entry[] = Array.from({ length: 23 }, (_, offset) => {
  const number = (offset * 7) % 23;
  return { id: `cell-${String(number).padStart(2, '0')}`, family: `family-${number % 5}` };
});

function parts(entries: readonly Entry[], count: number, bundle?: (entry: Entry) => string): Entry[][] {
  return Array.from({ length: count }, (_, offset) =>
    gatewayArtifactPartEntries(entries, { index: offset + 1, count }, (entry) => entry.id, bundle));
}

test('a split inventory\'s parts are disjoint and together hold every entry', () => {
  for (const bundle of [undefined, (entry: Entry) => entry.family]) {
    const families = new Set(INVENTORY.map((entry) => entry.family)).size;
    for (let count = 1; count <= (bundle === undefined ? INVENTORY.length : families); count += 1) {
      const split = parts(INVENTORY, count, bundle);
      const ids = split.flat().map((entry) => entry.id);
      assert.equal(new Set(ids).size, ids.length, `${count} parts: an entry runs in two parts`);
      assert.deepEqual([...ids].sort(), INVENTORY.map((entry) => entry.id).sort(), `${count} parts: the parts miss an entry`);
      for (const part of split) assert.ok(part.length > 0, `${count} parts: a part runs nothing`);
      if (bundle !== undefined)
        for (const family of new Set(INVENTORY.map(bundle)))
          assert.equal(split.filter((part) => part.some((entry) => entry.family === family)).length, 1, `${count} parts: ${family} is split`);
      const members = (part: readonly Entry[]) => part.map((entry) => entry.id).sort();
      assert.deepEqual(parts([...INVENTORY].reverse(), count, bundle).map(members), split.map(members), `${count} parts: the split depends on the inventory's order`);
    }
  }
});

test('a part takes every count-th bundle in key order and keeps the inventory\'s order', () => {
  const second = ['cell-01', 'cell-04', 'cell-07', 'cell-10', 'cell-13', 'cell-16', 'cell-19', 'cell-22'];
  assert.deepEqual(parts(INVENTORY, 3)[1]!.map((entry) => entry.id), INVENTORY.map((entry) => entry.id).filter((id) => second.includes(id)));
  assert.deepEqual(parts([...INVENTORY].sort((left, right) => left.id.localeCompare(right.id)), 3)[1]!.map((entry) => entry.id), second);
});

test('a split refuses duplicate keys, an empty part and a part outside its count', () => {
  const twice = [...INVENTORY, INVENTORY[0]!];
  assert.throws(() => gatewayArtifactPartEntries(twice, { index: 1, count: 2 }, (entry) => entry.id), /keys must be unique/u);
  assert.throws(() => gatewayArtifactPartEntries(INVENTORY.slice(0, 2), { index: 3, count: 3 }, (entry) => entry.id), /selects no entries/u);
  for (const part of [{ index: 0, count: 2 }, { index: 3, count: 2 }, { index: 1, count: 0 }, { index: 1.5, count: 2 }])
    assert.throws(() => gatewayArtifactPartEntries(INVENTORY, part, (entry) => entry.id), /is not a part of its inventory/u);
});

test('a part file reads its part from its name and the declared count', () => {
  const [prefix, count] = Object.entries(GATEWAY_ARTIFACT_PARTS)[0]!;
  const url = (name: string) => pathToFileURL(join(PART_DIRECTORY, name)).href;
  assert.deepEqual(gatewayArtifactPartOf(url(`${prefix}-${count}.gateway-artifact.ts`)), { index: count, count });
  assert.throws(() => gatewayArtifactPartOf(url(`${prefix}-${count + 1}.gateway-artifact.ts`)), /has \d+ parts/u);
  assert.throws(() => gatewayArtifactPartOf(url('undeclared.inventory-1.gateway-artifact.ts')), /declares no undeclared\.inventory inventory/u);
  assert.throws(() => gatewayArtifactPartOf(url('toString-1.gateway-artifact.ts')), /declares no toString inventory/u);
  for (const name of [`${prefix}.gateway-artifact.ts`, `${prefix}-0.gateway-artifact.ts`, `${prefix}-1.test.ts`])
    assert.throws(() => gatewayArtifactPartOf(url(name)), /is not named/u);
});

test('every declared part has its part file and every part file is declared', () => {
  const declared = Object.entries(GATEWAY_ARTIFACT_PARTS).flatMap(([prefix, count]) => {
    assert.ok(Number.isSafeInteger(count) && count > 0, `${prefix} declares ${count} parts`);
    return Array.from({ length: count }, (_, offset) => `${prefix}-${offset + 1}.gateway-artifact.ts`);
  });
  const found = readdirSync(PART_DIRECTORY).filter((name) => GATEWAY_ARTIFACT_PART_FILE.test(name));
  assert.deepEqual(found.sort(), declared.sort());
});

test('every gateway-artifact file and the modules its variant shares are sealed in its executor closure', () => {
  const repository = fileURLToPath(new URL('../../../../../', import.meta.url));
  const files = readdirSync(PART_DIRECTORY).filter((name) => /(?:\.gateway-artifact|-artifact|^gateway-artifact-parts)\.ts$/u.test(name));
  assert.ok(files.length > 0, `${PART_DIRECTORY} holds no gateway-artifact files`);
  for (const name of files) {
    const path = join(PART_DIRECTORY, name).slice(repository.length).split('\\').join('/');
    assert.ok((EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2 as readonly string[]).includes(path), `${path} is not sealed in its executor closure`);
  }
});
