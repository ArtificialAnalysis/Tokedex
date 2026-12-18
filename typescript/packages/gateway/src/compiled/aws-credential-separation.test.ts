import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AMBIENT_AWS_CREDENTIAL_NAMES } from '@tokedex/core/provider-utils';
import { OPENAI_COMPATIBLE_HOSTS, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import { BEDROCK_MESSAGES_HOST } from '@tokedex/provider-configuration/messages-hosts';
import { trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { KMS_AWS_CREDENTIAL_ENV } from '../control-plane/kek-custody.js';

// KMS custody reads the gateway's own AWS identity from the ambient AWS_* names.
// Bedrock serving reads only its own names, so neither can hand its key to the
// other, and a self-host that configures both keeps two identities.

test('KMS custody reads exactly the ambient AWS names that provider signing refuses', () => {
  assert.deepEqual([...KMS_AWS_CREDENTIAL_ENV], [...AMBIENT_AWS_CREDENTIAL_NAMES]);
});

test('no reviewed provider credential, companion or slot is a KMS custody name, and Bedrock reads only AWS_BEDROCK_ names', () => {
  const kms = new Set<string>(KMS_AWS_CREDENTIAL_ENV);
  const reviewed = trustedBindingCredentials();
  for (const { providerId, credential } of reviewed) assert.equal(kms.has(credential), false, `${providerId}: ${credential}`);
  for (const host of OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]) {
    for (const ref of Object.values(host.slotResolverRefs ?? {})) assert.equal(kms.has(ref.reference), false, `${host.providerId}: ${ref.reference}`);
  }
  const bedrock = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((host) => host.authProfile?.type === 'aws-sigv4');
  assert.ok(bedrock !== undefined);
  const names = [
    ...reviewed.filter((binding) => binding.providerId === bedrock.providerId).map((binding) => binding.credential),
    ...Object.values(bedrock.slotResolverRefs ?? {}).map((ref) => ref.reference),
  ];
  // The InvokeModel Messages host reads the same region name.
  assert.deepEqual(Object.values(BEDROCK_MESSAGES_HOST.slotResolverRefs).map((ref) => ref.reference), ['AWS_BEDROCK_REGION']);
  assert.equal(BEDROCK_MESSAGES_HOST.providerId, bedrock.providerId);
  // The Bedrock API key is read under Bedrock's own name too, never AWS's AWS_BEARER_TOKEN_BEDROCK, which AWS SDKs read.
  assert.deepEqual(names.sort(), ['AWS_BEDROCK_ACCESS_KEY_ID', 'AWS_BEDROCK_API_KEY', 'AWS_BEDROCK_REGION', 'AWS_BEDROCK_SECRET_ACCESS_KEY', 'AWS_BEDROCK_SESSION_TOKEN', 'AWS_BEDROCK_WORKLOAD_IDENTITY']);
});
