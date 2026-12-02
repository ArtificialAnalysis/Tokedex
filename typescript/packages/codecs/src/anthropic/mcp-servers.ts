import { canonicalJson, type AnthropicMcpServer, type JsonObject, type SensitiveValueRegistry, type SensitiveValueResolver } from '@tokedex/core/ir';
import { WireParseError } from '../shared/errors.js';
import { createFromWire, toWire } from '../shared/wire.js';

const fromWire = createFromWire('Anthropic MCP tool configuration is not JSON');

/** Native connector credentials enter invocation custody, never retained wire snapshots. */
export function decodeMcpServers(value: unknown, secrets?: SensitiveValueRegistry): readonly AnthropicMcpServer[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new WireParseError('$.mcp_servers: expected an array');
  return value.map((entry: unknown, index) => {
    const path = `$.mcp_servers[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new WireParseError(`${path}: expected an object`);
    const server = entry as Record<string, unknown>;
    if (Object.keys(server).some((key) => !['type', 'name', 'url', 'authorization_token', 'tool_configuration'].includes(key))) throw new WireParseError(`${path}: unsupported field`);
    if (server.type !== 'url' || typeof server.name !== 'string' || typeof server.url !== 'string') throw new WireParseError(`${path}: expected URL server type, name and url`);
    if (server.authorization_token !== undefined && typeof server.authorization_token !== 'string') throw new WireParseError(`${path}.authorization_token: expected a string`);
    if (server.authorization_token !== undefined && secrets === undefined) throw new WireParseError(`${path}.authorization_token: requires an invocation scope`);
    const configuration = server.tool_configuration;
    if (configuration !== undefined && configuration !== null && (typeof configuration !== 'object' || Array.isArray(configuration))) throw new WireParseError(`${path}.tool_configuration: expected an object`);
    return {
      type: 'url', name: server.name, url: server.url,
      ...(server.authorization_token === undefined ? {} : { authorizationToken: secrets!.store(server.authorization_token) }),
      ...(configuration === undefined ? {} : { toolConfiguration: configuration === null ? null : canonicalJson(fromWire(configuration)) as JsonObject }),
    };
  });
}

/** Resolve connector credentials only while constructing a provider request. */
export function encodeMcpServers(servers: readonly AnthropicMcpServer[], secrets?: SensitiveValueResolver): JsonObject[] {
  return servers.map((server) => ({
    type: server.type, name: server.name, url: server.url,
    ...(server.authorizationToken === undefined ? {} : { authorization_token: requireSecrets(secrets).resolve(server.authorizationToken) }),
    ...(server.toolConfiguration == null ? {} : { tool_configuration: canonicalJson(toWire(server.toolConfiguration)) }),
  }));
}

function requireSecrets(secrets: SensitiveValueResolver | undefined): SensitiveValueResolver {
  if (secrets === undefined) throw new WireParseError('MCP authorization requires an invocation scope');
  return secrets;
}
