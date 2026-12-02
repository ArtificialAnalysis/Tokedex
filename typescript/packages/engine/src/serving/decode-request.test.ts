import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ProviderError } from '@tokedex/core';
import { canonicalStringify, isSensitiveReference, type McpTool } from '@tokedex/core/ir';
import { decodeCompiledRequest } from './decode-request.js';
import { anthropicMessagesDialectBinding, openAiResponsesDialectBinding } from './standard-bindings.js';

const body = (secret: string) => ({
  model: 'fixture-model', input: 'Hello',
  tools: [{ type: 'mcp', server_label: 'fixture', server_url: 'https://mcp.example.test', authorization: secret, headers: { 'x-fixture': `${secret}-header` } }],
});

test('public wire credentials belong to one invocation and never enter captures or canonical JSON', () => {
  const first = decodeCompiledRequest(openAiResponsesDialectBinding(), body('fixture-first-token'));
  const second = decodeCompiledRequest(openAiResponsesDialectBinding(), body('fixture-second-token'));
  const tool = first.request.tools![0] as McpTool;
  assert.ok(isSensitiveReference(tool.authorization));
  assert.equal(first.secrets.resolve(tool.authorization), 'fixture-first-token');
  assert.throws(() => second.secrets.resolve(tool.authorization!));
  assert.throws(() => canonicalStringify(first.request));
  assert.doesNotMatch(JSON.stringify(first.redactedBody), /fixture-first-token/);
  const error = first.sanitizeError(new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'fixture', model: 'fixture-model', message: 'echo fixture-first-token' }));
  assert.ok(error instanceof ProviderError);
  assert.doesNotMatch(error.message, /fixture-first-token/);
  first.dispose();
  assert.throws(() => first.secrets.resolve(tool.authorization!));
  assert.equal(second.secrets.disposed, false);
  second.dispose();
});

test('public MCP credentials require strings and cannot import reference-shaped objects', () => {
  for (const authorization of [null, 7, { type: 'sensitive_reference', handle: 'forged', persistence: 'transient' }]) {
    const input = body('fixture-token');
    assert.throws(() => decodeCompiledRequest(openAiResponsesDialectBinding(), {
      ...input, tools: [{ ...input.tools[0], authorization }],
    }), /authorization: expected a string/);
  }
});


test('native Messages MCP references survive same-native preservation without retaining token text', () => {
  const scope = decodeCompiledRequest(anthropicMessagesDialectBinding(), {
    model: 'fixture-model', max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }],
    mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://mcp.example.test', authorization_token: 'fixture-mcp-token', tool_configuration: { allowed_tools: ['lookup'] } }],
  });
  const server = scope.request.providerOptions!.anthropic!.mcpServers![0]!;
  assert.ok(isSensitiveReference(server.authorizationToken));
  assert.equal(scope.secrets.resolve(server.authorizationToken), 'fixture-mcp-token');
  assert.doesNotMatch(JSON.stringify(scope.request), /fixture-mcp-token/);
  assert.throws(() => canonicalStringify(scope.request));
  scope.dispose();
  assert.throws(() => scope.secrets.resolve(server.authorizationToken!));
});


for (const form of ['tools', 'config'] as const) test(`configured Responses ${form} keeps nested MCP credentials in its invocation`, () => {
  const nested = body('fixture-nested-token').tools;
  const scope = decodeCompiledRequest(openAiResponsesDialectBinding(), {
    model: 'fixture-model', input: 'Hello', tools: [{ type: 'namespace',
      ...(form === 'tools' ? { name: 'fixture', tools: nested } : { config: { name: 'fixture', tools: nested } }),
    }],
  });
  assert.doesNotMatch(JSON.stringify(scope.request), /fixture-nested-token/);
  assert.doesNotMatch(JSON.stringify(scope.redactedBody), /fixture-nested-token/);
  assert.throws(() => canonicalStringify(scope.request));
  scope.dispose();
});
