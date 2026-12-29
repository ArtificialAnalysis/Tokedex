// A few promises checked on every deployment of the installed catalogue, for
// what one model's or host's own facts can break: a reasoning effort arrives as
// asked, or the caller is told, and an instruction means the same wherever the
// client API lets a caller put it.
import { REASONING_EFFORTS } from '@tokedex/core';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { afterAll, describe, expect, test } from 'vitest';

import { createCompiledGatewayApp } from './app.js';
import { fixtureCredentials, installedCatalogue, prepareAuthorities } from './parity/authority.fixtures.js';
import { PARITY_API_KEY, parityGatewayDeps } from './parity/gateway.fixtures.js';
import { CLIENTS } from './parity/request-matrix.fixtures.js';
import { nativeFixture } from './parity/upstream.fixtures.js';

await prepareAuthorities();
const source = installedCatalogue().compiled;
const deployments = new Map<string, any>(source.deployments.map((row: any) => [row.deploymentId, row]));

/** How each client API asks for an effort, and the places it takes an instruction. */
const ASKS: Readonly<Record<string, { readonly effort: (effort: string) => Readonly<Record<string, unknown>>; readonly instructed: readonly Readonly<Record<string, unknown>>[] }>> = {
  'openai.chat-completions': { effort: (effort) => ({ reasoning_effort: effort }),
    instructed: ['system', 'developer'].map((role) => ({ messages: [{ role, content: 'Be brief.' }, { role: 'user', content: 'Reply ready.' }] })) },
  'openai.responses': { effort: (effort) => ({ reasoning: { effort } }),
    instructed: [{ instructions: 'Be brief.', input: 'Reply ready.' }, ...['system', 'developer'].map((role) => ({ input: [{ role, content: 'Be brief.' }, { role: 'user', content: 'Reply ready.' }] }))] },
  'anthropic.messages': { effort: (effort) => (effort === 'none' ? { thinking: { type: 'disabled' } } : { output_config: { effort } }),
    instructed: ['Be brief.', [{ type: 'text', text: 'Be brief.' }]].map((system) => ({ system })) },
};

let answer: unknown;
let sent: Readonly<Record<string, unknown>> | undefined;
const upstream = async (_input: unknown, init?: { readonly body?: unknown }): Promise<Response> => {
  sent = JSON.parse(await new Response(init?.body as string).text()) as Readonly<Record<string, unknown>>;
  return Response.json(answer);
};
const { app, runtime } = createCompiledGatewayApp(parityGatewayDeps(source, fixtureCredentials(source, 'upstream-fixture-key'), upstream));
afterAll(() => runtime.close());

/** A host reviewed as not thinking unless asked: turning reasoning off is leaving it out. */
const OFF_BY_DEFAULT = 'behavior.chat.reasoning-off-by-default.v1';
/** A host reviewed as taking an effort and ignoring it, which the caller must be told. */
const UNHONOURED = 'provider.degradation.reasoning.effort_unhonoured';

interface Outcome { readonly served: boolean; readonly sent: Readonly<Record<string, unknown>> | undefined; readonly changed: readonly string[] }

/** Every effort in a provider's request, wherever its API keeps one. */
const effortsIn = (value: unknown): readonly string[] => (typeof value !== 'object' || value === null ? [] : Object.entries(value).flatMap(([name, member]) =>
  (typeof member === 'string' && /^(?:reasoning_effort|effort|thinkingLevel|thinking_level)$/u.test(name) ? [member.toLowerCase()] : effortsIn(member))));

describe.each(Object.keys(ASKS))('%s', (dialect) => {
  const { effort, instructed } = ASKS[dialect]!;
  const { path, base } = CLIENTS[dialect]!;
  const members = source.deploymentGroups.filter((group: any) => group.enabled && group.clientDialectId === dialect)
    .flatMap((group: any) => group.deploymentIds.map((id: string) => ({ group, deployment: deployments.get(id)! })))
    // A host that exchanges its key for a token first has no replayed exchange.
    .filter(({ deployment }: any) => deployment.enabled && deployment.operations.every((row: any) => row.authProfile?.type !== 'oauth2-jwt-bearer'));

  async function each(check: (send: (fields: Readonly<Record<string, unknown>>) => Promise<Outcome>, facts: readonly string[]) => Promise<readonly string[]>): Promise<readonly string[]> {
    const broken: string[] = [];
    for (const { group, deployment } of members) {
      const operation = deployment.operations.find((row: any) => row.operationId === memberSlice<any>(group, deployment).operationId);
      answer = (nativeFixture({ dialect: operation.providerDialectId, upstreamModelId: deployment.upstreamModelId }, false) as { readonly json: unknown }).json;
      const send = async (fields: Readonly<Record<string, unknown>>): Promise<Outcome> => {
        sent = undefined;
        const response = await app.fetch(new Request(`http://gateway.test${path(group.publicModelId)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${PARITY_API_KEY}`, 'x-tokedex-provider': deployment.providerId, 'x-tokedex-fidelity-policy': 'best_effort' },
          body: JSON.stringify({ model: group.publicModelId, ...base, ...fields }),
        }));
        const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { readonly degradations?: readonly { readonly path: string; readonly code: string }[] };
        if (!response.ok && response.status !== 422 && response.status !== 400) broken.push(`${group.publicModelId} on ${deployment.providerId}: ${response.status} ${await response.text()}`);
        return { served: response.ok, sent, changed: (report.degradations ?? []).map(({ path: where, code }) => `${where} ${code}`) };
      };
      broken.push(...(await check(send, operation.effectiveBehaviorBindings.map((row: any) => row.behaviorContractId))).map((what) => `${group.publicModelId} on ${deployment.providerId}: ${what}`));
    }
    return broken;
  }

  test('an effort arrives as asked, or the caller is told', async () => {
    expect(await each(async (send, facts) => {
      const plain = await send({});
      const wrong: string[] = [];
      for (const asked of REASONING_EFFORTS) {
        const { served, sent: body, changed } = await send(effort(asked));
        if (!served) continue;
        const told = changed.some((change) => /reasoning|effort|thinking/iu.test(change));
        const arrived = effortsIn(body).includes(asked);
        if (asked === 'none' && facts.includes(OFF_BY_DEFAULT)) continue;
        if (arrived && told && !changed.some((change) => change.endsWith(UNHONOURED))) wrong.push(`${asked} arrived, and was reported as ${changed.join(', ')}`);
        if (!arrived && !told && JSON.stringify(body) === JSON.stringify(plain.sent)) wrong.push(`${asked} was left out without a word`);
      }
      return wrong;
    })).toEqual([]);
  });

  test('an instruction means the same wherever the caller puts it', async () => {
    expect(await each(async (send) => {
      const wrong: string[] = [];
      for (const [what, fields] of [['alone', {}], ['with reasoning off', effort('none')]] as const) {
        const outcomes = [];
        for (const place of instructed) outcomes.push(await send({ ...place, ...fields }));
        const [first, ...others] = outcomes.map(({ served, changed }) => JSON.stringify([served, changed]));
        if (others.some((other) => other !== first)) wrong.push(`${what}: ${[first, ...others].join(' or ')}`);
      }
      return wrong;
    })).toEqual([]);
  });
});
