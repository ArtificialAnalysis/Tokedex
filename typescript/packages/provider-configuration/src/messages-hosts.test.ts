import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

import { MESSAGES_HOSTS, messagesHost } from './messages-hosts.js';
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
    authProfileId: 'gmi.bearer', continuationDomainId: 'zai.messages.conversation',
  });
});
