// Every field of the SDKs' own request type, on every provider API, through
// the engine and through each provider client alone. TypeScript is the
// reference: conformance/parity/canonical-requests.v1.json holds what it sends,
// reports and refuses, and the Python and Rust SDKs replay the same requests.
// What they do differently is listed in parity/canonical-differences.json.
import { describe, expect, test } from 'vitest';

import { prepareAuthorities } from './parity/authority.fixtures.js';
import { CANONICAL_REQUESTS, canonicalCredentials, canonicalSender, cellName, providerApis, providerClients, runName, SIGNING_KEY, type CanonicalCell, type CanonicalOutcome, type Run } from './parity/canonical-cells.fixtures.js';
import { knownDifferences } from './parity/canonical-differences.fixtures.js';
import { canonicalRequests, PLAIN, type CanonicalRow } from './parity/canonical-requests.fixtures.js';
import { PARITY_OWNER_KEY } from './parity/gateway.fixtures.js';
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

const requests = new Map<string, Body>();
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
    const run = async ({ name, request }: CanonicalRow, runs: readonly Run[]): Promise<void> => {
      const outcomes = new Map<string, { readonly runs: string[]; readonly outcome: object }>();
      for (const each of runs) {
        const differs = differences.take(cellName(cell), name, each);
        const outcome = { ...compact(await send(request, each), each), ...(differs === undefined ? {} : { differs }) };
        const key = JSON.stringify(outcome);
        if (!outcomes.has(key)) outcomes.set(key, { runs: [], outcome });
        outcomes.get(key)!.runs.push(runName(each));
      }
      expect(requests.get(name) ?? request, `${name} names one request`).toEqual(request);
      requests.set(name, request);
      for (const { runs: names, outcome } of outcomes.values()) recorded.push({ request: name, runs: names, ...outcome });
    };
    let placed: CanonicalRow | undefined;
    for (const row of rows) {
      const strict = await send(row.request, { call: 'strict' });
      // Best effort only adds approximations: what strict serves, it serves the same way.
      const best = served(strict) ? strict : await send(row.request, { call: 'best_effort' });
      if (!served(strict) && served(best)) placed ??= row;
      let isNew = first || row.name === PLAIN;
      for (const [policy, outcome] of [['strict', strict], ['best_effort', best]] as const) {
        const seen = known.get(`${cell.api} ${row.name} ${policy}`) ?? new Set<string>();
        const what = change(outcome, plain.get(`call=${policy}`)!, cell);
        if (!seen.has(what)) isNew = true;
        known.set(`${cell.api} ${row.name} ${policy}`, seen.add(what));
      }
      if (isNew) await run(row, RUNS);
    }
    if (first) for (const row of [rows[0]!, ...(placed === undefined ? [] : [placed])]) await run(row, PLACEMENTS);
    files.set(cellName(cell), { ...cell, stream, rows: recorded });
  }
}

describe('the SDKs replay every canonical request', () => {
  test.each([['through the engine', apis], ['through a provider client alone', clients]] as const)('%s', async (_route, cells) => {
    await record(cells);
  });

  test('and differ only where they did before', () => {
    expect(differences.unused(), 'a listed difference names a request its cell no longer sends').toEqual([]);
  });

  test('from the file they read', async () => {
    const line = (entries: readonly (readonly [string, unknown])[], indent: string) => entries.map(([name, value]) => `${indent}${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(',\n');
    const cells = [...files].map(([name, { rows, ...cell }]: [string, any]) => `    ${JSON.stringify(name)}: ${JSON.stringify(cell).slice(0, -1)}, "rows": [\n${rows.map((row: unknown) => `      ${JSON.stringify(row)}`).join(',\n')}\n    ]}`).join(',\n');
    const text = `{\n${line([['schemaVersion', 'parity-canonical-requests.v1'], ['authority', 'provider-apis'], ['ownerKey', PARITY_OWNER_KEY], ['signingKey', SIGNING_KEY], ...Object.entries(canonicalCredentials())], '  ')},\n  "requests": {\n${line([...requests], '    ')}\n  },\n  "cells": {\n${cells}\n  }\n}\n`;
    await expect(text).toMatchFileSnapshot(CANONICAL_REQUESTS);
  });
});
