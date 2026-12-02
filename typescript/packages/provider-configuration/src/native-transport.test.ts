import assert from 'node:assert/strict';
import { test } from 'vitest';
import { NativeTransportSchema } from './schemas.js';
import { readMessagesWire } from './native-registry/anthropic-messages.js';

const envelope = { model: 'path', anthropicVersion: 'fixture-2099-01-01' } as const;
const transport = { basePath: '', requestPath: '/publishers/fixture/models/{model}:predict', streamPath: '/publishers/fixture/models/{model}:streamPredict' };

test('a Messages envelope needs the model in every request path and a plain version token', () => {
  assert.ok(NativeTransportSchema.safeParse({ ...transport, messagesEnvelope: envelope }).success);
  assert.ok(NativeTransportSchema.safeParse({ basePath: '', requestPath: transport.requestPath, messagesEnvelope: envelope }).success);
  for (const input of [
    { ...transport, requestPath: '/predict', messagesEnvelope: envelope },
    { ...transport, streamPath: '/streamPredict', messagesEnvelope: envelope },
    { ...transport, messagesEnvelope: { ...envelope, model: 'body' } },
    { ...transport, messagesEnvelope: { ...envelope, anthropicVersion: 'fixture 2099' } },
    { ...transport, messagesEnvelope: { ...envelope, anthropicVersion: '' } },
    { ...transport, messagesEnvelope: { ...envelope, extra: true } },
  ]) assert.equal(NativeTransportSchema.safeParse(input).success, false, JSON.stringify(input));
});


test('Bedrock InvokeModel envelope: its reviewed transport parses, and streaming by path needs its own stream path', async () => {
  const { BEDROCK_MESSAGES_HOST } = await import('./messages-hosts.js');
  assert.ok(NativeTransportSchema.safeParse(BEDROCK_MESSAGES_HOST.nativeTransport).success);
  const byPath = { ...envelope, stream: 'path' } as const;
  assert.ok(NativeTransportSchema.safeParse({ ...transport, messagesEnvelope: byPath }).success);
  for (const input of [
    { basePath: '', requestPath: transport.requestPath, messagesEnvelope: byPath },
    { ...transport, streamPath: transport.requestPath, messagesEnvelope: byPath },
    { ...transport, messagesEnvelope: { ...envelope, stream: 'body' } },
    { ...transport, messagesEnvelope: { ...envelope, betas: 'header' } },
    { ...transport, messagesEnvelope: { ...envelope, streamFraming: 'sse' } },
  ]) assert.equal(NativeTransportSchema.safeParse(input).success, false, JSON.stringify(input));
  assert.deepEqual(readMessagesWire({ adapterId: BEDROCK_MESSAGES_HOST.implementationId, messagesWire: { midConversationSystem: 'accepted', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'accepted' } }).kind, 'wire');
});
