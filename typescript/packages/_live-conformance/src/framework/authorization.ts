import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  ProviderIdSchema,
  type JsonValue,
} from '@tokedex/provider-configuration';
import * as z from 'zod';
import { ControlRejection } from './control-error.js';
import { deepFreeze } from './deep-freeze.js';
import {
  ContentDigestSchema,
  FrameworkIdSchema,
  ScenarioCaseAuthoritySchema,
  SourceRevisionSchema,
} from './types.js';

const SourceAuthorizationSchema = z.strictObject({
  reviewedSourceDigest: ContentDigestSchema,
  compiledConfigurationRevision: ContentDigestSchema,
  compiledConfigurationDigest: ContentDigestSchema,
});

const RunAuthorizationBodySchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-run-authorization.v1'),
  authorizationId: FrameworkIdSchema,
  planDigest: ContentDigestSchema,
  manifestDigest: ContentDigestSchema,
  scenarioContractRegistryDigest: ContentDigestSchema,
  source: SourceAuthorizationSchema,
  sourceRevision: SourceRevisionSchema,
  orderedCases: z.array(ScenarioCaseAuthoritySchema).min(1),
  providerCaps: z.array(z.strictObject({
    providerId: ProviderIdSchema,
    callCap: z.number().int().positive().max(1_000_000),
  })).min(1),
  globalCallCap: z.number().int().positive().max(1_000_000),
  runId: FrameworkIdSchema,
  evidenceId: FrameworkIdSchema,
  evidenceDestinationId: FrameworkIdSchema,
});

const RunAuthorizationSchema = RunAuthorizationBodySchema.extend({
  contentDigest: ContentDigestSchema,
});

export type RunAuthorizationInput = z.infer<typeof RunAuthorizationBodySchema>;
type ParsedRunAuthorization = z.infer<typeof RunAuthorizationSchema>;
declare const runAuthorizationBrand: unique symbol;
export type RunAuthorization = ParsedRunAuthorization & { readonly [runAuthorizationBrand]: true };

const constructedAuthorizations = new WeakSet<object>();

function validateCallAuthority(authorization: ParsedRunAuthorization): void {
  const ids = authorization.orderedCases.map((entry) => entry.scenario.caseId);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate authorized case ID');
  for (const entry of authorization.orderedCases) {
    if (entry.scenario.minCalls > entry.scenario.maxCalls) {
      throw new Error('Authorized case minimum calls exceed maximum calls');
    }
  }
  const providerOrder = [...new Set(
    authorization.orderedCases.map((entry) => entry.scenario.route.providerId),
  )];
  if (canonicalJson(authorization.providerCaps.map((entry) => entry.providerId)) !== canonicalJson(providerOrder)) {
    throw new Error('Provider caps do not exactly match ordered-case providers');
  }
  for (const providerCap of authorization.providerCaps) {
    const providerCases = authorization.orderedCases.filter(
      (entry) => entry.scenario.route.providerId === providerCap.providerId,
    );
    const minimum = providerCases.reduce((sum, entry) => sum + entry.scenario.minCalls, 0);
    const maximum = providerCases.reduce((sum, entry) => sum + entry.scenario.maxCalls, 0);
    if (providerCap.callCap < minimum || providerCap.callCap > maximum) {
      throw new Error('Provider call cap is outside its ordered-case bounds');
    }
  }
  const minimum = authorization.orderedCases.reduce((sum, entry) => sum + entry.scenario.minCalls, 0);
  const maximum = authorization.orderedCases.reduce((sum, entry) => sum + entry.scenario.maxCalls, 0);
  const providerCapTotal = authorization.providerCaps.reduce((sum, entry) => sum + entry.callCap, 0);
  if (
    authorization.globalCallCap < minimum ||
    authorization.globalCallCap > maximum ||
    authorization.globalCallCap > providerCapTotal
  ) {
    throw new Error('Global call cap is outside its ordered-case or provider-cap bounds');
  }
}

export function createRunAuthorization(input: RunAuthorizationInput): RunAuthorization {
  const body = RunAuthorizationBodySchema.parse(input);
  const parsed = RunAuthorizationSchema.parse({
    ...body,
    contentDigest: contentDigest('live-conformance-run-authorization.v1', body as unknown as JsonValue),
  });
  validateCallAuthority(parsed);
  assertSecretFreeArtifact(parsed as unknown as JsonValue);
  const authorization = deepFreeze(parsed) as RunAuthorization;
  constructedAuthorizations.add(authorization);
  return authorization;
}

export function validateConstructedRunAuthorization(input: unknown): RunAuthorization {
  if (input === null || typeof input !== 'object' || !constructedAuthorizations.has(input)) {
    throw new ControlRejection('authorization-required');
  }
  const parsed = RunAuthorizationSchema.parse(input);
  const { contentDigest: declaredDigest, ...body } = parsed;
  const expectedDigest = contentDigest('live-conformance-run-authorization.v1', body as unknown as JsonValue);
  if (declaredDigest !== expectedDigest) throw new ControlRejection('authorization-digest-mismatch');
  validateCallAuthority(parsed);
  canonicalJson(parsed as unknown as JsonValue);
  assertSecretFreeArtifact(parsed as unknown as JsonValue);
  return input as RunAuthorization;
}
