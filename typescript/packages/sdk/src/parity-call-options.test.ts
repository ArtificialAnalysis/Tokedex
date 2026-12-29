// Every call option holds on every operation that reaches a provider: a call
// that has ended, may not use the provider or may lose nothing is never sent.
// Python and Rust run the same table, conformance/parity/call-options.v1.json.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { Router, runTools, streamTools, type RouterOptions, type RouterRunOptions, type StreamCallOptions } from './index.js';
import { methods } from './parity-observe.fixtures.js';
import { CORPUS_ROOT, loadAuthority, type JsonObject } from './parity.fixtures.js';

interface Operation { readonly authority: string; readonly body: JsonObject; readonly lossy?: JsonObject }
const { ownerKey, credentials, operations } = JSON.parse(readFileSync(join(CORPUS_ROOT, 'call-options.v1.json'), 'utf8')) as { readonly ownerKey: string; readonly credentials: Readonly<Record<string, string>>; readonly operations: Readonly<Record<string, Operation>> };

type Call = (router: Router, body: JsonObject, call: Record<string, unknown>) => Promise<unknown>;
/** A tool run takes the options of the run beside its model, and those of each call after them. */
const run = ({ signal, fidelity, admitFidelity, ...options }: Record<string, unknown>, body: JsonObject): [string, RouterRunOptions, StreamCallOptions] => ['Reply ready.', { model: '', tools: [], ...body, ...options }, { signal, fidelity, admitFidelity } as StreamCallOptions];
const calls: Readonly<Record<string, Call>> = {
  ...methods,
  run_tools: (router, body, call) => runTools(router, ...run(call, body)),
  stream_tools: async (router, body, call) => {
    // A failed run ends its stream with an event, and throws nothing.
    for await (const event of streamTools(router, ...run(call, body))) if (event.type === 'run.failed' || event.type === 'run.cancelled') throw new Error(event.error.message);
  },
};

interface Option { readonly call?: () => Record<string, unknown>; readonly router?: Partial<RouterOptions>; readonly lossy?: true; readonly slowKey?: true }
const OPTIONS: Readonly<Record<string, Option>> = {
  cancelled: { call: () => ({ signal: AbortSignal.abort() }) },
  'no time left': { call: () => ({ timeoutMs: 0 }) },
  // A busy event loop holds the timer back, so only the deadline itself can stop the call.
  'time runs out as the key is read': { call: () => ({ timeoutMs: 5 }), slowKey: true },
  'another provider only': { call: () => ({ providers: ['cohere'] }) },
  "the Router's list of another provider": { router: { providers: ['cohere'] } },
  strict: { call: () => ({ fidelity: 'strict' }), lossy: true },
  'the caller turns the losses down': { call: () => ({ admitFidelity: () => { throw new Error('not that'); } }), lossy: true },
};
/** A Batch job is submitted whole, so a submission takes no timeout. */
const WITHOUT: Readonly<Record<string, readonly string[]>> = { 'batches.create': ['no time left', 'time runs out as the key is read'] };

function busyFor(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end);
}

describe.each(Object.entries(operations))('%s', (name, { authority, body, lossy }) => {
  async function send({ call, router: extra, lossy: asksMore, slowKey }: Option): Promise<{ readonly sent: number; readonly error: unknown }> {
    let sent = 0;
    const router = new Router({
      authority: loadAuthority(authority), continuation: { ownerKey }, batch: { receiptSecret: 'obvious-fixture-receipt' },
      credentials: (key) => { if (slowKey) busyFor(10); return credentials[key]; },
      fetch: async () => { sent += 1; return Response.json({ error: { message: 'refused' } }, { status: 400 }); },
      ...extra,
    });
    const error = await calls[name]!(router, { ...body, ...(asksMore ? lossy : {}) }, call?.() ?? {}).then(() => undefined, (thrown: unknown) => thrown);
    return { sent, error };
  }

  test('reaches the provider without them', async () => {
    expect((await send({})).sent).toBe(1);
    if (lossy !== undefined) expect((await send({ lossy: true })).sent).toBe(1);
  });

  test.each(Object.keys(OPTIONS).filter((option) => (lossy !== undefined || OPTIONS[option]!.lossy === undefined) && !WITHOUT[name]?.includes(option)))('%s: sends nothing', async (option) => {
    const { sent, error } = await send(OPTIONS[option]!);
    expect(sent).toBe(0);
    expect(error).toBeInstanceOf(Error);
  });
});
