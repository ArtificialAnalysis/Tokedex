// A Responses client replays a tool call that a program made. A model on two
// hosts sends it to the one whose Responses API takes back what made a call,
// and a pin to the other is refused before dispatch.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

const RESPONSES = 'openai.responses';
// The providers whose Responses reference lists `caller` on a replayed call and its result.
const takesCaller = (deployment: any): boolean => ['openai', 'azure'].includes(deployment.providerId);
const program = { caller: { type: 'program', caller_id: 'prog_1' } };
const input = [{ role: 'user', content: 'Look it up.' }, { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', ...program },
  { type: 'function_call_output', call_id: 'call_1', output: 'found', ...program }];

function build(): ReturnType<DifferentialFamily['build']> {
  const installed = installedCatalogue().compiled;
  const hosts = (group: any): any[] => group.deploymentIds.map((id: string) => installed.deployments.find((row: any) => row.deploymentId === id));
  const group = installed.deploymentGroups.find((row: any) => row.enabled && row.clientDialectId === RESPONSES && row.operations.length === 1
    && singleWireOperation<any>(row).providerDialectId === RESPONSES && hosts(row).length === 2 && !takesCaller(hosts(row)[0]) && takesCaller(hosts(row)[1]));
  assert.ok(group, 'a Responses Group whose first host has no field for a caller and whose second does');
  const authority = retainAuthorityClosure(installed, [group.groupId]);
  const [refusing, taking] = hosts(group);
  const cases: any[] = [];
  for (const [delivery, stream] of [['create', false], ['stream', true]] as const) for (const fidelity of ['strict', 'best_effort']) {
    const call = { operation: `responses.${delivery}`, fidelity, input: { model: group.publicModelId, store: false, input } };
    cases.push({
      name: `a program's call goes to the host that takes its caller ${fidelity} ${delivery}`, ...call, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
      fixtures: [nativeFixture({ dialect: RESPONSES, upstreamModelId: taking.upstreamModelId }, stream)], accepted: true, calls: 1,
      checkGateway: ({ upstream }: ReferenceRun) => {
        const sent = upstream[0]!.body as any;
        assert.equal(sent.model, taking.upstreamModelId);
        assert.deepEqual(sent.input.map((item: any) => item.caller), [undefined, program.caller, program.caller]);
      },
    });
    cases.push({
      name: `a program's call is refused on a host with no field for its caller ${fidelity} ${delivery}`, ...call, providers: [refusing.providerId],
      nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': refusing.providerId }, fixtures: [], accepted: false, calls: 0, errorStatus: 422,
      checkGateway: ({ golden }: ReferenceRun) => assert.match(JSON.stringify(golden.outcome), /\$\.input\[1\]\.caller, \$\.input\[2\]\.caller/u),
    });
  }
  return { authority, cases };
}

export const REPLAYED_CALLER_FAMILY: DifferentialFamily = {
  family: 'replayed-caller', modes: ['embedded', 'gateway-client'], test: "all SDK paths send a program's tool call to a host that takes its caller, and refuse it on one that doesn't", build,
};
