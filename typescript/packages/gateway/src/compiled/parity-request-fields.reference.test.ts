// Every field of every client API, on every provider protocol. A field that
// asks for something reaches the provider, changes the answer, is reported as
// changed or is refused; one that asks for nothing changes nothing; and conversation items mean the same in
// `instructions` as in `input`. The SDKs
// replay the same requests from conformance/parity/request-fields.v1.json.
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { canonicalJson, CORPUS_ROOT } from '../../../sdk/src/parity.fixtures.js';
import { fixtureCredentials, nativeAuthority, otherProtocols, prepareAuthorities, type Cell } from './parity/authority.fixtures.js';
import { FIXTURE_PROVIDER_KEY } from './parity/corpus.fixtures.js';
import { PARITY_OWNER_KEY } from './parity/gateway.fixtures.js';
import { openCell, POLICIES, type Outcome, type Policy } from './parity/request-matrix.fixtures.js';
import { isCounted, lessOneMember, rowName, withUnlistedMember } from './parity/request-fields.fixtures.js';
import { responseTurns, UNLISTED } from './parity/request-turns.fixtures.js';
import { DECIDED, KNOWN_GAPS, SDK_GAPS, type Gap } from './parity/request-field-gaps.fixtures.js';

await prepareAuthorities();
const data = nativeAuthority();
const others = otherProtocols();
/** The SDKs replay the native authority's cells. */
const cells = [...[...data.cells, data.geminiCell].map((cell: Cell) => ({ cell, source: data, replayed: true })), ...others.cells.map((cell: Cell) => ({ cell, source: others, replayed: false }))]
  .map((entry) => ({ ...entry, title: `${entry.cell.clientDialect} on ${entry.cell.name}` }));

/** What each broken promise means, by the ledger list that records it. */
const found: Record<Gap, Map<string, Map<string, Policy[]>>> = { ignored: new Map(), refusedDefault: new Map(), reportedDefault: new Map(), unlikeInput: new Map(), unlikeCount: new Map() };
const files = new Map<string, unknown>();
const requests = new Set<string>();

const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const served = ({ status }: Outcome): boolean => status < 400;

/** What strict may change: thinking the provider's API has no place for (docs-website/content/sdk/translation.md). */
const STRICT_CHANGES = ['$.messages provider.degradation.chat.reasoning_echo_omitted'];
/** Members that say what leaving them out says, or only label an item for the caller. */
const MEANS_NOTHING = [
  /^openai\.responses .*\[\d+\]\.(?:(?:type|id)=|status="completed"$)/u, /^openai\.chat-completions .*tool_calls\[\d+\]\.type=/u, /^google\.generate-content (?:contents\[\d+\]|systemInstruction)\.role=/u, /json_schema\.name=/u,
];

/** How many tools a provider request declares, Gemini's by the list that holds them. */
const toolsIn = (body: unknown): number => { const { toolConfig, tools = toolConfig?.tools } = body as { readonly tools?: readonly unknown[]; readonly toolConfig?: { readonly tools?: readonly unknown[] } }; return tools?.length ?? 0; };

/** Whether the provider was sent the unlisted member under its own name, some of it inside a string of JSON. */
const sentAsWritten = ({ sent }: Outcome): boolean => Object.entries(UNLISTED).every(([name, value]) => JSON.stringify(sent).replaceAll('\\', '').includes(`"${name}":"${value}"`));

/** The outcome as the SDK drivers compare it. */
/** What the provider was sent, and everything the caller was told of: what changed, then what the provider won't do. */
const recorded = ({ changed, noted, ...outcome }: Outcome): Readonly<Record<string, unknown>> => (outcome.status < 400 ? { sent: outcome.sent[0], ...(changed.length + noted.length === 0 ? {} : { told: [...new Set([...changed, ...noted])].toSorted() }) } : { refused: true });

describe.each(cells)('$title', ({ cell, title, source, replayed }) => {
  test('forwards, reports or refuses what each field asks for, and changes nothing for a default', async () => {
    const { client, answer, send, count, close } = openCell(source, cell);
    const note = (gap: Gap, what: string, policy: Policy): void => {
      const key = `${cell.clientDialect} ${what}`;
      const where = found[gap].get(key) ?? new Map<string, Policy[]>();
      where.set(cell.name, [...where.get(cell.name) ?? [], policy]);
      found[gap].set(key, where);
    };
    const rows: Readonly<Record<string, unknown>>[] = [];
    try {
      const sends = new Map<string, Promise<Record<Policy, Outcome>>>();
      const both = (fields: Readonly<Record<string, unknown>>): Promise<Record<Policy, Outcome>> => {
        const key = JSON.stringify(fields);
        const sending = sends.get(key) ?? (async () => {
          requests.add(`${cell.clientDialect} ${key} on ${cell.name}`);
          const outcomes = { strict: await send(fields, 'strict'), best_effort: await send(fields, 'best_effort') };
          for (const policy of POLICIES) {
            const outcome = outcomes[policy];
            expect(outcome.status, `${key} under ${policy}: a refusal is the client's to fix`).toBeLessThan(500);
            expect(outcome.sent.length, `${key} under ${policy}: requests sent to the provider`).toBe(served(outcome) ? 1 : 0);
            // A tool is a capability, not a hint: no report makes up for leaving one out.
            if (served(outcome) && Array.isArray(fields['tools'])) expect(toolsIn(outcome.sent[0]), `${key} under ${policy}: tools sent`).toBe(fields['tools'].length);
          }
          expect(outcomes.strict.changed.filter((change) => !STRICT_CHANGES.includes(change)), `${key}: strict changes nothing`).toEqual([]);
          // Best effort only adds approximations: what strict serves, it serves the same way.
          if (served(outcomes.strict)) expect([outcomes.best_effort.sent, outcomes.best_effort.changed], key).toEqual([outcomes.strict.sent, outcomes.strict.changed]);
          const row = (policy: Policy): Readonly<Record<string, unknown>> => {
            const differs = Object.entries(SDK_GAPS).filter(([, gaps]) => gaps[`${cell.clientDialect} ${key}`]?.split(', ').some((where) => where === cell.name || where === `${cell.name} under ${policy}`) === true).map(([language]) => language);
            return { fields, ...(differs.length === 0 ? {} : { differs }), ...recorded(outcomes[policy]) };
          };
          if (same(row('strict'), row('best_effort'))) rows.push(row('strict'));
          else for (const policy of POLICIES) rows.push({ fidelity: policy, ...row(policy) });
          return outcomes;
        })();
        sends.set(key, sending);
        return sending;
      };
      for (const { field, value, neutral, without, fields } of client.rows) {
        const [plain, asked] = [await both(without), await both(fields)];
        // Only best effort sends a report, and its notes hold for strict too.
        const what = rowName(field, value);
        const noted = !same(asked.best_effort.noted, plain.best_effort.noted);
        for (const policy of POLICIES) {
          const [before, after] = [plain[policy], asked[policy]];
          if (!neutral) {
            if (served(after) && !noted && same([after.sent, after.changed, after.answer], [before.sent, before.changed, before.answer])) note('ignored', what, policy);
          } else if (served(before)) {
            if (!served(after)) note('refusedDefault', what, policy);
            else if (!same(after.changed, before.changed)) note('reportedDefault', what, policy);
          }
          if (cell.clientDialect === 'anthropic.messages' && isCounted(field)) {
            const counted = await count(fields, policy);
            if (served(counted) !== served(after) || !same(counted.changed, after.changed)) note('unlikeCount', what, policy);
          }
        }
      }
      // Strict keeps everything, so what it serves can't be the same without one of its members.
      // Best effort sends those the same way, and its report names what only the caller sees.
      for (const { field, value, neutral, fields } of client.rows) {
        const asked = await both(fields);
        if (neutral || !served(asked.strict)) continue;
        for (const { member, value: said, fields: less } of lessOneMember(fields, field.split('.')[0]!)) {
          if (MEANS_NOTHING.some((pattern) => pattern.test(`${cell.clientDialect} ${member}=${JSON.stringify(said)}`))) continue;
          const unasked = await send(less, 'best_effort');
          if (served(unasked) && same(unasked, asked.best_effort)) note('ignored', `${member} in ${rowName(field, value)}`, 'strict');
        }
        // A member Tokedex has no name for may ask for anything, so it is sent as the caller wrote it, reported or refused.
        for (const { member, fields: more } of withUnlistedMember(fields, field.split('.')[0]!)) {
          const unlisted = await send(more, 'best_effort');
          const told = !same([unlisted.changed, unlisted.noted], [asked.best_effort.changed, asked.best_effort.noted]);
          if (served(unlisted) && !told && !sentAsWritten(unlisted)) note('ignored', `an unlisted ${member} in ${rowName(field, value)}`, 'strict');
        }
      }
      if (cell.clientDialect === 'openai.responses') for (const [name, items] of Object.entries(responseTurns)) {
        const [input, instructions] = [await both({ input: [...items, ...client.base.input as readonly unknown[]] }), await both({ instructions: items })];
        const codes = (outcome: Outcome) => [served(outcome), outcome.changed.map((change) => change.split(' ')[1])];
        for (const policy of POLICIES) if (!same(codes(instructions[policy]), codes(input[policy]))) note('unlikeInput', `instructions with ${name}`, policy);
      }
    } finally {
      await close();
    }
    if (replayed) files.set(title, { operation: client.operation, model: cell.model, base: client.base, answer, rows });
  });
});

describe('across every cell', () => {
  test('breaks a promise only where the ledger says so', () => {
    const ledger = Object.fromEntries(Object.entries(found).map(([gap, entries]) => [gap, Object.fromEntries([...entries].sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, where]) => [key, [...where].map(([name, policies]) => (policies.length === POLICIES.length ? name : `${name} under ${policies[0]}`)).join(', ')]))]));
    const decided = (gap: Gap): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(DECIDED[gap] ?? {}).map(([key, { where }]) => [key, where]));
    // Fix a gap that appears here. Remove a row whose gap no longer does.
    expect(ledger).toEqual(Object.fromEntries(Object.entries(KNOWN_GAPS).map(([gap, rows]) => [gap, { ...rows, ...decided(gap as Gap) }])));
  });

  test('the SDKs replay the same requests', async () => {
    const named = Object.values(SDK_GAPS).flatMap((gaps) => Object.entries(gaps).flatMap(([request, where]) => where.split(', ').map((name) => `${request} on ${name.split(' under ')[0]!}`)));
    expect(named.filter((request) => !requests.has(request)), 'each SDK gap names a request').toEqual([]);
    await expect(canonicalJson({ schemaVersion: 'parity-request-fields.v1', authority: 'native', ownerKey: PARITY_OWNER_KEY, credentials: fixtureCredentials(data.authority, FIXTURE_PROVIDER_KEY), cells: Object.fromEntries(files) })).toMatchFileSnapshot(join(CORPUS_ROOT, 'request-fields.v1.json'));
  });
});

afterAll(() => files.clear());
