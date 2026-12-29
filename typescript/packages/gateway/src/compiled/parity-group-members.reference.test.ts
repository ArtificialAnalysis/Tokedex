// A Group serves whatever one of its members would serve alone. Adding a
// weaker host to a Group must never refuse a request, a tool or a token count
// that a stronger member takes, and never change what that member is sent.
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { describe, expect, test } from 'vitest';

import { installedCatalogue, prepareAuthorities, retainAuthorityClosure, servingAlone, type Cell } from './parity/authority.fixtures.js';
import { isCounted, rowName } from './parity/request-fields.fixtures.js';
import { CLIENTS, openCell, POLICIES, type Outcome } from './parity/request-matrix.fixtures.js';
import { pickMixedGroups } from './parity/selection.js';

await prepareAuthorities();
const source = installedCatalogue().compiled;

const found = new Map<string, Set<string>>();
const served = ({ status }: Outcome): boolean => status < 400;
const sentBy = ({ sent: [body] }: Outcome): string => JSON.stringify({ ...body as Readonly<Record<string, unknown>>, model: undefined });

const mixed = Object.keys(CLIENTS).flatMap((dialect) => pickMixedGroups(source, dialect).map((group, index) => ({ dialect, group, title: `${dialect}: the ${['most wires', 'most different members'][index]}` })));

describe.each(mixed)('$title', ({ dialect, group, title }) => {
  test('serves what any member serves alone', async () => {
    const deployments = new Map<string, any>(source.deployments.map((row: any) => [row.deploymentId, row]));
    const operation = (id: string): any => deployments.get(id).operations.find((row: any) => row.operationId === memberSlice<any>(group, deployments.get(id)).operationId);
    // One member for each set of behaviours: two that bind the same serve the same.
    const members = [...new Map(group.deploymentIds.map((id: string) => [JSON.stringify([operation(id).providerDialectId, operation(id).effectiveBehaviorBindings]), id])).values()] as string[];
    const alias = (copy: any, name: string): any => ({ ...copy, groupId: `fixture-${name}`, publicModelId: `fixture-${name}`, discovery: { listed: true } });
    const groups = [alias(group, 'whole'), ...members.map((id, index) => alias(servingAlone(source, group, id), `member-${index}`))];
    const authority = retainAuthorityClosure({ ...source, deploymentGroups: [...source.deploymentGroups, ...groups] }, groups.map((copy) => copy.groupId));
    const cell = (name: string): Cell => ({ name, model: `fixture-${name}`, clientDialect: dialect, dialect: operation(members[0]!).providerDialectId, upstreamModelId: 'fixture-upstream', deploymentId: members[0]!, refusedControls: [] });
    const [whole, ...alone] = ['whole', ...members.map((_id, index) => `member-${index}`)].map((name) => openCell({ authority }, cell(name)));
    try {
      const ask = async (fields: Readonly<Record<string, unknown>>, what: string, counted: boolean): Promise<void> => {
        for (const policy of POLICIES) {
          const [together, ...each] = await Promise.all([whole!, ...alone].map((opened) => (counted ? opened.count(fields, policy) : opened.send(fields, policy))));
          const takers = each.filter(served);
          if (takers.length === 0) continue;
          const like = served(together!) && (counted || takers.some((taker) => sentBy(taker) === sentBy(together!)));
          if (!like) found.set(`${dialect} ${counted ? 'count of ' : ''}${what}`, (found.get(`${dialect} ${counted ? 'count of ' : ''}${what}`) ?? new Set()).add(`${title.split(': ')[1]} under ${policy}: ${served(together!) ? 'sent otherwise' : together!.status}`));
        }
      };
      for (const { field, value, fields } of CLIENTS[dialect]!.rows) {
        await ask(fields, rowName(field, value), false);
        if (dialect === 'anthropic.messages' && isCounted(field)) await ask(fields, rowName(field, value), true);
      }
    } finally {
      await Promise.all([whole!, ...alone].map((opened) => opened.close()));
    }
  });
});

test('refuses nothing that a member takes', () => {
  expect(Object.fromEntries([...found].sort(([left], [right]) => (left < right ? -1 : 1)).map(([what, where]) => [what, [...where].join(', ')]))).toEqual({});
});
