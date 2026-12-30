import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

import { KEYLESS_THINKING_DOMAINS, MESSAGES_HOSTS, messagesHost } from './messages-hosts.js';
import { messagesWireNatives } from './native-registry/anthropic-messages.js';

test('the Messages host rows import nothing, so the isolated catalogue build can load them', () => {
  const source = readFileSync(new URL('./messages-hosts.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import|export\s+[^;]*\sfrom)\s/mu);
});

test('each Messages host row names a registered Messages wire adapter, once', () => {
  const adapters = new Set<string>(messagesWireNatives.map((native) => native.adapterId));
  assert.equal(new Set(MESSAGES_HOSTS.map((host) => host.implementationId)).size, MESSAGES_HOSTS.length);
  for (const host of MESSAGES_HOSTS) {
    assert.ok(adapters.has(host.implementationId), host.implementationId);
    assert.equal(messagesHost(host.implementationId), host);
    assert.equal(new URL(host.origin).protocol, 'https:', host.implementationId);
  }
  assert.equal(messagesHost('anthropic.messages'), undefined);
});

// Literal on purpose: a row is the trust root for where its key is sent, and
// whether the gateway reports a model's ignored controls rather than refusing them.
test('Meta\'s and Z.ai\'s Messages rows send their own key, as a bearer, to their own origin', () => {
  const row = (implementationId: string) => {
    const { implementationId: _id, displayName: _name, continuationDomainId: _domain, ...pinned } = messagesHost(implementationId)!;
    return pinned;
  };
  assert.deepEqual(row('meta.messages'), {
    providerId: 'meta', providerApiId: 'meta-messages', origin: 'https://api.meta.ai',
    providerTenantId: 'meta-default', credential: 'META_API_KEY', authProfileId: 'meta.bearer',
  });
  assert.deepEqual(row('zai.messages'), {
    providerId: 'zai', providerApiId: 'zai-messages', origin: 'https://api.z.ai/api/anthropic',
    providerTenantId: 'zai-default', credential: 'ZAI_API_KEY', authProfileId: 'zai.bearer', reportsUnhonouredControls: true,
  });
});

test('the Baseten, Verda, FriendliAI and GMI rows bind each host account as its docs state', () => {
  assert.deepEqual(messagesHost('baseten.messages'), {
    implementationId: 'baseten.messages', providerId: 'baseten', providerApiId: 'baseten-messages', displayName: 'Baseten',
    origin: 'https://inference.baseten.co', providerTenantId: 'baseten-default', credential: 'BASETEN_API_KEY',
    authProfileId: 'baseten.bearer', continuationDomainId: 'zai.messages.conversation',
  });
  assert.deepEqual(messagesHost('verda.messages'), {
    implementationId: 'verda.messages', providerId: 'verda', providerApiId: 'verda-messages', displayName: 'Verda',
    origin: 'https://inference.verda.com', providerTenantId: 'verda-default', credential: 'VERDA_API_KEY',
    authProfileId: 'verda.bearer', continuationDomainId: 'zai.messages.conversation', reportsUnhonouredControls: true,
  });
  assert.deepEqual(messagesHost('friendli-ai.messages'), {
    implementationId: 'friendli-ai.messages', providerId: 'friendli-ai', providerApiId: 'friendli-ai-messages', displayName: 'FriendliAI',
    origin: 'https://api.friendli.ai/serverless', providerTenantId: 'friendli-ai-default', credential: 'FRIENDLI_AI_API_KEY',
    authProfileId: 'friendli-ai.bearer', continuationDomainId: 'zai.messages.conversation',
  });
  assert.deepEqual(messagesHost('gmi.messages'), {
    implementationId: 'gmi.messages', providerId: 'gmi', providerApiId: 'gmi-messages', displayName: 'GMI Cloud',
    origin: 'https://api.gmi-serving.com', providerTenantId: 'gmi-default', credential: 'GMI_API_KEY',
    authProfileId: 'gmi.bearer', continuationDomainId: 'zai.messages.conversation', reportsUnhonouredControls: true,
    streamsMessageStartWithoutStopFields: true,
  });
});

test('the Novita, Crusoe, Databricks, DeepInfra and Makora rows send each key to the origin a probe reached', () => {
  assert.deepEqual(messagesHost('novita.messages'), {
    implementationId: 'novita.messages', providerId: 'novita', providerApiId: 'novita-messages', displayName: 'Novita',
    origin: 'https://api.novita.ai/anthropic', providerTenantId: 'novita-default', credential: 'NOVITA_API_KEY',
    authProfileId: 'novita.bearer', continuationDomainId: 'zai.messages.conversation', reportsUnhonouredControls: true,
    streamsMessageStartWithoutStopFields: true,
  });
  assert.deepEqual(messagesHost('crusoe.messages'), {
    implementationId: 'crusoe.messages', providerId: 'crusoe', providerApiId: 'crusoe-messages', displayName: 'Crusoe',
    origin: 'https://managed-inference-api-proxy.crusoecloud.com', providerTenantId: 'crusoe-default', credential: 'CRUSOE_API_KEY',
    authProfileId: 'crusoe.bearer', continuationDomainId: 'zai.messages.conversation',
  });
  assert.deepEqual(messagesHost('databricks.messages'), {
    implementationId: 'databricks.messages', providerId: 'databricks', providerApiId: 'databricks-messages', displayName: 'Databricks',
    origin: 'https://{instance}.cloud.databricks.com/ai-gateway/anthropic', providerTenantId: 'databricks-default', credential: 'DATABRICKS_API_KEY',
    authProfileId: 'databricks.bearer', continuationDomainId: 'zai.messages.conversation', reportsUnhonouredControls: true,
    slots: { instance: { kind: 'host-label', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' } },
    slotResolverRefs: { instance: { kind: 'environment', reference: 'DATABRICKS_WORKSPACE' } },
  });
  assert.deepEqual(messagesHost('deepinfra.messages'), {
    implementationId: 'deepinfra.messages', providerId: 'deepinfra', providerApiId: 'deepinfra-messages', displayName: 'DeepInfra',
    origin: 'https://api.deepinfra.com/anthropic', providerTenantId: 'deepinfra-default', credential: 'DEEPINFRA_API_KEY',
    authProfileId: 'deepinfra.bearer', continuationDomainId: 'alibaba.messages.conversation', reportsUnhonouredControls: true,
  });
  assert.deepEqual(messagesHost('makora.messages'), {
    implementationId: 'makora.messages', providerId: 'makora', providerApiId: 'makora-messages', displayName: 'Makora',
    origin: 'https://inference.makora.com', providerTenantId: 'makora-default', credential: 'MAKORA_API_KEY',
    authProfileId: 'makora.bearer', continuationDomainId: 'alibaba.messages.conversation', reportsUnhonouredControls: true,
  });
});

test('the Bitdeer row sends its key, as a bearer, to the origin a probe reached', () => {
  assert.deepEqual(messagesHost('bitdeer.messages'), {
    implementationId: 'bitdeer.messages', providerId: 'bitdeer', providerApiId: 'bitdeer-messages', displayName: 'Bitdeer',
    origin: 'https://api-inference.bitdeer.ai', providerTenantId: 'bitdeer-default', credential: 'BITDEER_API_KEY',
    authProfileId: 'bitdeer.bearer', continuationDomainId: 'alibaba.messages.conversation', reportsUnhonouredControls: true,
  });
});

test('every domain that takes thinking under any key is a Messages host\'s', () => {
  for (const domain of KEYLESS_THINKING_DOMAINS) assert.ok(MESSAGES_HOSTS.some((host) => host.continuationDomainId === domain), domain);
  assert.ok(!KEYLESS_THINKING_DOMAINS.includes('anthropic.messages.conversation'), 'Claude checks its signatures');
});

test('the Together Messages endpoint authenticates with the serverless bearer key', () => {
  const host = MESSAGES_HOSTS.find(row => row.credential === 'TOGETHERAI_API_KEY');
  assert.ok(host);
  assert.equal(host.origin, 'https://api.together.ai');
  assert.equal(host.authProfileId, 'togetherai.bearer');
  assert.equal(host.providerApiId, 'togetherai-messages');
});
