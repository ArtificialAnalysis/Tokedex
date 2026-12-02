import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import * as ir from '@tokedex/core/ir';
import * as providerUtils from '@tokedex/core/provider-utils';

// The public surface promises every name on this path to provider
// authors, so adding or removing one should be a deliberate edit to these lists.
const IR_HELPERS = [
  'ProviderUsageAccumulator',
  'analyzeFunctionInputSchemas',
  'analyzeReasoningEffort',
  'applyProviderDegradations',
  'assertSupported',
  'canonicalResponseFault',
  'createCanonicalIdGenerator',
  'encodingProviderRequest',
  'evaluateProviderConstraints',
  'evaluateProviderDegradations',
  'fidelityDecision',
  'fidelityReport',
  'losslessTransform',
  'mergeFidelityReports',
  'normalizeProviderUsage',
  'providerEgressContext',
  'unsupported',
  'validateProviderDegradations',
  'validateProviderProfile',
] as const;

const OWN_UTILITIES = [
  'AMBIENT_AWS_CREDENTIAL_NAMES',
  'AwsEventStreamDecoder',
  'AwsEventStreamError',
  'DEFAULT_MAX_DOCUMENTS',
  'DEFAULT_MAX_DOCUMENT_BYTES',
  'DEFAULT_MAX_TOTAL_DOCUMENT_BYTES',
  'DocumentInputError',
  'assertFinalProviderRequestUrl',
  'authorizationReady',
  'awsEventStreamString',
  'companionReferences',
  'createRequestAuthorizerRegistry',
  'decodeAwsEventStream',
  'documentInputPublicMessage',
  'isRetainedRedirect',
  'materializeToolCall',
  'nativeRequestUrl',
  'networkErrorSubkind',
  'newAccumulatingToolCall',
  'newStreamAccumulator',
  'parseProviderJsonResponse',
  'parseRetryAfterMilliseconds',
  'parseRetryAfterMs',
  'prepareDocumentParts',
  'prepareImageUrlParts',
  'promptCacheAffinity',
  'publicDocumentFetch',
  'readBoundedResponseBody',
  'readBoundedResponseText',
  'readableDocument',
  'requestAuthorization',
  'snapshotHeaders',
  'snapshotToChatResponse',
  'staticRequestAuthorizer',
  'throwIfRequestEnded',
  'withFetchedDocumentPlaceholders',
] as const;

test('each IR helper on provider-utils is the core IR export', () => {
  for (const name of IR_HELPERS) {
    assert.notEqual(providerUtils[name], undefined, name);
    assert.equal(providerUtils[name], ir[name], name);
  }
});

test('the provider guide lists every IR helper', () => {
  const guide = new URL('../../../../../docs-website/content/guides/adding-a-provider.md', import.meta.url);
  const text = readFileSync(guide, 'utf8');
  assert.ok(text.includes('@tokedex/core/provider-utils'));
  for (const name of IR_HELPERS) assert.ok(text.includes(`\`${name}\``), name);
});
