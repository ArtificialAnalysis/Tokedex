// Every field of the SDKs' own request type, on every provider API, through
// the engine and through each provider client alone. TypeScript is the
// reference: conformance/parity/canonical-requests.v1.json holds what it sends,
// reports and refuses, and the Python and Rust SDKs replay the same requests.
// What they do differently is listed in parity/canonical-differences.json.
//
// Every kind of answer goes back too, whole and streamed, as the history of
// the next request. That request is served, and holds what the provider said
// as it said it. parity/replayed-answer-decisions.fixtures.ts lists the rest.
import { describe, expect, test } from 'vitest';

import { prepareAuthorities } from './parity/authority.fixtures.js';
import { CANONICAL_REQUESTS, canonicalCredentials, canonicalSender, cellName, providerApis, providerClients, runName, SIGNING_KEY, type CanonicalCell, type CanonicalOutcome, type Run } from './parity/canonical-cells.fixtures.js';
import { knownDifferences } from './parity/canonical-differences.fixtures.js';
import { canonicalRequests, PLAIN, type CanonicalRow } from './parity/canonical-requests.fixtures.js';
import { PARITY_OWNER_KEY } from './parity/gateway.fixtures.js';
import { REPLAYED_ANSWER_DECISIONS } from './parity/replayed-answer-decisions.fixtures.js';
import { answeredRequests, type ProviderAnswer, type Said } from './parity/replayed-answers.fixtures.js';
import { POLICIES } from './parity/request-matrix.fixtures.js';

await prepareAuthorities();
const { cells: apis, models } = providerApis();
const clients = providerClients();
const open = canonicalSender();
const differences = knownDifferences();

type Body = Readonly<Record<string, unknown>>;
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const served = (outcome: CanonicalOutcome): outcome is Extract<CanonicalOutcome, { readonly sent: unknown }> => 'sent' in outcome;

/** Each policy on the call for a whole answer, and on the request for a stream. */
const RUNS: readonly Run[] = [...POLICIES.map((call): Run => ({ call })), ...POLICIES.map((request): Run => ({ request, stream: true }))];
/** Every way to set a policy on the request, the call, both or neither. */
const PLACEMENTS: readonly Run[] = [undefined, ...POLICIES].flatMap((request) => [undefined, ...POLICIES].flatMap((call) => [undefined, true as const].map((stream): Run => ({ ...(request === undefined ? {} : { request }), ...(call === undefined ? {} : { call }), ...(stream === undefined ? {} : { stream }) }))))
  .filter((run) => !RUNS.some((each) => runName(each) === runName(run)));

/** What a request changes about the plain question's outcome, without the names that differ between hosts. */
function change(outcome: CanonicalOutcome, plain: CanonicalOutcome, { provider, api, model }: CanonicalCell): string {
  const named = (value: unknown) => JSON.stringify(value).replaceAll(JSON.stringify(model), '"$model"').replaceAll(JSON.stringify(models.get(`${provider} ${api}`) ?? model), '"$model"').replaceAll(JSON.stringify(provider), '"$provider"');
  if (!served(outcome) || !served(plain)) return named(outcome);
  return named({ ...outcome, sent: Object.fromEntries(Object.entries(outcome.sent).filter(([key, value]) => !same(value, plain.sent[key]))), without: Object.keys(plain.sent).filter((key) => !(key in outcome.sent)), told: outcome.told?.filter((entry) => plain.told?.includes(entry) !== true) });
}

/** Members whose names and order don't matter, and that say nothing of what the model said. */
const plainly = (value: unknown): unknown => (Array.isArray(value) ? value.map(plainly) : typeof value !== 'object' || value === null ? value
  : Object.fromEntries(Object.entries(value).filter(([name, member]) => member !== null && name !== 'status' && name !== 'created_by').sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, member]) => [name, plainly(member)])));
/** Whether a request holds a part of an answer, with every member it came with. */
function holds(sent: unknown, said: Said): boolean {
  if (typeof said === 'string') return JSON.stringify(sent).includes(JSON.stringify(said).slice(1, -1));
  const wanted = Object.entries(plainly(said) as Body);
  const within = (at: unknown): boolean => typeof at === 'object' && at !== null
    && (!Array.isArray(at) && wanted.every(([name, member]) => same((at as Body)[name], member)) || Object.values(at).some(within));
  return within(plainly(sent));
}

/** Where each kind of answer didn't go back as it came, by what happened to it. */
const replays = new Map<string, Map<string, Set<string>>>();
/** The kinds of answer some request asked for. */
const answered = new Set<string>();
const places = new Map<string, string[]>();
const place = ({ provider, client }: CanonicalCell): string => (client === undefined ? provider : `${provider} alone`);
function note(cell: CanonicalCell, kind: string, outcomes: readonly (readonly [string, CanonicalOutcome])[], parts: readonly Said[], plain: ReadonlyMap<string, CanonicalOutcome>): void {
  const happened = outcomes.flatMap(([policy, outcome]): readonly string[] => {
    // A request that can't ask for the answer is judged as a request, with every other.
    if ('unasked' in outcome) return [];
    answered.add(kind);
    if ('unanswered' in outcome) return ['never reaches the caller'];
    if (!served(outcome)) return ['refused'];
    if (parts.every((part) => holds(outcome.sent, part))) return ['whole'];
    const asked = plain.get(`call=${policy}`)!;
    return [outcome.told?.some((entry) => !served(asked) || asked.told?.includes(entry) !== true) === true ? 'changed, and the caller is told' : 'changed'];
  });
  const [strict, best = strict] = happened;
  if (strict === undefined || (strict === 'whole' && best === 'whole')) return;
  const what = strict === best ? best : `${best}, or ${strict} under strict`;
  const seen = replays.get(what) ?? new Map<string, Set<string>>();
  replays.set(what, seen.set(kind, (seen.get(kind) ?? new Set()).add(place(cell))));
}
/** The places as the ledger names them: every one an API has through the engine or alone, or the few that differ. */
function named(where: ReadonlySet<string>, api: string): string {
  const [engine, alone] = [false, true].map((client) => places.get(api)!.filter((name) => name.endsWith(' alone') === client)).map((all, client) => {
    const [found, others] = [all.filter((name) => where.has(name)), all.filter((name) => !where.has(name))];
    const every = client === 0 ? 'every host' : 'every client alone';
    return all.length < 3 || found.length <= others.length ? found.join(', ') : others.length === 0 ? every : `${every} but ${others.join(', ')}`;
  });
  return [engine, alone].filter((text) => text !== '').join('; ');
}

const requests = new Map<string, Body>();
const answers = new Map<string, ProviderAnswer>();
const files = new Map<string, unknown>();

/** Runs every request on the first cell of each provider API, and on the others those that do something new there. */
async function record(cells: readonly CanonicalCell[]): Promise<void> {
  const known = new Map<string, Set<string>>();
  const covered = new Set<string>();
  for (const cell of cells) {
    const send = open(cell);
    const first = !covered.has(cell.api);
    covered.add(cell.api);
    const rows = canonicalRequests(cell.api);
    const plain = new Map<string, CanonicalOutcome>();
    for (const run of RUNS) plain.set(runName(run), await send(rows[0]!.request, run));
    const streamed = plain.get('request=strict stream')!, whole = plain.get('call=strict')!;
    /** What asking for a stream adds to the plain question. */
    const stream = served(streamed) && served(whole) ? Object.fromEntries(Object.entries(streamed.sent).filter(([key, value]) => !same(value, whole.sent[key]))) : {};
    const compact = (outcome: CanonicalOutcome, run: Run): CanonicalOutcome => {
      if (run.stream === undefined || !served(outcome)) return outcome;
      const sent = Object.fromEntries(Object.entries(outcome.sent).filter(([key, value]) => !same(value, stream[key])));
      expect({ ...stream, ...sent }, `${cellName(cell)}: a stream adds what it adds to the plain question`).toEqual(outcome.sent);
      return { ...outcome, sent };
    };
    const recorded: unknown[] = [];
    const run = async ({ name, request }: CanonicalRow, runs: readonly Run[], answer?: ProviderAnswer): Promise<void> => {
      const outcomes = new Map<string, { readonly runs: string[]; readonly outcome: object }>();
      for (const each of runs) {
        const did = await send(request, each, answer);
        const differs = differences.take(cellName(cell), name, each, served(did));
        const outcome = { ...compact(did, each), ...(differs === undefined ? {} : { differs }) };
        const key = JSON.stringify(outcome);
        if (!outcomes.has(key)) outcomes.set(key, { runs: [], outcome });
        outcomes.get(key)!.runs.push(runName(each));
      }
      expect(requests.get(name) ?? request, `${name} names one request`).toEqual(request);
      requests.set(name, request);
      for (const { runs: names, outcome } of outcomes.values()) recorded.push({ request: name, runs: names, ...outcome });
    };
    /** Whether a request does something on this cell that it did on none before. */
    const changes = (name: string, outcomes: readonly (readonly [string, CanonicalOutcome])[]): boolean => outcomes.filter(([policy, outcome]) => {
      const key = `${cell.api} ${name} ${policy}`, seen = known.get(key) ?? new Set<string>(), what = change(outcome, plain.get(`call=${policy}`)!, cell);
      known.set(key, seen);
      return !seen.has(what) && seen.add(what);
    }).length > 0;
    let placed: CanonicalRow | undefined;
    for (const row of rows) {
      const strict = await send(row.request, { call: 'strict' });
      // Best effort only adds approximations: what strict serves, it serves the same way.
      const best = served(strict) ? strict : await send(row.request, { call: 'best_effort' });
      if (!served(strict) && served(best)) placed ??= row;
      if (changes(row.name, [['strict', strict], ['best_effort', best]]) || row.name === PLAIN) await run(row, RUNS);
    }
    places.set(cell.api, [...places.get(cell.api) ?? [], place(cell)]);
    const runs = RUNS.filter((each) => each.stream === undefined || served(streamed));
    for (const { name, kind, request, answer, holds: parts } of answeredRequests(cell)) {
      const outcomes: (readonly [string, CanonicalOutcome])[] = [];
      for (const policy of POLICIES) {
        const whole = await send(request, { call: policy }, answer);
        outcomes.push([policy, whole]);
        if (!served(streamed)) continue;
        const unstreamed = (outcome: CanonicalOutcome) => (served(outcome) ? { ...outcome, sent: Object.fromEntries(Object.entries(outcome.sent).filter(([key]) => !(key in stream))) } : outcome);
        expect(unstreamed(await send(request, { request: policy, stream: true }, answer)), `${cellName(cell)}: ${name}, streamed under ${policy}, asks the same next as the whole answer`).toEqual(unstreamed(whole));
      }
      note(cell, kind, outcomes, parts, plain);
      if (!changes(name, outcomes)) continue;
      answers.set(name, answer);
      await run({ name, request }, runs, answer);
    }
    if (first) for (const row of [rows[0]!, ...(placed === undefined ? [] : [placed])]) await run(row, PLACEMENTS);
    files.set(cellName(cell), { ...cell, stream, rows: recorded });
  }
}

describe('the SDKs replay every canonical request', () => {
  test.each([['through the engine', apis], ['through a provider client alone', clients]] as const)('%s', async (_route, cells) => {
    await record(cells);
  });

  test('and every answer goes back as it came, unless a decision says otherwise', () => {
    const found = [...replays].flatMap(([what, kinds]) => [...kinds].map(([kind, where]) => `${kind}: ${what}: ${named(where, /\(([^)]+)\)$/u.exec(kind)![1]!)}`)).toSorted();
    // Fix what appears here. Remove a row that no longer does.
    expect(found).toEqual(REPLAYED_ANSWER_DECISIONS.flatMap(({ api, kinds, what, where }) => kinds.map((kind) => `${kind} (${api}): ${what}: ${where}`)).toSorted());
    const kinds = [...places.keys()].flatMap((api) => answeredRequests({ api }).map(({ kind }) => kind));
    expect(kinds.filter((kind) => !answered.has(kind)), 'an answer no request could ask for').toEqual([]);
  });

  test('and differ only where they did before', () => {
    expect(differences.unused(), 'a listed difference names a request its cell no longer sends').toEqual([]);
    expect(differences.misfiled(), 'a request one SDK serves and another refuses is fixed, or is a decision for the maintainers').toEqual([]);
  });

  test('from the file they read', async () => {
    const line = (entries: readonly (readonly [string, unknown])[], indent: string) => entries.map(([name, value]) => `${indent}${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(',\n');
    const cells = [...files].map(([name, { rows, ...cell }]: [string, any]) => `    ${JSON.stringify(name)}: ${JSON.stringify(cell).slice(0, -1)}, "rows": [\n${rows.map((row: unknown) => `      ${JSON.stringify(row)}`).join(',\n')}\n    ]}`).join(',\n');
    const text = `{\n${line([['schemaVersion', 'parity-canonical-requests.v1'], ['authority', 'provider-apis'], ['ownerKey', PARITY_OWNER_KEY], ['signingKey', SIGNING_KEY], ...Object.entries(canonicalCredentials())], '  ')},\n  "requests": {\n${line([...requests], '    ')}\n  },\n  "answers": {\n${line([...answers], '    ')}\n  },\n  "cells": {\n${cells}\n  }\n}\n`;
    await expect(text).toMatchFileSnapshot(CANONICAL_REQUESTS);
  });
});
