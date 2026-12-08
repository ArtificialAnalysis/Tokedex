import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createWorkloadIdentityMinter, type IdentitySources, type WorkloadIdentityMinter } from '@tokedex/core/provider-utils';
import { GatewayError, type EnvSource } from '@tokedex/engine';

/** The deployer's identity sources: `{ "<name>": { "file": "<absolute path>", "binding": "<NAME>" } }`. */
export const IDENTITY_SOURCES_ENV = 'TOKEDEX_IDENTITY_SOURCES';

const SOURCE = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
const REFERENCE = /^[A-Z][A-Z0-9_]{2,127}$/u;
const MAX_TOKEN_BYTES = 16 * 1024;

interface Source {
  readonly binding: string;
  readonly file: string;
}

function invalid(message: string): never {
  throw new GatewayError('Configuration', `${IDENTITY_SOURCES_ENV}: ${message}`);
}

function narrow(name: string, value: unknown): Source {
  if (!SOURCE.test(name)) invalid('a source name must be lowercase letters, digits, dots, dashes or underscores');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`source ${name} must be an object`);
  const { binding, file, ...rest } = value as Record<string, unknown>;
  if (typeof binding !== 'string' || !REFERENCE.test(binding)) invalid(`source ${name} needs a binding`);
  if (typeof file !== 'string' || !file.startsWith('/') || Object.keys(rest).length > 0) invalid(`source ${name} needs exactly an absolute file path and a binding`);
  return { binding, file };
}

// One open handle: its type and size are the bytes read, even while the kubelet swaps the projected volume's symlink.
// Non-blocking, so a path that is a pipe or device is refused instead of holding a filesystem thread.
async function readTokenFile(name: string, path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new GatewayError('Configuration', `identity source ${name} is not a token file`);
    const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_TOKEN_BYTES) throw new GatewayError('Configuration', `identity source ${name} is not a token file`);
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Reads the identity sources the deployer declared at startup, or undefined
 * when none is. Only the deployer chooses a file: a principal names a source,
 * and only one bound to its own binding.
 */
export function identitySourcesFromEnv(env: EnvSource): IdentitySources | undefined {
  const text = env[IDENTITY_SOURCES_ENV];
  if (text === undefined || text.trim() === '') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { invalid('is not JSON'); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) invalid('must be a JSON object of named sources');
  const sources = new Map(Object.entries(parsed as Record<string, unknown>).map(([name, value]) => [name, narrow(name, value)] as const));
  return {
    bound: (name, binding) => sources.get(name)?.binding === binding,
    async read(name) {
      const source = sources.get(name);
      if (source === undefined) throw new GatewayError('Configuration', `identity source ${name} is not declared`);
      return readTokenFile(name, source.file);
    },
  };
}

/** The gateway's one minter, over the deployer's sources, or undefined when none is declared. */
export function workloadIdentityMinterFromEnv(env: EnvSource, fetchImpl: typeof fetch, report: (message: string) => void): WorkloadIdentityMinter | undefined {
  const sources = identitySourcesFromEnv(env);
  return sources === undefined ? undefined : createWorkloadIdentityMinter({ fetch: fetchImpl, sources, report });
}
