// The native differential authority picks one deployment per provider protocol
// and serves each through invented Groups of that deployment alone. Which
// deployment, and what its Groups admit, must not depend on how many hosts the
// shipped Groups span: a host joining a model's Group is an ordinary catalogue
// change.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { cataloguePath } from './authority.mjs';
import { buildNativeAuthority } from './native-authority.mjs';

/** The catalogue with a hypothetical second host, a copy under its own id, joining every Group of each named deployment. */
function withJoinedHost(source, deploymentIds) {
  const variant = structuredClone(source);
  for (const deploymentId of deploymentIds) {
    const deployment = variant.compiled.deployments.find((row) => row.deploymentId === deploymentId);
    const joined = { ...structuredClone(deployment), deploymentId: `${deploymentId}--hypothetical-host` };
    variant.compiled.deployments.push(joined);
    for (const group of variant.compiled.deploymentGroups) {
      if (group.deploymentIds.includes(deploymentId)) group.deploymentIds.push(joined.deploymentId);
    }
  }
  return variant;
}

const fixtureGroups = (native) => native.authority.deploymentGroups.filter((group) => group.groupId.startsWith('fixture-'));

test('a host joining every Group of a native template leaves each SDK differential on that template alone', async () => {
  const source = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
  const shipped = await buildNativeAuthority(source);
  const templates = [...new Set([...shipped.cells.map((cell) => cell.deploymentId), shipped.geminiCell.deploymentId])];
  const joined = await buildNativeAuthority(withJoinedHost(source, templates));
  assert.deepEqual(joined.cells, shipped.cells);
  assert.deepEqual(joined.geminiCell, shipped.geminiCell);
  for (const group of fixtureGroups(joined)) assert.equal(group.deploymentIds.length, 1, group.groupId);
  // Narrowed from Groups that now span two hosts, each fixture is exactly the
  // one-member Group the shipped catalogue serves its template with.
  assert.deepEqual(fixtureGroups(joined), fixtureGroups(shipped));
});
