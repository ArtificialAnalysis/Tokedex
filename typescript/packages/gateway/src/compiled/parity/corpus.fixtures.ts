// The parity corpus as the gateway reference generates it: every case family,
// converted from the node:test differential's inline entries to
// language-neutral `parity-case.v1` JSON, and the authorities they serve.
import assert from 'node:assert/strict';

import { codePointOrder, type Json, type JsonObject, type Mode, type ParityCase, type ParityStep, type UpstreamExchange } from '../../../../sdk/src/parity.fixtures.js';
import { seededData } from '../../config/seeded-store.fixtures.js';
import { fixtureCredentials, nativeAuthority, prepareAuthorities, type NativeData } from './authority.fixtures.js';
import { BATCH_DIFFERENTIAL_FAMILIES, BATCH_FAMILY } from './batch-cases.fixtures.js';
import { agenticCases } from './agentic-cases.fixtures.js';
import { catalogueCases, prepareQualification } from './catalogue.fixtures.js';
import { DIFFERENTIAL_FAMILIES } from './differential-cases.fixtures.js';
import { BLOCK_ORDER_FAMILIES } from './block-order-cases.fixtures.js';
import { IMAGE_DETAIL_FAMILIES } from './image-detail-cases.fixtures.js';
import { ECHO_FAMILIES } from './echo-cases.fixtures.js';
import { NATIVE_INTERFACE_FAMILIES } from './native-interface-cases.fixtures.js';
import { REPLAYED_CALLER_FAMILY } from './replayed-caller-cases.fixtures.js';
import { RETURNED_CALLER_FAMILY } from './returned-caller-cases.fixtures.js';
import { SWITCHED_PROVIDER_FAMILY } from './switched-provider-cases.fixtures.js';
import { SCHEMA_FAILURE_FAMILY } from './schema-failure-cases.fixtures.js';
import { STREAMING_ADMISSION_FAMILY } from './streaming-admission-cases.fixtures.js';
import { EARLIER_TURN_FALLBACK_FAMILY } from './earlier-turn-fallback-cases.fixtures.js';
import { TOOL_NAME_FAMILY } from './tool-name-cases.fixtures.js';
import { routingFamilies } from './routing-cases.fixtures.js';
import { providerApis } from './canonical-cells.fixtures.js';
import { DISCOVERY_FAMILIES } from './discovery-cases.fixtures.js';
import { GATEWAY_ONLY_FAMILY } from './gateway-only-cases.fixtures.js';
import { SKIPS } from './skips.fixtures.js';
import { PARITY_OWNER_KEY, type ReferenceRun } from './gateway.fixtures.js';
import { nativeCountCases, nativeHistoryCountCases, nativeMediaCases, nativeSecretCases } from './media-cases.fixtures.js';
import {
  nativeAdmissionCases, nativeCases, nativeGeminiCases, nativeGeminiControlCases, nativeGeminiMetadataCases, nativePresenceCases,
  nativeScalarCases, nativeUsageCases, nativeWireValueCases,
} from './native-cases.fixtures.js';
import { nativeOutputProjectionCases } from './output-projection-cases.fixtures.js';
import { nativePolicyCases } from './policy-cases.fixtures.js';
import { nativeRequestPolicyCases } from './request-control-cases.fixtures.js';
import { nativeRequestFieldCases } from './request-field-cases.fixtures.js';
import { nativeRequestHistoryCases } from './request-history-cases.fixtures.js';
import { nativeStreamProjectionCases } from './stream-projection-cases.fixtures.js';

export const FIXTURE_PROVIDER_KEY = 'obvious-offline-fixture-key';

/** Only clocks absent from the recorded answers can be host-minted. */
export function generatedClocks(dialect: string, fixtures: readonly UpstreamExchange[]): string[] {
  if (!['openai.responses', 'openai.chat-completions', 'anthropic.messages', 'google.generate-content', 'cohere.chat', 'bedrock.converse'].includes(dialect)) return [];
  const fields = new Set(['created_at', 'completed_at']);
  const inspect = (payload: any): void => {
    if (payload === null || typeof payload !== 'object') return;
    if (dialect === 'openai.responses') {
      if (typeof payload.created_at === 'number') fields.delete('created_at');
      if (typeof payload.completed_at === 'number') fields.delete('completed_at');
      if (payload.response !== undefined) inspect(payload.response);
    } else if (dialect === 'openai.chat-completions' && typeof payload.created === 'number') fields.delete('created_at');
  };
  for (const fixture of fixtures) {
    if (fixture.json !== undefined) inspect(fixture.json);
    else if (fixture.headers?.['content-type'] === 'application/json' && typeof fixture.text === 'string') {
      try { inspect(JSON.parse(fixture.text)); } catch { /* An invalid buffered provider reply. */ }
    }
    for (const record of (fixture.text ?? '').replace(/\r\n/gu, '\n').split('\n\n')) {
      const data = record.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /u, '')).join('\n');
      try { inspect(JSON.parse(data)); } catch { /* A malformed-stream control provides no clock. */ }
    }
  }
  return [...fields].sort(codePointOrder);
}

/** `native.responses.create` (the consumer protocol's name) as an operations.v1.json id. */
const operationId = (legacy: string): string => legacy.replace(/^native\./u, '');

export const slug = (name: string): string => name.normalize('NFKD').replace(/[^\w\s.-]/gu, ' ').trim().toLowerCase()
  .replace(/[\s._]+/gu, '-').replace(/-+/gu, '-').replace(/^-|-$/gu, '').slice(0, 120);

export interface Family {
  /** Directory under cases/ and goldens/. */
  readonly family: string;
  /** The node:test differential test these cases came from. */
  readonly test: string;
  readonly modes: readonly Mode[];
  readonly cases: (data: NativeData) => any[];
}

/** The differential's inventories, by the test that ran each. */
export const NATIVE_FAMILIES: readonly Family[] = [
  ...([
    ['dialects', nativeCases], ['admission', nativeAdmissionCases], ['policy', nativePolicyCases],
    ['media', nativeMediaCases], ['count', nativeCountCases], ['secrets', nativeSecretCases],
  ] as const).map(([family, cases]) => ({ family, cases, modes: ['embedded', 'gateway-client'] as const,
    test: 'public SDKs match the authenticated gateway across client/provider dialects and admission policies' })),
  { family: 'presence', cases: nativePresenceCases, modes: ['embedded', 'gateway-client'], test: 'native input presence and defaults match the gateway without coercing delivery modes' },
  { family: 'wire-values', cases: nativeWireValueCases, modes: ['embedded', 'gateway-client'], test: 'SDKs preserve provider integer fields and admit function schemas by presence' },
  { family: 'usage', cases: nativeUsageCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths preserve gateway usage and streamed token probabilities' },
  { family: 'output-projection', cases: nativeOutputProjectionCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match the gateway for refusals, citations and logprobs' },
  { family: 'request-fields', cases: nativeRequestFieldCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match gateway admission and provider request fields' },
  { family: 'request-history', cases: nativeRequestHistoryCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match gateway admission and replay of native request history' },
  { family: 'stream-projection', cases: nativeStreamProjectionCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match gateway streaming projections of mixed content and provider stops' },
  { family: 'request-policy', cases: nativeRequestPolicyCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match gateway admission of native policy controls' },
  { family: 'history-count', cases: nativeHistoryCountCases, modes: ['embedded', 'gateway-client'], test: 'all SDK paths match the gateway count for admitted Messages history' },
  { family: 'scalars', cases: nativeScalarCases, modes: ['embedded', 'gateway-client'], test: 'native scalar controls match gateway admission and upstream values' },
  { family: 'gemini', cases: nativeGeminiCases, modes: ['embedded', 'gateway-client'], test: 'embedded Gemini matches the gateway native binding' },
  { family: 'gemini-metadata', cases: nativeGeminiMetadataCases, modes: ['embedded', 'gateway-client'], test: 'native Gemini admission and nullable metadata match the gateway' },
  { family: 'gemini-controls', cases: nativeGeminiControlCases, modes: ['embedded', 'gateway-client'], test: 'native Gemini SDK controls reach Gemini as the gateway sends them' },
];

/**
 * One legacy differential entry as a corpus case. Top-level fields (fidelity,
 * native headers) are the defaults of every step, as the consumers read them.
 */
export function fromLegacy(entry: any, family: Family, id: string, authorityName: string, authority: any, credentials = fixtureCredentials(authority, FIXTURE_PROVIDER_KEY)): ParityCase {
  const { name, accepted, calls, cell, steps, issuePath, messagePath, errorStatus, streamErrorCode, streamIssuePath, providerSubkind, sensitiveValues, upstreamBody,
    operation, input, fixtures, fidelity, providers, providerOrder, curlHeaders, nativeHeaders, router, supplied, path, batch, gateway, modes, checkGateway: _checkGateway, credentials: own, reference, ...rest } = entry;
  const unknown = Object.keys(rest).filter((key) => rest[key] !== undefined);
  assert.deepEqual(unknown, [], `${id}: unconverted legacy fields`);
  const step = (call: any): ParityStep => {
    const headers = call.nativeHeaders ?? nativeHeaders;
    const policy = call.fidelity ?? fidelity;
    const pin = call.providers ?? providers;
    const order = call.providerOrder ?? providerOrder;
    const derived = call.curlHeaders ?? curlHeaders;
    return {
      operation: operationId(call.operation),
      body: (call.input ?? {}) as JsonObject,
      ...(headers === undefined ? {} : { headers }),
      ...(policy === undefined ? {} : { fidelity: policy }),
      ...(pin === undefined ? {} : { providers: pin }),
      ...(order === undefined ? {} : { providerOrder: order }),
      ...(derived === undefined ? {} : { curlHeaders: derived }),
      ...((call.path ?? path) === undefined ? {} : { path: call.path ?? path }),
    };
  };
  const upstream = (fixtures ?? []) as UpstreamExchange[];
  // The TypeScript SDK writes the golden of SDK behaviour no gateway has, so it runs embedded only.
  if (reference !== undefined) assert.deepEqual([reference, modes ?? family.modes], ['typescript', ['embedded']], `${id}: a TypeScript-reference case runs embedded only`);
  return {
    schemaVersion: 'parity-case.v1',
    id,
    source: `${family.test} > ${name}`,
    authority: authorityName,
    ...(reference === undefined ? {} : { reference }),
    ...(gateway === undefined ? {} : { gateway }),
    credentials: own ?? credentials,
    router: { ownerKey: PARITY_OWNER_KEY, ...router, ...(batch === undefined ? {} : { batch }) },
    steps: (steps ?? [{ operation, input }]).map(step),
    upstream,
    expect: {
      accepted,
      dispatches: calls ?? (accepted ? 1 : 0),
      ...(errorStatus === undefined ? {} : { status: errorStatus }),
      ...(issuePath === undefined ? {} : { issuePath }),
      ...(messagePath === undefined ? {} : { messageIncludes: messagePath }),
      ...(streamErrorCode === undefined ? {} : { streamErrorCode }),
      ...(streamIssuePath === undefined ? {} : { streamIssuePath }),
      ...(providerSubkind === undefined ? {} : { providerSubkind }),
      ...(upstreamBody === undefined ? {} : { upstreamBody: upstreamBody as Json }),
    },
    generatedClocks: generatedClocks(cell?.dialect ?? 'anthropic.messages', upstream),
    ...(supplied === undefined ? {} : { supplied }),
    ...(sensitiveValues === undefined || sensitiveValues.length === 0 ? {} : { sensitiveValues }),
    modes: modes ?? family.modes,
  };
}

export interface Corpus {
  readonly authorities: ReadonlyMap<string, any>;
  readonly cases: readonly ParityCase[];
  /** What the reference itself must show for a case, beyond its golden. */
  readonly referenceChecks: ReadonlyMap<string, (run: ReferenceRun) => void | Promise<void>>;
}

/** Every case of the corpus, with unique ids, and every authority a case names. */
export async function buildCorpus(): Promise<Corpus> {
  await prepareAuthorities();
  const [, routing] = await Promise.all([prepareQualification(), routingFamilies()]);
  const data = nativeAuthority();
  const authorities = new Map<string, any>([['native', data.authority], ['provider-apis', providerApis().authority]]);
  const credentials = fixtureCredentials(data.authority, FIXTURE_PROVIDER_KEY);
  const cases: ParityCase[] = [];
  const ids = new Set<string>();
  const referenceChecks = new Map<string, (run: ReferenceRun) => void | Promise<void>>();
  for (const family of NATIVE_FAMILIES) {
    for (const entry of family.cases(data)) {
      let id = `${family.family}/${slug(entry.name)}`;
      for (let suffix = 2; ids.has(id); suffix++) id = `${family.family}/${slug(entry.name)}-${suffix}`;
      ids.add(id);
      cases.push(fromLegacy(entry, family, id, 'native', data.authority, credentials));
    }
  }
  for (const family of [...DISCOVERY_FAMILIES, BATCH_FAMILY, GATEWAY_ONLY_FAMILY, STREAMING_ADMISSION_FAMILY]) {
    const name = family.authority?.name ?? 'native';
    if (family.authority !== undefined && !authorities.has(name)) authorities.set(name, family.authority.build(data));
    const authority = authorities.get(name);
    for (const entry of family.cases(data)) {
      let id = `${family.family}/${slug(entry.name)}`;
      for (let suffix = 2; ids.has(id); suffix++) id = `${family.family}/${slug(entry.name)}-${suffix}`;
      ids.add(id);
      cases.push(fromLegacy(entry, family, id, name, authority, fixtureCredentials(authority, FIXTURE_PROVIDER_KEY)));
      if (typeof entry.checkGateway === 'function') referenceChecks.set(id, entry.checkGateway);
    }
  }
  for (const family of [...DIFFERENTIAL_FAMILIES, ...routing, ...BATCH_DIFFERENTIAL_FAMILIES, ...NATIVE_INTERFACE_FAMILIES, ...ECHO_FAMILIES, ...BLOCK_ORDER_FAMILIES, ...IMAGE_DETAIL_FAMILIES, REPLAYED_CALLER_FAMILY, RETURNED_CALLER_FAMILY, SWITCHED_PROVIDER_FAMILY, EARLIER_TURN_FALLBACK_FAMILY, SCHEMA_FAILURE_FAMILY, TOOL_NAME_FAMILY]) {
    const built = family.build(data);
    const name = `differential-${family.family}`;
    authorities.set(name, built.authority);
    const credentials = built.credentials ?? fixtureCredentials(built.authority, FIXTURE_PROVIDER_KEY);
    const asFamily: Family = { family: family.family, test: family.test, modes: family.modes, cases: () => [] };
    for (const entry of built.cases) {
      const id = `${family.family}/${slug(entry.name)}`;
      assert.ok(!ids.has(id), `duplicate case id ${id}`);
      ids.add(id);
      cases.push(fromLegacy(entry, asFamily, id, name, built.authority, credentials));
      if (typeof entry.checkGateway === 'function') referenceChecks.set(id, entry.checkGateway);
    }
  }
  // Only these families are entirely data. Keep the executable reference
  // checks registered by the other builders in the worker running the case.
  for (const generated of await seededData('recordings', () => [catalogueCases(), agenticCases()])) {
    for (const [name, authority] of generated.authorities) authorities.set(name, authority);
    for (const kase of generated.cases) {
      assert.ok(!ids.has(kase.id), `duplicate case id ${kase.id}`);
      ids.add(kase.id);
      cases.push(kase);
    }
  }
  // Recorded differences, each tied to a ledger row; a rule naming no current case is stale.
  const byId = new Map(cases.map((kase, index) => [kase.id, index]));
  for (const rule of SKIPS) for (const id of rule.cases) {
    const index = byId.get(id);
    assert.ok(index !== undefined, `skip rule "${rule.ledger}" names no case ${id}`);
    const kase = cases[index]!;
    cases[index] = { ...kase, skip: { ...kase.skip, [rule.language]: { ledger: rule.ledger, reason: rule.reason, ...(rule.modes === undefined ? {} : { modes: rule.modes }) } } };
  }
  return { authorities, cases, referenceChecks };
}
