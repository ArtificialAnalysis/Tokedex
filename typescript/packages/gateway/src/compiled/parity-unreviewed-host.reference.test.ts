// A host nobody has reviewed serves text and its sampling controls, and says
// nothing it wasn't asked. Anything more that a caller asks for needs a fact in
// the catalogue: without one the request is refused, or the loss reported.
import { describe, expect, test } from 'vitest';

import { installedCatalogue, nativeAuthority, prepareAuthorities, retainAuthorityClosure, servedAloneOn, servingAlone, type Cell } from './parity/authority.fixtures.js';
import { SERVED_WITHOUT_FACTS } from './parity/unreviewed-host.fixtures.js';
import { rowName } from './parity/request-fields.fixtures.js';
import { CLIENTS, openCell } from './parity/request-matrix.fixtures.js';

await prepareAuthorities();
const source = installedCatalogue().compiled;
const { cells, geminiCell } = nativeAuthority();
/** What a host must do to be a host at all. */
const BASIC = new Set(['conversation.history', 'streaming.lifecycle']);
const capabilities = new Map<string, string>(source.behaviorContractDefinitions.map((row: any) => [row.behaviorContractId, row.capabilityId]));

/** The authority of one cell whose host has lost every reviewed fact but those. */
function unreviewed(cell: Cell): any {
  const known = source.deployments.find((row: any) => row.deploymentId === cell.deploymentId);
  const host = { ...known, deploymentId: `${known.deploymentId}-unreviewed`, operations: known.operations.map((operation: any) => ({
    ...operation, effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((row: any) => BASIC.has(capabilities.get(row.behaviorContractId)!)),
  })) };
  const original = servedAloneOn(source, cell.clientDialect, cell.deploymentId);
  const { providerManagedFallback: _fallback, ...plain } = original;
  const group = { ...plain, deploymentIds: [known.deploymentId, host.deploymentId] };
  const widened = { ...source, deployments: [...source.deployments, host] };
  const alone = { ...servingAlone(widened, group, host.deploymentId), groupId: 'fixture-unreviewed', publicModelId: 'fixture-unreviewed', discovery: { listed: true } };
  return retainAuthorityClosure({ ...widened, deploymentGroups: [...source.deploymentGroups, alone] }, ['fixture-unreviewed']);
}

describe.each([...cells, geminiCell].map((cell: Cell) => ({ cell, title: `${cell.clientDialect} on ${cell.name}` })))('$title', ({ cell, title }) => {
  test('serves without a word only what needs no reviewed fact', async () => {
    const { send, close } = openCell({ authority: unreviewed(cell) }, { ...cell, model: 'fixture-unreviewed' });
    try {
      expect(await send({}, 'best_effort')).toMatchObject({ status: 200, changed: [] });
      const quietly: string[] = [];
      for (const { field, value, neutral, fields } of CLIENTS[cell.clientDialect]!.rows) {
        if (neutral) continue;
        const { status, changed, noted } = await send(fields, 'best_effort');
        if (status < 400 && changed.length === 0 && noted.length === 0) quietly.push(rowName(field, value));
      }
      expect(quietly).toEqual(SERVED_WITHOUT_FACTS[title]);
    } finally {
      await close();
    }
  });
});
