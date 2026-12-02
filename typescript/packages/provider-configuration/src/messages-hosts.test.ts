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
