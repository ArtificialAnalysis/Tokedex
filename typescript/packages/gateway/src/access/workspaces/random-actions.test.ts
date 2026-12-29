// Random admin actions by random people, and what must hold after each one,
// whatever led there: no key outlives the workspace or the person it hangs on or
// does more than that person may, nobody adds to what they hold, nothing enters
// an archived workspace, a sign-out everywhere ends personal tokens, a reply
// names nothing out of the caller's reach, and a dry run writes nothing.
// A failure prints its seed and the actions so far.
import { afterEach, describe, expect, test } from 'vitest';

import type { AccessHarness } from '../control-plane.fixtures.js';
import { bearer, signIn } from '../control-plane.fixtures.js';
import { api, as, BOB, DAN, DAY_MS, json, master, ok, PRIYA, reviewThenApply, setUpNorthwind, TARIQ, workspacesHarness, type Body } from './workspaces.fixtures.js';

// Few of each, so that actions land on what earlier ones changed.
const PEOPLE = [PRIYA, BOB, TARIQ, DAN] as const;
type Person = (typeof PEOPLE)[number];
const SEEDS = [1, 2, 3, 4, 5, 6];
const STEPS = 150;

/** mulberry32: the same actions for a seed on every machine. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Token { readonly id: string; readonly token: string; readonly kind: 'inference' | 'personal' | 'admin'; readonly holder: Person; readonly workspaceId: string | null }
interface Act { readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; readonly path: string; readonly body?: Body; readonly minted?: Pick<Token, 'kind' | 'workspaceId'> }

let open: AccessHarness | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

/** One action by name, for whoever is asked to do it. */
function actions(pick: <T>(from: readonly T[]) => T, now: () => number, workspaces: readonly string[], tokens: readonly Token[]): Readonly<Record<string, (actor: Person) => Act>> {
  const V1 = '/control/v1';
  const later = () => pick([undefined, new Date(now() + pick([20, 200]) * DAY_MS).toISOString()]);
  const key = () => { const { kind, id } = pick(tokens); return `${V1}/${kind === 'inference' ? 'inference' : 'management'}-keys/${id}`; };
  const roles = () => Array.from({ length: pick([0, 1, 1, 2]) }, () => {
    const expiresAt = later();
    const place = pick([{ role: pick(['owner', 'admin', 'viewer', 'member']) }, { role: pick(['workspace_admin', 'workspace_developer', 'workspace_viewer']), scope: { workspaceId: pick(workspaces) } }]);
    return { ...place, ...(expiresAt === undefined ? {} : { expiresAt }) };
  });
  return {
    'mint a workspace key': () => { const workspaceId = pick(workspaces); return { method: 'POST', path: `${V1}/inference-keys`, body: { name: 'app', owner: { kind: 'service', workspaceId }, allowedModels: null }, minted: { kind: 'inference', workspaceId } }; },
    'mint a key of their own': (actor) => { const workspaceId = pick(workspaces); return { method: 'POST', path: `${V1}/inference-keys`, body: { name: 'mine', owner: { kind: 'personal', userId: actor, workspaceId }, allowedModels: null }, minted: { kind: 'inference', workspaceId } }; },
    'mint a personal token': () => ({ method: 'POST', path: `${V1}/management-keys`, body: { name: 'cli', personal: true, preset: pick(['admin', 'viewer']), expiresIn: '30d' }, minted: { kind: 'personal', workspaceId: null } }),
    'mint an admin key': () => { const workspaceId = pick(workspaces); return { method: 'POST', path: `${V1}/management-keys`, body: { name: 'ops', preset: pick(['workspace-admin', 'workspace-key-manager']), scope: { workspaceIds: [workspaceId] }, owner: { kind: 'service', workspaceId }, expiresIn: '30d' }, minted: { kind: 'admin', workspaceId } }; },
    'rotate a key': () => ({ method: 'POST', path: `${key()}/rotate`, body: { grace: pick(['now', '1h']) } }),
    'disable or enable a key': () => ({ method: 'POST', path: `${key()}/${pick(['disable', 'enable'])}` }),
    'revoke a key': () => ({ method: 'POST', path: `${key()}/revoke`, body: {} }),
    'change roles': () => ({ method: 'PUT', path: `${V1}/users/${pick(PEOPLE)}/role-assignments`, body: { assignments: roles() } }),
    'change their own roles': (actor) => ({ method: 'PUT', path: `${V1}/users/${actor}/role-assignments`, body: { assignments: roles() } }),
    'disable or enable a person': () => ({ method: 'POST', path: `${V1}/users/${pick(PEOPLE)}/${pick(['disable', 'enable', 'enable'])}` }),
    'sign a person out everywhere': () => ({ method: 'DELETE', path: `${V1}/users/${pick(PEOPLE)}/sessions` }),
    'invite someone': () => { const workspaceId = pick(workspaces); return { method: 'POST', path: `${V1}/invites`, body: { target: { workspaceId, role: pick(['admin', 'developer', 'viewer']) } } }; },
    'pause or resume a workspace': () => ({ method: 'POST', path: `${V1}/workspaces/${pick(workspaces)}/${pick(['pause', 'resume'])}`, body: {} }),
    'archive or restore a workspace': () => ({ method: 'POST', path: `${V1}/workspaces/${pick(workspaces)}/${pick(['archive', 'archive', 'restore'])}`, body: {} }),
    "set a workspace's rules": () => ({ method: 'PUT', path: `${V1}/workspaces/${pick(workspaces)}/rules`, body: { rules: pick([{}, { maxKeyLifetimeDays: 30 }]) } }),
    "set a workspace's guardrail": () => ({ method: 'PUT', path: `${V1}/workspaces/${pick(workspaces)}/guardrail`, body: { guardrail: pick([{}, { maxKeyLifetimeDays: 90 }]) } }),
    'change what a workspace is called': () => ({ method: 'PATCH', path: `${V1}/workspaces/${pick(workspaces)}`, body: { name: `Renamed ${pick([1, 2, 3])}` } }),
  };
}

const done = new Map<string, number>();

describe.each(SEEDS)('random admin actions, seed %i', (seed) => {
  test('leave the access rules standing', async () => {
    const harness = open = await workspacesHarness();
    const { search, support, sandbox, priya } = await setUpNorthwind(harness);
    const random = randomFrom(seed);
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const workspaces = [search, support, sandbox];
    // Administrators whose roles have an end, and an archived workspace.
    const ends = new Date(harness.now + 40 * DAY_MS).toISOString();
    await ok(await priya.put(`/control/v1/users/${BOB}/role-assignments`, { assignments: [{ role: 'admin', expiresAt: ends }] }));
    await ok(await priya.put(`/control/v1/users/${TARIQ}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_admin', scope: { workspaceId: support }, expiresAt: ends }] }));
    await reviewThenApply((query, extra) => priya.post(`/control/v1/workspaces/${sandbox}/archive${query}`, { ...extra }));
    const tokens: Token[] = [];
    const ended = new Set<string>();
    const log: string[] = [];
    const model = () => harness.runtime.service.model();
    const lastDay = (person: Person) => Math.max(0, ...(model().identity.assignments.get(person) ?? []).filter(({ expiresAt }) => expiresAt === null || expiresAt > harness.now).map(({ expiresAt }) => expiresAt ?? Infinity));
    const permissionsIn = (me: Body): ReadonlySet<string> => new Set(me['permissions'] as readonly string[] | undefined);
    const permissions = async (person: Person) => permissionsIn(await json(await (await as(harness, person)).get('/control/v1/me')));
    const use = ({ kind, token }: Token) => harness.request(kind === 'inference' ? '/v1/models' : '/control/v1/me', { headers: bearer(token) });
    let archived: ReadonlySet<string> = new Set();

    for (const holder of [PRIYA, BOB]) {
      const minted = await ok(await (await as(harness, holder)).post('/control/v1/management-keys', { name: 'cli', personal: true, preset: 'viewer', expiresIn: '30d' }), 201);
      tokens.push({ id: String(minted['id']), token: String(minted['token']), kind: 'personal', holder, workspaceId: null });
    }
    for (const workspaceId of [search, support]) {
      const minted = await json(await priya.post('/control/v1/inference-keys', { name: 'first', owner: { kind: 'service', workspaceId }, allowedModels: null }));
      tokens.push({ id: String(minted['id']), token: String(minted['token']), kind: 'inference', holder: PRIYA, workspaceId });
    }
    // Search's rules flag the key it already has, which only Search's own people may read.
    await reviewThenApply((query, extra) => priya.put(`/control/v1/workspaces/${search}/rules${query}`, { rules: { maxKeyLifetimeDays: 30 }, ...extra }));

    for (let step = 0; step < STEPS; step += 1) {
      const active = PEOPLE.filter((person) => model().identity.users.get(person)?.status === 'active');
      // Most actions need an administrator, so half the time it is one of those who may.
      const able = active.filter((person) => (model().identity.assignments.get(person) ?? []).some(({ role }) => ['owner', 'admin', 'workspace_admin'].includes(role)));
      const actor = pick(able.length > 0 && random() < 0.75 ? able : active);
      const name = pick(Object.keys(actions(pick, () => harness.now, workspaces, tokens)));
      const act = actions(pick, () => harness.now, workspaces, tokens)[name]!(actor);
      // A person acts in a page of their own, or with an admin key or token they hold.
      const held = tokens.filter((token) => token.kind !== 'inference' && token.holder === actor);
      const caller = held.length > 0 && random() < 0.3 ? bearer(pick(held).token) : await signIn(harness, actor);
      const send = (path: string, body: Body | undefined) => {
        const call = api(harness, caller);
        return act.method === 'DELETE' ? call.delete(path) : call[act.method.toLowerCase() as 'post' | 'put' | 'patch'](path, body);
      };
      const before = { revision: model().snapshot.revision, lastDay: lastDay(actor), permissions: await permissions(actor) };
      const reach = async () => new Set(((await json(await api(harness, caller).get('/control/v1/workspaces?status=all')))['data'] as readonly Body[] | undefined ?? []).map(({ id }) => String(id)));
      const reached = await reach();

      const dryRun = random() < 0.25;
      let response = await send(`${act.path}${dryRun ? '?dryRun=true' : ''}`, act.body);
      let text = await response.text();
      const digest = !dryRun && response.status === 409 ? /"digest":"([^"]+)"/u.exec(text)?.[1] : undefined;
      if (digest !== undefined) {
        response = await send(act.path, { ...act.body, acknowledge: digest });
        text = await response.text();
      }
      log.push(`${step} ${actor} ${dryRun ? 'dry-runs ' : ''}${name}: ${act.method} ${act.path} ${JSON.stringify(act.body ?? {})} -> ${response.status}`);
      const where = () => `seed ${seed}\n${log.slice(-12).join('\n')}\n${text.slice(0, 400)}`;
      expect(response.status, where()).toBeLessThan(500);
      if (response.ok && !dryRun) done.set(name, (done.get(name) ?? 0) + 1);

      // Only a workspace's own changes have a dry run.
      if (dryRun && act.path.includes('/workspaces/')) expect(model().snapshot.revision, `a dry run writes nothing: ${where()}`).toBe(before.revision);
      const reply = (response.ok && text !== '' ? JSON.parse(text) : {}) as Body;
      if (typeof reply['token'] === 'string') {
        const id = String(reply['id']);
        const rotated = tokens.find((known) => known.id === id);
        tokens.push({ id, token: reply['token'], holder: actor, ...(rotated === undefined ? act.minted! : { kind: rotated.kind, workspaceId: rotated.workspaceId }) });
      }
      if (response.ok && name === 'sign a person out everywhere') {
        for (const signedOut of tokens.filter((known) => known.kind === 'personal' && act.path.includes(known.holder))) ended.add(signedOut.id);
      }

      if (model().identity.users.get(actor)?.status === 'active') {
        expect(lastDay(actor), `nobody lengthens their own access: ${where()}`).toBeLessThanOrEqual(before.lastDay);
        expect([...await permissions(actor)].filter((permission) => !before.permissions.has(permission)), `nobody adds to what they hold: ${where()}`).toEqual([]);
      }
      const named = new Set(text.match(/\bws_[0-9A-Za-z]+/gu) ?? []);
      expect([...named].filter((workspaceId) => !reached.has(workspaceId) && !act.path.includes(workspaceId) && !JSON.stringify(act.body ?? {}).includes(workspaceId)), `a reply names nothing out of the caller's reach: ${where()}`).toEqual([]);

      const places = JSON.stringify(act.body ?? {});
      if (response.ok && !dryRun && !act.path.includes('/workspaces/')) expect([...archived].filter((workspaceId) => places.includes(workspaceId)), `nothing enters an archived workspace: ${where()}`).toEqual([]);
      const list = (await json(await master(harness).get('/control/v1/workspaces?status=all')))['data'] as readonly Body[];
      archived = new Set(list.filter(({ status }) => status === 'archived').map(({ id: workspaceId }) => String(workspaceId)));
      const may = new Map(await Promise.all([...new Set(tokens.map(({ holder }) => holder))].map(async (person) => [person, model().identity.users.get(person)?.status === 'active' ? await permissions(person) : new Set<string>()] as const)));
      for (const known of tokens) {
        const used = await use(known);
        if (used.status !== 200) continue;
        const outlives = ended.has(known.id) || (known.workspaceId !== null && archived.has(known.workspaceId)) || (known.kind !== 'inference' && model().identity.users.get(known.holder)!.status !== 'active');
        expect(outlives, `${known.kind} key ${known.id} outlives its workspace, person or sign-out: ${where()}`).toBe(false);
        if (known.kind !== 'inference') expect([...permissionsIn(await json(used))].filter((permission) => !may.get(known.holder)!.has(permission)), `${known.kind} key ${known.id} does more than ${known.holder} may: ${where()}`).toEqual([]);
      }
      if (random() < 0.1) harness.now += pick([1, 5]) * DAY_MS;
    }
  });
});

test('every action went through at least once', () => {
  expect(Object.keys(actions(<T,>(from: readonly T[]) => from[0]!, () => 0, ['ws'], [{ id: '', token: '', kind: 'inference', holder: PRIYA, workspaceId: null }])).filter((name) => !done.has(name))).toEqual([]);
});
