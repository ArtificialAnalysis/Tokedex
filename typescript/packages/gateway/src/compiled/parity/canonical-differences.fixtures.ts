// What the Python and Rust SDKs do differently from TypeScript, as
// canonical-differences.json lists it by cause. A difference that isn't listed
// fails the SDK that has it, and so does a listed one that is fixed: take its
// entry off. There are two kinds.
//
// A cause with a `reason` changes no caller's result: both SDKs refuse and name
// another place, or both serve and write the same request another way. A cause
// where one SDK serves what another refuses is never that. Fix the SDK that
// refuses. If serving would lose or misstate what was asked, say so in a
// `decision`, with what each SDK does and what should happen: the maintainers
// read those as open questions.
import { readFileSync } from 'node:fs';

import type { Run } from './canonical-cells.fixtures.js';

/** What an SDK does instead of what TypeScript does. */
type Instead = 'sent' | 'refused';
interface Decision {
  readonly typescript: string;
  readonly python: string;
  readonly rust: string;
  readonly recommendation: string;
}
type Difference = Rows & ({ readonly reason: string } | { readonly decision: Decision });
interface Rows {
  readonly cause: string;
  readonly python?: Instead;
  readonly rust?: Instead;
  /** By cell, the requests that differ. One that differs only for some runs says which: `(strict)`, `(streamed)` or `(best_effort, buffered)`. */
  readonly rows: Readonly<Record<string, readonly string[]>>;
}
export type Differs = Readonly<Partial<Record<'python' | 'rust', Instead>>>;

const SAID: readonly (keyof Decision)[] = ['typescript', 'python', 'rust', 'recommendation'];
const PART = / \((?:(strict|best_effort)(?:, )?)?(buffered|streamed)?\)$/;

export function knownDifferences() {
  const { differences } = JSON.parse(readFileSync(new URL('./canonical-differences.json', import.meta.url), 'utf8')) as { readonly differences: readonly Difference[] };
  const listed = new Map<string, { readonly entry: string; readonly policy?: string; readonly delivery?: string; readonly differs: Differs; readonly difference: Difference; used: boolean }[]>();
  /** The causes where one SDK served what another refused, and those where none did. */
  const splits = new Set<Difference>(), alike = new Set<Difference>();
  for (const difference of differences) {
    const { python, rust, rows } = difference;
    for (const [cell, requests] of Object.entries(rows)) {
      for (const request of requests) {
        const [suffix = '', policy, delivery] = PART.exec(request) ?? [];
        const key = JSON.stringify([cell, request.slice(0, request.length - suffix.length)]);
        listed.set(key, [...listed.get(key) ?? [], { entry: `${cell}: ${request}`, ...(policy === undefined ? {} : { policy }), ...(delivery === undefined ? {} : { delivery }),
          differs: { ...(python === undefined ? {} : { python }), ...(rust === undefined ? {} : { rust }) }, difference, used: false }]);
      }
    }
  }
  return {
    /** What each SDK is known to do differently when a cell is sent a request, which TypeScript served or refused. */
    take(cell: string, request: string, { request: inRequest, call, stream }: Run, served: boolean): Differs | undefined {
      const policy = inRequest === 'strict' || call === 'strict' ? 'strict' : 'best_effort';
      const delivery = stream === undefined ? 'buffered' : 'streamed';
      const known: { python?: Instead; rust?: Instead } = {};
      for (const each of listed.get(JSON.stringify([cell, request])) ?? []) {
        if ((each.policy ?? policy) !== policy || (each.delivery ?? delivery) !== delivery) continue;
        each.used = true;
        for (const [sdk, instead] of Object.entries(each.differs) as [keyof Differs, Instead][]) {
          if (known[sdk] !== undefined) throw new Error(`${each.entry} is listed twice for ${sdk}`);
          known[sdk] = instead;
          ((instead === 'sent') === served ? alike : splits).add(each.difference);
        }
      }
      return Object.keys(known).length === 0 ? undefined : known;
    },
    /** The causes listed as the wrong kind, or with a decision that leaves something unsaid. */
    misfiled: (): readonly string[] => differences.flatMap((difference) => {
      if (!('decision' in difference)) return splits.has(difference) ? [`${difference.cause}: one SDK serves what another refuses, so fix it or write the decision down`] : [];
      if (alike.has(difference)) return [`${difference.cause}: a decision covers a request that no SDK refuses alone`];
      return SAID.every((sdk) => (difference.decision[sdk] ?? '').trim() !== '') ? [] : [`${difference.cause}: say what each SDK does and what should happen`];
    }),
    /** The entries that name nothing a cell sends. */
    unused: (): readonly string[] => [...listed.values()].flat().filter(({ used }) => !used).map(({ entry }) => entry),
  };
}
