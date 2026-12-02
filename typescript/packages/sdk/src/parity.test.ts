// The TypeScript SDK parity driver: every case of conformance/parity, replayed
// through the SDK's own transport seam (`RouterOptions.fetch`), must reproduce
// the golden curl recorded against the self-hosted gateway. Embedded, the SDK
// must send the same upstream requests and return the same normalised result;
// pointed at a gateway, it must send the golden's HTTP request and parse the
// golden's answer into that result. Python (python/tests/parity) and Rust
// (rust/crates/tokedex/tests/parity.rs) check the same goldens.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { Router } from './index.js';
import { methods, observe, refusal, type Observation } from './parity-observe.fixtures.js';
import {
  CORPUS_ROOT, checkManifest, checkWire, codePointOrder, compressRepeats, corpusIds, expandCase, expandRepeats, repeatsOf, shardOf, loadAuthority, loadCase, loadGolden, normalizeContext, normalizeResult, normalizeRules,
  normalizeUpstreamRequest, operation, operations, replayFetch, serializeSse, suppliedStrings,
  type GatewayRequestRecord, type Json, type UpstreamExchange, type JsonObject, type Mode, type ParityCase, type ParityGolden, type ParityStep, type RecordedUpstreamRequest,
} from './parity.fixtures.js';

const GATEWAY_URL = 'http://gateway.parity.test';

/** The golden's HTTP answers, served only for the requests it recorded. */
function goldenGateway(golden: ParityGolden, seen: GatewayRequestRecord[]): typeof fetch {
  let next = 0;
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const rules = normalizeRules.gatewayRequest;
    const headers: Record<string, string> = {};
    for (const [name, value] of request.headers) {
      if (rules.credentialHeaders.includes(name)) headers[name] = name === 'authorization' ? `Bearer ${rules.credentialPlaceholder}` : rules.credentialPlaceholder;
      else if (rules.headerValues.includes(name)) headers[name] = value;
    }
    const text = request.body === null ? '' : await request.text();
    seen.push({ method: request.method, path: `${url.pathname}${url.search}`, headers, body: text === '' ? null : JSON.parse(text) as Json });
    const exchange = golden.exchanges[next++];
    if (exchange === undefined) throw new Error('the SDK sent a gateway request the golden does not record');
    const response = expandRepeats(exchange.response);
    const body = response.events !== undefined ? serializeSse(response.events) : response.body !== undefined ? JSON.stringify(response.body) : response.text ?? '';
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

function checkRefusal(kase: ParityCase, golden: ParityGolden, observed: Observation, mode: Mode): void {
  const error = observed.error!;
  const expected = kase.expect;
  if (golden.outcome.accepted) throw new Error('unreachable: a refused golden');
  const reference = golden.outcome.error as JsonObject;
  if (reference.projectionReport !== undefined) expect(error.projectionReport, 'the refusal discloses the same fidelity report').toEqual(reference.projectionReport);
  if (mode === 'gateway-client') {
    expect(error.status, 'gateway HTTP status').toBe(golden.outcome.status);
    if (reference.code != null) expect(error.code, 'gateway error code').toBe(reference.code);
    if (expected.streamErrorCode !== undefined) expect(error.message, 'in-stream error message').toBe(reference.message);
    for (const fragment of [expected.issuePath, expected.messageIncludes]) if (fragment !== undefined) expect(error.message).toContain(fragment);
    return;
  }
  if (kase.steps.some((step) => operation(step.operation).embeddedErrors === 'http')) {
    expect([error.status, error.code, error.message], 'the gateway refusal, embedded').toEqual([golden.outcome.status, reference.code, reference.message]);
  }
  if (expected.streamErrorCode !== undefined) {
    expect([error.kind, error.phase]).toEqual(['FidelityError', 'response']);
    expect(error.issues?.some((issue) => issue.path === expected.streamIssuePath), JSON.stringify(error)).toBe(true);
  }
  if (expected.messageIncludes !== undefined) expect(error.message).toContain(expected.messageIncludes);
  if (expected.issuePath !== undefined) expect(error.issues?.some((issue) => issue.path === expected.issuePath), JSON.stringify(error)).toBe(true);
}

async function runCase(declared: ParityCase, golden: ParityGolden, mode: Mode): Promise<void> {
  const repeats = repeatsOf([declared.steps, declared.upstream]);
  const kase = expandCase(declared);
  const upstream: RecordedUpstreamRequest[] = [];
  const sent: GatewayRequestRecord[] = [];
  let raw: Observation;
  try {
    const router = mode === 'embedded'
      ? new Router({ authority: loadAuthority(kase.authority), credentials: kase.credentials, fetch: replayFetch(kase.upstream, upstream),
        ...(kase.router?.ownerKey === undefined ? {} : { continuation: { ownerKey: kase.router.ownerKey } }),
        ...(kase.router?.batch === undefined ? {} : { batch: kase.router.batch }),
        ...(kase.router?.customModels === undefined ? {} : { customModels: kase.router.customModels as never }),
        ...(kase.router?.providerOrder === undefined ? {} : { providerOrder: kase.router.providerOrder }) })
      : new Router({ baseUrl: GATEWAY_URL, apiKey: 'parity-gateway-key', fetch: goldenGateway(golden, sent),
        ...(kase.router?.providerOrder === undefined ? {} : { providerOrder: kase.router.providerOrder }) });
    raw = await observe(router, kase);
  } catch (thrown) {
    // A Router the SDK refuses to build (an invalid authority) is the case's refusal.
    raw = refusal(thrown);
  }
  const observed = { ...raw, results: compressRepeats(raw.results, repeats) };
  expect(observed.ok, `outcome ${JSON.stringify(observed.error)}`).toBe(golden.outcome.accepted);
  if (mode === 'embedded') expect(compressRepeats(upstream.map(normalizeUpstreamRequest), repeats), 'upstream requests').toEqual(golden.upstream);
  else expect(compressRepeats(sent, repeats), 'gateway requests').toEqual(golden.exchanges.map((exchange) => exchange.request));
  if (golden.outcome.accepted) {
    kase.steps.forEach((step, index) => checkWire(step.operation, raw.results[index]));
    const result = kase.steps.length > 1 ? observed.results : observed.results[0];
    expect(normalizeResult(result, normalizeContext(kase)), 'normalised result').toEqual(golden.outcome.result);
  } else checkRefusal(kase, golden, observed, mode);
  for (const secret of kase.sensitiveValues ?? []) expect(JSON.stringify(observed)).not.toContain(secret);
}

const ids = corpusIds('cases');
/** The modes this language runs a case in: its modes less a recorded skip. */
const runModes = (kase: ParityCase): readonly Mode[] => {
  const skip = kase.skip?.typescript;
  return skip === undefined ? kase.modes : kase.modes.filter((mode) => skip.modes !== undefined && !skip.modes.includes(mode));
};
const all = ids.map((id) => ({ id, kase: loadCase(id).kase })).filter(({ kase }) => kase.modes.length > 0);
const corpus = all.filter(({ kase }) => runModes(kase).length > 0);
const skipped = shardOf(all.filter(({ kase }) => runModes(kase).length < kase.modes.length));
// This leg's slice (PARITY_SHARD); coverage is judged over the whole corpus.
const planned = shardOf(corpus);
const executed = new Set<string>();

describe('the parity corpus', () => {
  test('is current: its cases, authorities, contract and catalogue match the manifest the goldens were written with', () => {
    checkManifest();
  });

  test('the TypeScript normaliser passes the shared normalisation vectors', () => {
    const vectors = JSON.parse(readFileSync(join(CORPUS_ROOT, 'normalize/vectors.v1.json'), 'utf8')) as {
      results: { name: string; supplied: string[]; generatedClocks: string[]; input: Json; expected?: Json; error?: true }[];
      upstreamRequests: { name: string; input: RecordedUpstreamRequest; expected: Json }[];
      supplied: { name: string; upstream: UpstreamExchange[]; expected: string[] }[];
    };
    for (const vector of vectors.results) {
      const run = () => normalizeResult(vector.input, { supplied: new Set(vector.supplied), generatedClocks: vector.generatedClocks });
      if (vector.error) expect(run, vector.name).toThrow();
      else expect(run(), vector.name).toEqual(vector.expected);
    }
    for (const vector of vectors.upstreamRequests) expect(normalizeUpstreamRequest(vector.input), vector.name).toEqual(vector.expected);
    for (const vector of vectors.supplied) expect([...suppliedStrings(vector.upstream)].sort(codePointOrder), vector.name).toEqual(vector.expected);
  });

  test('every operation has an accepted and a refused case this driver runs', () => {
    for (const row of operations) {
      const cases = corpus.filter(({ kase }) => kase.steps.some((step) => step.operation === row.id));
      expect(cases.some(({ kase }) => kase.expect.accepted), `${row.id} has an accepted case`).toBe(true);
      expect(cases.some(({ kase }) => !kase.expect.accepted), `${row.id} has a refused case`).toBe(true);
    }
  });

  test('names only operations this driver can call', () => {
    expect(operations.filter((row) => methods[row.id] === undefined).map((row) => row.id)).toEqual([]);
  });
});

describe.concurrent('the TypeScript SDK reproduces curl against the gateway', () => {
  for (const { id, kase } of planned) {
    for (const mode of runModes(kase)) {
      test(`${id} ${mode}`, async () => {
        // Cases that settle through microtasks alone would start one after another
        // without the event loop ever reaching timers or I/O, so the cases first
        // started, which wait on them, would starve until the run ends. Yield first.
        await new Promise((resolve) => setImmediate(resolve));
        operation(kase.steps[0]!.operation);
        await runCase(kase, loadGolden(id), mode);
        executed.add(id);
      });
    }
  }
  // A recorded difference still runs, and must still differ: one that stops
  // reproducing fails, so its skip and ledger row are removed with the fix.
  for (const { id, kase } of skipped) {
    const skip = kase.skip!.typescript!;
    for (const mode of kase.modes.filter((mode) => !runModes(kase).includes(mode))) {
      test.fails(`${id} ${mode} differs (${skip.ledger}: ${skip.reason})`, async () => {
        await runCase(kase, loadGolden(id), mode);
      });
    }
  }
});

// After every case above: the cases that passed are exactly the corpus, less
// curl-only cases and this language's recorded skips.
test('ran every corpus case it does not skip', () => {
  expect([...executed].sort(codePointOrder)).toEqual(planned.map(({ id }) => id));
});
