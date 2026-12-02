import assert from 'node:assert/strict';
import { test } from 'vitest';

import { sealArtifact } from './artifact-digests.js';
import {
  MODEL_METADATA_DOMAIN,
  indexModelMetadata,
  rankingAsOfFor,
  scheduleEntryAt,
  validateModelMetadataArtifact,
} from './model-metadata.js';

const DIGEST = (fill: string) => `sha256:${fill.repeat(64)}`;
const CAPTURED = { rates: { kind: 'capture', capturedAt: '2026-10-16' } } as const;
const REVIEWED = { kind: 'reviewed', documentation: 'https://vendor.example/pricing', retrievedAt: '2026-10-16' } as const;

const NO_TASK_FACTS = { costPerTask: null, timePerTask: null } as const;
const HIGH = { effort: 'high', reasoning: true, ...NO_TASK_FACTS } as const;
const LOW = { effort: 'low', reasoning: true, ...NO_TASK_FACTS } as const;

const flat = (overrides: Record<string, unknown> = {}) => ({
  input: '1', output: '2', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {}, ...overrides,
});

type Card = { readonly prices: unknown; readonly sources: unknown };
const UNKNOWN = { kind: 'unknown' } as const;
/** A card as its Endpoint's whole schedule; an Endpoint that states a schedule keeps it. */
const undated = (endpoint: Card & { readonly endpointId: string; readonly schedule?: unknown }) =>
  ({ ...endpoint, schedule: endpoint.schedule ?? [{ start: UNKNOWN, prices: endpoint.prices, sources: endpoint.sources }] });
// Every source these fixtures name is dated 2026-10-16 unless a test says otherwise.
const RANKING_AS_OF = '2026-10-16T23:59:59.999Z';



function body({ endpoints, ...overrides }: Record<string, unknown> & { endpoints?: readonly (Card & { endpointId: string; schedule?: unknown })[] } = {}) {
  const priced = (endpoints ?? [
    { endpointId: 'api-a--model', prices: flat({ cachedInput: '0.1' }), sources: CAPTURED },
    { endpointId: 'api-b--model', prices: flat({ cacheWrite: '1.25' }), sources: CAPTURED },
  ]).map(undated);
  return {
    schemaVersion: MODEL_METADATA_DOMAIN,
    revisionInputs: {
      metadataSnapshotDigest: DIGEST('a'),
      projectionDigest: DIGEST('c'),
      priceLedgerDigest: DIGEST('d'),
      generatorContractVersion: 'model-metadata-generator.v5',
    },
    priceUnit: 'usd-per-million-tokens',
    qualityMetric: 'aa-intelligence-index.v5',
    rankingAsOf: priced.length === 0 ? null : RANKING_AS_OF,
    endpoints: priced,
    models: [{ modelId: 'model', variants: [
      { variantId: 'high', intelligenceIndex: { value: 50, estimated: false }, ...HIGH },
      { variantId: 'low', intelligenceIndex: null, ...LOW },
    ] }],
    ...overrides,
  };
}

const withEndpoint = (prices: Record<string, unknown>, sources: Record<string, unknown> = CAPTURED) =>
  sealArtifact(MODEL_METADATA_DOMAIN, body({ endpoints: [{ endpointId: 'api-a--model', prices, sources }] }));


test('model metadata refuses the generation-trace fields that live only in the private ledger', () => {
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, body({ intelligenceIndexVersion: '4.3' }))), /intelligenceIndexVersion/u);
  const traced = body({ revisionInputs: { ...body().revisionInputs, offeringSnapshotDigest: DIGEST('b') } });
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, traced)), /offeringSnapshotDigest/u);
  // A sealed artifact another generator contract wrote may have another shape, so only the current one is admitted.
  const foreign = body({ revisionInputs: { ...body().revisionInputs, generatorContractVersion: 'model-metadata-generator.v0' } });
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, foreign)), /generatorContractVersion/u);
  const old = body({ revisionInputs: { ...body().revisionInputs, generatorContractVersion: 'model-metadata-generator.v4' } });
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, old)), /generatorContractVersion/u);
  const { priceLedgerDigest: _ledger, ...withoutLedger } = body().revisionInputs;
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, body({ revisionInputs: withoutLedger }))), /priceLedgerDigest/u);
});


test('prices are canonical decimal strings of at most six places', () => {
  for (const good of ['0', '0.000001', '12.5', '9999999.999999']) {
    assert.doesNotThrow(() => validateModelMetadataArtifact(withEndpoint(flat({ input: good }))), good);
  }
  for (const bad of [1, '-1', '1.0', '1.50', '01', '.5', '1e-6', '0.0000001', '10000000', ' 1']) {
    assert.throws(() => validateModelMetadataArtifact(withEndpoint(flat({ input: bad }))), /canonical decimal|expected string/u, String(bad));
  }
  const tool = (fee: string) => withEndpoint(flat({ toolCalls: { web_search: fee } }), { ...CAPTURED, toolCalls: REVIEWED });
  assert.doesNotThrow(() => validateModelMetadataArtifact(tool('0.0025')));
  assert.throws(() => validateModelMetadataArtifact(tool('10000')), /USD per call/u);
  assert.throws(() => validateModelMetadataArtifact(withEndpoint(flat({ toolCalls: { shell: '1' } }), { ...CAPTURED, toolCalls: REVIEWED })), /nrecognized/u);
});





const captured = (capturedAt: string) => ({ rates: { kind: 'capture', capturedAt } }) as const;
const documented = (at: string) => ({ kind: 'documented', at, documentation: 'https://vendor.example/pricing' }) as const;
const firstObserved = (at: string) => ({ kind: 'first-observed', at }) as const;
// Two cards a wrong choice between them shows: a dearer earlier one and the current one.
const EARLIER = { prices: flat({ input: '3' }), sources: captured('2026-10-09') };
const CURRENT = { prices: flat({ input: '1' }), sources: captured('2026-10-16') };
const CHANGED_AT = '2026-10-12T00:00:00.000Z';

/** One Endpoint with this schedule, its flat card `card`, under `rankingAsOf`. */
const scheduled = (schedule: readonly unknown[], card: Card = CURRENT, rankingAsOf: string | null = RANKING_AS_OF) =>
  sealArtifact(MODEL_METADATA_DOMAIN, body({ endpoints: [{ endpointId: 'api-a--model', ...card, schedule }], rankingAsOf }));

test('a schedule is non-empty and strictly ascending, and only its first entry may have an unknown start', () => {
  const twoEntries = scheduled([{ start: UNKNOWN, ...EARLIER }, { start: documented(CHANGED_AT), ...CURRENT }]);
  assert.deepEqual(validateModelMetadataArtifact(twoEntries), twoEntries);
  const dated = scheduled([{ start: firstObserved('2026-10-09T00:00:00.000Z'), ...EARLIER }, { start: firstObserved(CHANGED_AT), ...CURRENT }]);
  assert.deepEqual(validateModelMetadataArtifact(dated), dated, 'a first entry may be dated');

  assert.throws(() => validateModelMetadataArtifact(scheduled([])), /too_small|>=1|at least/iu);
  const { schedule: _schedule, ...unscheduled } = body().endpoints[0]!;
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, { ...body(), endpoints: [unscheduled] })), /"schedule"/u);
  assert.throws(() => validateModelMetadataArtifact(scheduled([{ start: UNKNOWN, ...EARLIER }, { start: UNKNOWN, ...CURRENT }])), /only the first schedule entry may have an unknown start/u);
  assert.throws(() => validateModelMetadataArtifact(scheduled([{ start: firstObserved(CHANGED_AT), ...CURRENT }, { start: UNKNOWN, ...CURRENT }])), /only the first schedule entry may have an unknown start/u);

  // Both entries are dated 2026-10-16, so either order of these starts is within their sources.
  const at = (start: string) => ({ start: firstObserved(start), ...CURRENT });
  assert.doesNotThrow(() => validateModelMetadataArtifact(scheduled([at('2026-10-12T00:00:00.000Z'), at('2026-10-12T00:00:00.001Z')])));
  assert.throws(() => validateModelMetadataArtifact(scheduled([at('2026-10-14T00:00:00.000Z'), at('2026-10-12T00:00:00.000Z')])), /schedule entries must ascend strictly by start/u);
  assert.throws(() => validateModelMetadataArtifact(scheduled([at('2026-10-12T00:00:00.000Z'), at('2026-10-12T00:00:00.000Z')])), /schedule entries must ascend strictly by start/u, 'two entries cannot start at one instant');
  assert.throws(() => validateModelMetadataArtifact(scheduled([{ start: UNKNOWN, ...EARLIER }, at('2026-10-14T00:00:00.000Z'), at('2026-10-12T00:00:00.000Z')])), /schedule entries must ascend strictly by start/u);
});

test('a schedule start is one of three kinds, each with exactly its own fields and one spelling of its instant', () => {
  const started = (start: unknown) => scheduled([{ start: UNKNOWN, ...EARLIER }, { start, ...CURRENT }]);
  for (const start of [firstObserved(CHANGED_AT), documented(CHANGED_AT)]) {
    assert.doesNotThrow(() => validateModelMetadataArtifact(started(start)), JSON.stringify(start));
  }
  // The same instant spelled any other way would seal a different digest.
  for (const at of ['2026-10-12T00:00:00Z', '2026-10-12T00:00:00.000+00:00', '2026-10-12T02:00:00.000+02:00', '2026-10-12', '2026-10-12T00:00:00.0000Z', 1791763200000]) {
    assert.throws(() => validateModelMetadataArtifact(started({ kind: 'first-observed', at })), /UTC instant|expected string/u, String(at));
  }
  assert.throws(() => validateModelMetadataArtifact(started({ kind: 'first-observed' })), /"at"/u);
  assert.throws(() => validateModelMetadataArtifact(started({ kind: 'documented', at: CHANGED_AT })), /"documentation"/u, 'a documented start cites its page');
  assert.throws(() => validateModelMetadataArtifact(started({ ...documented(CHANGED_AT), documentation: 'http://vendor.example/pricing' })), /url|protocol/iu);
  assert.throws(() => validateModelMetadataArtifact(started({ ...firstObserved(CHANGED_AT), documentation: 'https://vendor.example/pricing' })), /nrecognized/u);
  assert.throws(() => validateModelMetadataArtifact(scheduled([{ start: { kind: 'unknown', at: CHANGED_AT }, ...CURRENT }])), /nrecognized/u);
  assert.throws(() => validateModelMetadataArtifact(started({ kind: 'announced', at: CHANGED_AT })), /"kind"|nvalid/u);
  assert.throws(() => validateModelMetadataArtifact(scheduled([{ start: UNKNOWN, ...CURRENT, offPeak: {} }])), /expected object/u);
});

test('a schedule entry is a whole card held to the same source rules as the flat one', () => {
  const entry = (prices: unknown, sources: unknown) => scheduled([{ start: UNKNOWN, prices, sources }, { start: documented(CHANGED_AT), ...CURRENT }]);
  assert.throws(() => validateModelMetadataArtifact(entry(flat({ cacheWriteLong: '2' }), captured('2026-10-09'))), /cacheWriteLong is set without a source/u);
  assert.throws(() => validateModelMetadataArtifact(entry(flat(), { ...captured('2026-10-09'), toolCalls: REVIEWED })), /toolCalls has a source but is not set/u);
  assert.throws(() => validateModelMetadataArtifact(entry(flat({ input: '1.50' }), captured('2026-10-09'))), /canonical decimal/u);
  const { output: _output, ...partial } = flat();
  assert.throws(() => validateModelMetadataArtifact(entry(partial, captured('2026-10-09'))), /"output"/u, 'an entry cannot state only the rates that changed');
});

test('a dated start is no later than the last day its own entry\'s sources are dated', () => {
  const startingAt = (start: string, sources: unknown = captured('2026-10-16'), prices: unknown = flat({ input: '1' })) =>
    scheduled([{ start: UNKNOWN, ...EARLIER }, { start: firstObserved(start), prices, sources }], { prices, sources });
  assert.doesNotThrow(() => validateModelMetadataArtifact(startingAt('2026-10-16T00:00:00.000Z')));
  assert.doesNotThrow(() => validateModelMetadataArtifact(startingAt('2026-10-16T23:59:59.999Z')), 'the last millisecond of the source day');
  assert.throws(() => validateModelMetadataArtifact(startingAt('2026-10-17T00:00:00.000Z')), /a price cannot start after the latest day its sources are dated/u, 'the next millisecond');
  assert.throws(() => validateModelMetadataArtifact(startingAt('2026-10-17T12:00:00.000Z')), /a price cannot start after the latest day its sources are dated/u);

  // The latest of the entry's own sources decides, whichever group it is and whatever another entry is dated.
  const fees = flat({ input: '1', toolCalls: { web_search: '0.01' } });
  const reviewedLater = { rates: { kind: 'capture', capturedAt: '2026-10-10' }, toolCalls: { ...REVIEWED, retrievedAt: '2026-10-16' } };
  assert.doesNotThrow(() => validateModelMetadataArtifact(startingAt('2026-10-14T00:00:00.000Z', reviewedLater, fees)), 'a start after the capture and before the later review');
  const later = { start: documented('2026-10-16T00:00:00.000Z'), ...CURRENT };
  const middle = (start: string) => scheduled([{ start: UNKNOWN, ...EARLIER }, { start: firstObserved(start), prices: flat({ input: '2' }), sources: captured('2026-10-12') }, later]);
  assert.doesNotThrow(() => validateModelMetadataArtifact(middle('2026-10-12T08:00:00.000Z')));
  assert.throws(() => validateModelMetadataArtifact(middle('2026-10-13T00:00:00.000Z')), /a price cannot start after the latest day its sources are dated/u, 'a later entry\'s date does not extend an earlier one\'s');
});

test('rankingAsOf is the last millisecond of the latest day any schedule entry\'s sources are dated', () => {
  const schedule = [{ start: UNKNOWN, ...EARLIER }, { start: documented(CHANGED_AT), ...CURRENT }];
  assert.doesNotThrow(() => validateModelMetadataArtifact(scheduled(schedule, CURRENT, '2026-10-16T23:59:59.999Z')));
  for (const wrong of [
    '2026-10-16T00:00:00.000Z', // the start of that day
    '2026-10-16T23:59:59.000Z', // its last second, not its last millisecond
    '2026-10-17T00:00:00.000Z',
    '2026-10-12T23:59:59.999Z', // the day the newest entry started
    '2026-10-12T00:00:00.000Z', // the newest start itself
    '2026-10-09T23:59:59.999Z', // the first entry's day
    null,
  ]) {
    assert.throws(() => validateModelMetadataArtifact(scheduled(schedule, CURRENT, wrong)), /rankingAsOf must be the end of the latest UTC day/u, String(wrong));
  }

  // The latest day may sit on another Endpoint, on an entry that is not the newest, or on a reviewed group.
  const other = { endpointId: 'api-b--model', ...CURRENT };
  const across = (rankingAsOf: string, endpoints: readonly (Card & { endpointId: string; schedule?: unknown })[]) =>
    sealArtifact(MODEL_METADATA_DOMAIN, body({ endpoints, rankingAsOf }));
  const stale = { endpointId: 'api-a--model', ...EARLIER };
  assert.doesNotThrow(() => validateModelMetadataArtifact(across('2026-10-16T23:59:59.999Z', [stale, other])));
  assert.throws(() => validateModelMetadataArtifact(across('2026-10-09T23:59:59.999Z', [stale, other])), /rankingAsOf must be the end of the latest UTC day/u, 'not the first Endpoint\'s day');
  const reviewed = { endpointId: 'api-b--model', prices: flat({ toolCalls: { web_search: '0.01' } }), sources: { ...captured('2026-10-16'), toolCalls: { ...REVIEWED, retrievedAt: '2026-10-21' } } };
  assert.doesNotThrow(() => validateModelMetadataArtifact(across('2026-10-21T23:59:59.999Z', [stale, reviewed])));
  assert.throws(() => validateModelMetadataArtifact(across('2026-10-16T23:59:59.999Z', [stale, reviewed])), /rankingAsOf must be the end of the latest UTC day/u, 'a review dated after every capture counts');
  const olderEntryReadLater = [
    { start: UNKNOWN, prices: flat({ input: '3', toolCalls: { web_search: '0.01' } }), sources: { ...captured('2026-10-09'), toolCalls: { ...REVIEWED, retrievedAt: '2026-10-21' } } },
    { start: documented(CHANGED_AT), ...CURRENT },
  ];
  assert.doesNotThrow(() => validateModelMetadataArtifact(scheduled(olderEntryReadLater, CURRENT, '2026-10-21T23:59:59.999Z')));
  assert.throws(() => validateModelMetadataArtifact(scheduled(olderEntryReadLater, CURRENT, '2026-10-16T23:59:59.999Z')), /rankingAsOf must be the end of the latest UTC day/u, 'not the newest entry\'s day alone');

  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, body({ endpoints: [], rankingAsOf: RANKING_AS_OF }))), /rankingAsOf must be the end of the latest UTC day/u, 'nothing is ranked when no Endpoint is priced');
  const { rankingAsOf: _rankingAsOf, ...unsealed } = body();
  assert.throws(() => validateModelMetadataArtifact(sealArtifact(MODEL_METADATA_DOMAIN, unsealed)), /"rankingAsOf"/u);

  assert.equal(rankingAsOfFor([]), null);
  assert.equal(rankingAsOfFor([{ schedule: olderEntryReadLater }, { schedule: [{ sources: captured('2026-10-16') }] }]), '2026-10-21T23:59:59.999Z');
});

test('the flat prices and sources are the card of the schedule entry in effect at rankingAsOf', () => {
  const schedule = [{ start: UNKNOWN, ...EARLIER }, { start: documented(CHANGED_AT), ...CURRENT }];
  const accepted = validateModelMetadataArtifact(scheduled(schedule, CURRENT));
  assert.deepEqual(indexModelMetadata(accepted).price('api-a--model'), flat({ input: '1' }));
  const refused = /prices and sources must be those of the schedule entry in effect at rankingAsOf/u;
  assert.throws(() => validateModelMetadataArtifact(scheduled(schedule, EARLIER)), refused, 'not the first entry\'s card');
  assert.throws(() => validateModelMetadataArtifact(scheduled(schedule, { prices: flat({ input: '2' }), sources: CURRENT.sources })), refused, 'not a card of no entry');
  assert.throws(() => validateModelMetadataArtifact(scheduled(schedule, { prices: CURRENT.prices, sources: captured('2026-10-15') })), refused, 'the sources are part of the card');
  // Key order is not part of the card.
  const { input, ...rest } = flat({ input: '1' });
  assert.doesNotThrow(() => validateModelMetadataArtifact(scheduled(schedule, { prices: { ...rest, input }, sources: CURRENT.sources })));
});

test('scheduleEntryAt is the last entry that has started, and an unknown start has always started', () => {
  const changedAt = Date.UTC(2026, 9, 12);
  const laterAt = Date.UTC(2026, 9, 14, 8, 30);
  const first = { start: UNKNOWN, card: 'first' } as const;
  const second = { start: documented('2026-10-12T00:00:00.000Z'), card: 'second' } as const;
  const third = { start: firstObserved('2026-10-14T08:30:00.000Z'), card: 'third' } as const;
  const schedule = [first, second, third];
  for (const [at, expected] of [
    [changedAt - 1, first], [changedAt, second], [changedAt + 1, second],
    [laterAt - 1, second], [laterAt, third], [laterAt + 1, third],
    [-1, first], [0, first], [Number.MIN_SAFE_INTEGER, first], [Number.MAX_SAFE_INTEGER, third],
  ] as const) {
    assert.equal(scheduleEntryAt(schedule, at), expected, String(at));
  }
  // Nothing is in effect before a dated first entry.
  const dated = [second, third];
  assert.equal(scheduleEntryAt(dated, changedAt - 1), undefined);
  assert.equal(scheduleEntryAt(dated, 0), undefined);
  assert.equal(scheduleEntryAt(dated, changedAt), second);
  assert.equal(scheduleEntryAt([], changedAt), undefined);
});
