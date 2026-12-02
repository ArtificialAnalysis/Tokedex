import assert from 'node:assert/strict';
import { it } from 'vitest';

import { agenticCases, routingStep } from './agentic-cases.fixtures.js';
import type { Authority } from './authority.fixtures.js';
import { qualificationAuthority } from './catalogue.fixtures.js';

it('a recorded turn with both a pin and an order carries both headers', () => {
  const pin = ['fixture-alpha', 'fixture-beta'];
  const order = ['fixture-beta', 'fixture-alpha'];
  assert.deepEqual(routingStep(pin, order), {
    providers: pin,
    providerOrder: order,
    headers: { 'x-tokedex-provider': 'fixture-alpha, fixture-beta', 'x-tokedex-provider-order': 'fixture-beta, fixture-alpha' },
  });
  assert.deepEqual(routingStep(pin, undefined), { providers: pin, headers: { 'x-tokedex-provider': 'fixture-alpha, fixture-beta' } });
  assert.deepEqual(routingStep(undefined, order), { providerOrder: order, headers: { 'x-tokedex-provider-order': 'fixture-beta, fixture-alpha' } });
  assert.deepEqual(routingStep(undefined, undefined), {}, 'an unpinned turn in the catalogue order sends neither');
});

it('each ordered recording replays in the order it was recorded in, and has no case once its Group gains or loses a member', () => {
  const { authority } = qualificationAuthority();
  const group = authority.deploymentGroups.find((candidate: Authority) => candidate.enabled && candidate.deploymentIds.length >= 2);
  assert.ok(group, 'a Group several hosts serve');
  const members: readonly string[] = group.deploymentIds;
  // Invented recordings of one conversation: in the catalogue's order, and in a caller's that reversed it.
  const recorded = (scenario: string, groupOrder: readonly string[]) => ({
    id: `${scenario}/fixture`, scenario, deploymentId: groupOrder[0], providerId: 'fixture-provider', dialect: group.clientDialectId, groupOrder, answers: [],
    formats: [{ groupId: group.groupId, clientDialect: group.clientDialectId, turns: [{ body: { model: group.publicModelId }, accepted: false, dispatches: 0 }] }],
  });
  const recordings = [recorded('ordered', members), recorded('ordered-caller', [...members].reverse())];
  const replayed = agenticCases({ recordings, authority: { ...authority } });
  const orderOf = (name: string): readonly string[] => replayed.authorities.get(name).deploymentGroups.find((candidate: Authority) => candidate.groupId === group.groupId).deploymentIds;
  assert.deepEqual(replayed.cases.map((kase) => [kase.id.split('/')[1], orderOf(kase.authority)]), [['ordered', members], ['ordered-caller', [...members].reverse()]]);
  // A catalogue that drops a host, or adds one to the Group, leaves the recorded order nothing to replay on.
  const gone = members.at(-1);
  const departed = {
    ...authority,
    deploymentGroups: authority.deploymentGroups.map((candidate: Authority) => ({ ...candidate, deploymentIds: candidate.deploymentIds.filter((id: string) => id !== gone) })),
    deployments: authority.deployments.filter((deployment: Authority) => deployment.deploymentId !== gone),
  };
  assert.deepEqual(agenticCases({ recordings, authority: departed }).cases, []);
  const host = authority.deployments.find((deployment: Authority) => deployment.deploymentId === gone);
  const joined = {
    ...authority,
    deploymentGroups: authority.deploymentGroups.map((candidate: Authority) => candidate === group ? { ...candidate, deploymentIds: [...members, `${gone}--joined`] } : candidate),
    deployments: [...authority.deployments, { ...host, deploymentId: `${gone}--joined` }],
  };
  assert.deepEqual(agenticCases({ recordings, authority: joined }).cases, []);
});
