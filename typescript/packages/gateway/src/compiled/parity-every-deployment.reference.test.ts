// A few promises checked on every deployment of the installed catalogue, for
// what one model's or host's own facts can break: a reasoning effort arrives as
// asked, or the caller is told, an instruction means the same wherever the
// client API lets a caller put it, and best effort serves any conversation, on
// a member of a Group as on the same member alone.
import { REASONING_EFFORTS } from '@tokedex/core';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { afterAll, describe, expect, test } from 'vitest';

import { createCompiledGatewayApp } from './app.js';
import { fixtureCredentials, installedCatalogue, prepareAuthorities, retainAuthorityClosure, servingAlone } from './parity/authority.fixtures.js';
import { PARITY_API_KEY, parityGatewayDeps } from './parity/gateway.fixtures.js';
import { HISTORY_DECIDED, HISTORY_GAPS } from './parity/request-field-gaps.fixtures.js';
import { rowName } from './parity/request-fields.fixtures.js';
import { CLIENTS } from './parity/request-matrix.fixtures.js';
import { nativeFixture } from './parity/upstream.fixtures.js';

await prepareAuthorities();
const source = installedCatalogue().compiled;
const deployments = new Map<string, any>(source.deployments.map((row: any) => [row.deploymentId, row]));

/** A host that exchanges its key for a token first has no replayed exchange. */
const replayable = (deployment: any): boolean => deployment.enabled && deployment.operations.every((row: any) => row.authProfile?.type !== 'oauth2-jwt-bearer');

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
/** Where each provider call went, and whether the first one finds its key refused. */
let calls: string[] = [];
let firstKeyRefused = false;
let clock = Date.UTC(2026, 0, 2);
const upstream = async (input: string | URL | Request, init?: { readonly body?: unknown }): Promise<Response> => {
  calls.push(input instanceof Request ? input.url : String(input));
  if (firstKeyRefused && calls.length === 1) return Response.json({ error: { message: 'fixture invalid key' } }, { status: 401 });
  sent = JSON.parse(await new Response(init?.body as string).text()) as Readonly<Record<string, unknown>>;
  return Response.json(answer);
};
const serve = (authority: any) => {
  const deps = parityGatewayDeps(authority, fixtureCredentials(authority, 'upstream-fixture-key'), upstream);
  return createCompiledGatewayApp({ ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports, now: () => clock } } });
};
const { app, runtime } = serve(source);
afterAll(() => runtime.close());

/** Asks `model` through one client API under best effort. */
const ask = async (gateway: typeof app, dialect: string, model: string, fields: Readonly<Record<string, unknown>>, headers: Readonly<Record<string, string>> = {}): Promise<Response> => {
  const { path, base } = CLIENTS[dialect]!;
  const gemini = dialect === 'google.generate-content';
  return gateway.fetch(new Request(`http://gateway.test${path(model)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'best_effort', ...(gemini ? { 'x-goog-api-key': PARITY_API_KEY } : { authorization: `Bearer ${PARITY_API_KEY}` }), ...headers },
    body: JSON.stringify({ ...(gemini ? {} : { model }), ...base, ...fields }),
  }));
};
const operationOf = (group: any, deployment: any): any => deployment.operations.find((row: any) => row.operationId === memberSlice<any>(group, deployment).operationId);
const answerFrom = (group: any, deployment: any): unknown => (nativeFixture({ dialect: operationOf(group, deployment).providerDialectId, upstreamModelId: deployment.upstreamModelId }, false) as { readonly json: unknown }).json;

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
  const members = source.deploymentGroups.filter((group: any) => group.enabled && group.clientDialectId === dialect)
    .flatMap((group: any) => group.deploymentIds.map((id: string) => ({ group, deployment: deployments.get(id)! })))
    .filter(({ deployment }: any) => replayable(deployment));

  async function each(check: (send: (fields: Readonly<Record<string, unknown>>) => Promise<Outcome>, facts: readonly string[]) => Promise<readonly string[]>): Promise<readonly string[]> {
    const broken: string[] = [];
    for (const { group, deployment } of members) {
      answer = answerFrom(group, deployment);
      const send = async (fields: Readonly<Record<string, unknown>>): Promise<Outcome> => {
        sent = undefined;
        const response = await ask(app, dialect, group.publicModelId, fields, { 'x-tokedex-provider': deployment.providerId });
        const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { readonly degradations?: readonly { readonly path: string; readonly code: string }[] };
        if (!response.ok && response.status !== 422 && response.status !== 400) broken.push(`${group.publicModelId} on ${deployment.providerId}: ${response.status} ${await response.text()}`);
        return { served: response.ok, sent, changed: (report.degradations ?? []).map(({ path: where, code }) => `${where} ${code}`) };
      };
      broken.push(...(await check(send, operationOf(group, deployment).effectiveBehaviorBindings.map((row: any) => row.behaviorContractId))).map((what) => `${group.publicModelId} on ${deployment.providerId}: ${what}`));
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

/** The fields that hold what was said before. */
const HISTORY = /^(?:messages|input|instructions|contents)$/u;
/** Every member of every Group, serving alone: a Group answers for the member that can, not for the one that can't. */
const alone = source.deploymentGroups.filter((group: any) => group.enabled)
  .flatMap((group: any) => group.deploymentIds.filter((id: string) => replayable(deployments.get(id))).map((id: string) => ({ group, deployment: deployments.get(id)! })))
  .map(({ group, deployment }: any, index: number) => {
    const { addressable: _hidden, defaultReasoningSummary: _summary, routing: { whenUnavailableGroupId: _elsewhere, ...routing }, ...copy } = servingAlone(source, group, deployment.deploymentId);
    return { title: `${group.publicModelId} on ${deployment.providerId}`, deployment, of: group, group: { ...copy, routing, groupId: `fixture-alone-${index}`, publicModelId: `fixture-alone-${index}`, discovery: { listed: true } } };
  });
const refusals = new Map<string, { readonly what: string; readonly reason: string; readonly where: string[] }>();
/** What each member of a Group gives up of a conversation when it serves alone, by client API, Group and row. */
interface Shared { readonly dialect: string; readonly model: string; readonly what: string; readonly fields: Readonly<Record<string, unknown>>; readonly members: { readonly group: any; readonly deployment: any; readonly lost: string | undefined }[] }
const shared = new Map<string, Shared>();

/** The kinds of loss a reply reports. Each provider API has its own code for one, so only the last part is compared. */
const lossesIn = (response: Response): string => ((JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { readonly degradations?: readonly { readonly code: string }[] }).degradations ?? [])
  .map(({ code }) => code.slice(code.lastIndexOf('.') + 1)).sort().join();

/** Losses that stop a turn from moving to another provider after a failure, where the first one tried does not have them. */
const STAYS: readonly { readonly loss: string; readonly why: string }[] = [
  { loss: 'foreign_reasoning_state_dropped', why: 'A provider that can read the signed or encrypted reasoning is only busy, so the turn waits for it.' },
];

describe('a conversation', () => {
  const authority = retainAuthorityClosure({ ...source, deploymentGroups: [...source.deploymentGroups, ...alone.map(({ group }: any) => group)] }, alone.map(({ group }: any) => group.groupId));
  const gateway = serve(authority);
  afterAll(() => gateway.runtime.close());

  test.each(Object.keys(CLIENTS))('%s: is served under best effort by every deployment, or its refusal is a decision', async (dialect) => {
    const rows = CLIENTS[dialect]!.rows.filter(({ field, neutral }) => HISTORY.test(field) && !neutral);
    for (const { title, of, group, deployment } of alone.filter((entry: any) => entry.group.clientDialectId === dialect)) {
      answer = answerFrom(group, deployment);
      for (const { field, value, fields } of rows) {
        const name = rowName(field, value);
        const response = await ask(gateway.app, dialect, group.publicModelId, fields);
        const row: Shared = shared.get(`${of.groupId} ${name}`) ?? { dialect, model: of.publicModelId, what: name, fields, members: [] };
        row.members.push({ group: of, deployment, lost: response.ok ? lossesIn(response) : undefined });
        shared.set(`${of.groupId} ${row.what}`, row);
        if (response.ok) continue;
        const said = await response.text();
        expect(response.status, `${title}: ${name}: ${said}`).toBeLessThan(500);
        const what = `${dialect} ${name}`;
        const reason = String((JSON.parse(said) as { readonly error: { readonly message: string } }).error.message).replaceAll(group.publicModelId, 'this model');
        const entry = refusals.get(`${what}: ${reason}`) ?? { what, reason, where: [] };
        entry.where.push(title);
        refusals.set(`${what}: ${reason}`, entry);
      }
    }
  });

  test('reaches a member of a Group whenever that member alone would serve it', async () => {
    // What was said before never narrows a Group to the members that take it best: each is sent what it
    // can take, and what it can't is reported. Members that give up the same are treated the same, so
    // only the others are asked. There is no exception today. One needs its reason here.
    const uneven = [...shared.values()].filter(({ members }) => new Set(members.map(({ lost }) => lost)).size > 1);
    expect(uneven.length).toBeGreaterThan(0);
    const passedOver = new Map<string, string[]>();
    for (const { dialect, model, what, fields, members } of uneven) {
      for (const { group, deployment } of members.filter(({ lost }) => lost !== undefined)) {
        answer = answerFrom(group, deployment);
        const response = await ask(app, dialect, model, fields, { 'x-tokedex-provider': deployment.providerId });
        if (!response.ok) passedOver.set(`${dialect} ${what}`, [...(passedOver.get(`${dialect} ${what}`) ?? []), `${model} on ${deployment.providerId}: ${response.status} ${await response.text()}`]);
      }
    }
    expect([...passedOver].map(([what, where]) => `${what} (${where.length}, such as ${where[0]})`)).toEqual([]);
  });

  test('moves to another member after a failure, unless that one would lose what the first did not', async () => {
    // Members that give up the same are treated the same, so each way in which two members of one Group
    // differ is asked once for a conversation: the first one's key fails, and the other has to answer.
    const asked = new Set<string>();
    const stuck: string[] = [];
    const used = new Set<string>();
    for (const { dialect, model, what, fields, members } of shared.values()) {
      const serving = members.flatMap(({ group, deployment, lost }) => (lost === undefined ? [] : [{ group, deployment, lost: `${lost || 'nothing'} on ${operationOf(group, deployment).providerDialectId}` }]));
      const send = async (to: readonly (typeof serving)[number][]): Promise<{ readonly lost: readonly string[] | undefined; readonly calls: readonly string[] }> => {
        const last = to.at(-1)!;
        const providers = to.map(({ deployment }) => deployment.providerId).join(', ');
        [answer, calls, firstKeyRefused] = [answerFrom(last.group, last.deployment), [], to.length > 1];
        const response = await ask(app, dialect, model, fields, { 'x-tokedex-provider': providers, 'x-tokedex-provider-order': providers });
        [firstKeyRefused, clock] = [false, clock + 3_600_000];
        return { lost: response.ok ? lossesIn(response).split(',') : undefined, calls };
      };
      for (const first of serving) {
        for (const next of serving) {
          const way = `${dialect} ${what}: ${first.lost}, then ${next.lost}`;
          if (first.lost === next.lost || first.deployment.providerId === next.deployment.providerId || asked.has(way)) continue;
          asked.add(way);
          const [before, after, moved] = [await send([first]), await send([next]), await send([first, next])];
          // The Router asks a member that keeps more of some requests first, whatever order the caller gives.
          if (moved.calls[0] === after.calls[0] && before.lost!.some((loss) => !after.lost!.includes(loss))) continue;
          const stays = STAYS.filter(({ loss }) => after.lost!.includes(loss) && !before.lost!.includes(loss));
          for (const { loss } of stays) used.add(loss);
          const expected = stays.length > 0 ? { lost: undefined, calls: before.calls } : { lost: after.lost, calls: [...before.calls, ...after.calls] };
          if (JSON.stringify(moved) !== JSON.stringify(expected)) stuck.push(`${way} (${model} from ${first.deployment.providerId} to ${next.deployment.providerId}): ${JSON.stringify(moved)}`);
        }
      }
    }
    expect(stuck).toEqual([]);
    expect([...used].sort()).toEqual(STAYS.map(({ loss }) => loss).sort());
  });

  test('is refused only where the ledger says so', () => {
    const ledger = [...HISTORY_DECIDED, ...HISTORY_GAPS].flatMap(({ refusal, conversations }) => conversations.map((what) => ({ what, refusal, found: false })));
    const unlisted = [...refusals.values()].filter(({ what, reason }) => {
      const listed = ledger.filter((entry) => entry.what === what && reason.includes(entry.refusal));
      for (const entry of listed) entry.found = true;
      return listed.length === 0;
    });
    // Serve a conversation that appears here: leave out what the provider can't take, and report it.
    expect(unlisted.map(({ what, reason, where }) => `${what}: ${reason} (${where.length}, such as ${where[0]})`)).toEqual([]);
    // Remove a row whose conversation is served.
    expect(ledger.filter(({ found }) => !found).map(({ what, refusal }) => `${what}: ${refusal}`)).toEqual([]);
  });
});
