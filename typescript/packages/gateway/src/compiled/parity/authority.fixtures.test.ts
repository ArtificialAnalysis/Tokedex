import assert from 'node:assert/strict';
import { it } from 'vitest';

import { buildNativeAuthority, installedCatalogue, type NativeData } from './authority.fixtures.js';

/**
 * The installed catalogue with a hypothetical host joining every Group that
 * serves each named deployment: a copy of the deployment under its own id, as
 * a second host of the same model would be.
 */
function withJoinedHost(source: any, deploymentIds: readonly string[]): any {
  const variant = structuredClone(source);
  for (const deploymentId of deploymentIds) {
    const deployment = variant.compiled.deployments.find((row: any) => row.deploymentId === deploymentId);
    const joined = { ...structuredClone(deployment), deploymentId: `${deploymentId}--hypothetical-host` };
    variant.compiled.deployments.push(joined);
    for (const group of variant.compiled.deploymentGroups) {
      if (group.deploymentIds.includes(deploymentId)) group.deploymentIds.push(joined.deploymentId);
    }
  }
  return variant;
}

const fixtureGroups = (native: NativeData) => native.authority.deploymentGroups.filter((group: any) => group.groupId.startsWith('fixture-'));

it('a host joining every Group of a native template leaves each native differential on that template alone', () => {
  const shipped = buildNativeAuthority(installedCatalogue());
  const templates = [...new Set([...shipped.cells.map((cell) => cell.deploymentId), shipped.geminiCell.deploymentId])];
  const joined = buildNativeAuthority(withJoinedHost(installedCatalogue(), templates));
  assert.deepEqual(joined.cells, shipped.cells);
  assert.deepEqual(joined.geminiCell, shipped.geminiCell);
  for (const group of fixtureGroups(joined)) assert.deepEqual(group.deploymentIds.length, 1, group.groupId);
  // Narrowed from Groups that now span two hosts, each fixture is exactly the
  // one-member Group the shipped catalogue serves its template with: the same
  // single-attempt routing and the fidelity that member alone admits.
  assert.deepEqual(fixtureGroups(joined), fixtureGroups(shipped));
});
