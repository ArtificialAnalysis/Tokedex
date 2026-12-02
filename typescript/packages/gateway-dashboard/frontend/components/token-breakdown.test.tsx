// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SpanDetail } from '../../src/observability-dto.js';
import { tokenBreakdown } from '../../src/token-breakdown.js';
import { TokenBreakdownCard } from './token-breakdown.js';

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const table = (html: string) => text(html.slice(html.indexOf('<table')));
const segments = (html: string) => [...html.matchAll(/token-seg (tok-[a-z-]+)/g)].map((m) => m[1]);
type Call = Pick<SpanDetail, 'inputTokens' | 'outputTokens' | 'reasoningOutputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'reportedUsage'>;
// A call with these counts; a null cache count is one its provider left out, and `reported: false` a gateway that sends no reported usage.
const call = (input: number, read: number | null, write: number | null, output = 0, reasoning = 0, reported = true): Call => ({
  inputTokens: input, outputTokens: output, reasoningOutputTokens: reasoning, cachedInputTokens: read ?? 0, cacheCreationInputTokens: write ?? 0,
  ...(reported ? { reportedUsage: { inputTokens: input, outputTokens: output, totalTokens: null, cachedInputTokens: read, cacheCreationInputTokens: write, reasoningOutputTokens: reasoning, costUsd: null } } : {}),
});
// The card for these calls.
const card = (...calls: Call[]): string => renderToStaticMarkup(<TokenBreakdownCard breakdown={tokenBreakdown(calls)} />);

test('the table holds every count and share, the bars only what it says, and reasoning splits the output where reported', () => {
  const html = card(call(18_200, 16_800, 900, 1_200, 210));
  assert.equal(table(html), 'Tokens Count Share Input 18,200 Cache read 16,800 92% Cache write 900 5% Fresh input 500 3% Output 1,200 Response 990 83% Reasoning 210 18%');
  assert.match(text(html), /^Tokens 92% of the input was read from the cache, and 5% written to it\. Input 18\.2k Output 1\.2k/);
  assert.match(html, /<div class="token-bars" aria-hidden="true">/);
  // One segment per part that holds tokens, in a colour of its own.
  assert.deepEqual(segments(html), ['tok-cache-read', 'tok-cache-write', 'tok-fresh', 'tok-response', 'tok-reasoning']);
  assert.ok(!/style=/.test(html), 'sizes go through the CSSOM, never a style attribute');
  // A cache that served nothing still splits the input: the provider said so.
  assert.equal(table(card(call(300, 0, 0, 40))), 'Tokens Count Share Input 300 Cache read 0 0% Cache write 0 0% Fresh input 300 100% Output 40');
  // A trace's response and reasoning are the sums of its calls': one call's reasoning above its output never takes another's response.
  assert.equal(table(card(call(0, null, null, 10, 40), call(0, null, null, 100, 0))), 'Tokens Count Share Input 0 Output 110 Response 100 91% Reasoning 10 9%');
  assert.equal(table(card(call(0, null, null, 10, 40))), 'Tokens Count Share Input 0 Output 10 Response 0 0% Reasoning 10 100%');
});

test('a cache count no call reported has no row, and input no call said anything of is its own part', () => {
  // Google reports reads only: no write row, and the rest is uncached rather than fresh.
  assert.equal(table(card(call(300, 0, null, 40))), 'Tokens Count Share Input 300 Cache read 0 0% Uncached input 300 100% Output 40');
  const mixed = card(call(18_200, 16_800, 900, 1_200), call(300, null, null, 40));
  assert.equal(table(mixed), 'Tokens Count Share Input 18,500 Cache read 16,800 91% Cache write 900 5% Fresh input 500 3% Cache use not reported 300 2% Output 1,240');
  assert.deepEqual(segments(mixed), ['tok-cache-read', 'tok-cache-write', 'tok-fresh', 'tok-input', 'tok-response']);
  // A count only some calls reported is no zero: it has a row only once it holds tokens.
  assert.equal(table(card(call(1_000, 0, 0), call(800, 0, null))), 'Tokens Count Share Input 1,800 Cache read 0 0% Uncached input 1,800 100% Output 0');
  // Input of a call whose cache reads are not known is only the rest, never uncached.
  assert.equal(table(card(call(800, 0, null), call(600, null, 0))), 'Tokens Count Share Input 1,400 Remaining input 1,400 100% Output 0');
  assert.equal(table(card(call(1_000, null, 800))), 'Tokens Count Share Input 1,000 Cache write 800 80% Remaining input 200 20% Output 0');
  assert.equal(table(card(call(1_000, 300, 200), call(800, 0, null))), 'Tokens Count Share Input 1,800 Cache read 300 17% Cache write 200 11% Uncached input 1,300 72% Output 0');
  // A gateway that sends no reported usage cannot say whether a call reported nothing.
  assert.match(table(card(call(2_000, 0, 0, 0, 0, false), call(2_100, 1_900, 0, 0, 0, false))), /Cache use not known 2,000 49%/);
  // Beside input whose cache use is not known, a count every reporting call gave as zero is no zero for the trace.
  const partlyNone = card(call(1_000, 0, 0, 40), call(300, null, null, 40));
  assert.equal(table(partlyNone), 'Tokens Count Share Input 1,300 Fresh input 1,000 77% Cache use not reported 300 23% Output 80');
  assert.match(text(partlyNone), /^Tokens Some calls did not report cache use; the rest read none of their input from the cache and wrote none to it\./);
  // A cache count on a call that reported no input keeps its row.
  assert.equal(table(card(call(0, 50, null))), 'Tokens Count Share Input 50 Cache read 50 100% Uncached input 0 0% Output 0');
});
