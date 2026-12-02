import { readFile } from 'node:fs/promises';
import { extname, resolve as resolvePath } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { narrowCompiledConfigFile, type CompiledConfigFile } from '../compiled/config-file.js';
import { narrowProviderKeyPools, type ProviderKeyPools } from './provider-key-pools.js';

export interface DeclarativeConfig { readonly kind: 'compiled'; readonly file: CompiledConfigFile }

/** Store-mode startup input, never merged into the mutable operator document. */
export async function loadProviderKeyPools(env: EnvSource): Promise<ProviderKeyPools | undefined> {
  const path = env.TOKEDEX_PROVIDER_KEY_POOLS_FILE;
  if (path === undefined || path === '') return undefined;
  let value: unknown;
  try { value = (await readConfigDocument(path)).value; }
  catch { throw new GatewayError('Configuration', 'TOKEDEX_PROVIDER_KEY_POOLS_FILE cannot be read as JSON or YAML'); }
  const manifest = narrowProviderKeyPools(value);
  validateProviderKeyPoolSecrets(manifest, env);
  return manifest;
}

/** Startup validation only; metadata listing never calls this or reads values. */
export function validateProviderKeyPoolSecrets(manifest: ProviderKeyPools, env: EnvSource): void {
  for (const pool of [...manifest.slots, ...manifest.customPools ?? []]) for (const entry of pool.entries) {
    if (!env[entry.secret.environment]) throw new GatewayError('Configuration', `providerKeyPools: ${entry.secret.environment} is not set`);
  }
}

export async function loadDeclarativeConfig(path: string): Promise<DeclarativeConfig> {
  const { absolute, value } = await readConfigDocument(path);
  return { kind: 'compiled', file: narrowCompiledConfigFile(value, absolute) };
}

async function readConfigDocument(path: string): Promise<{ absolute: string; value: unknown }> {
  const absolute = resolvePath(path);
  const ext = extname(absolute).toLowerCase();

  if (ext === '.json') {
    return { absolute, value: parseJson(await readFile(absolute, 'utf8'), absolute) };
  }
  if (ext === '.yaml' || ext === '.yml') {
    return { absolute, value: parseYaml(await readFile(absolute, 'utf8')) };
  }
  throw new GatewayError('Configuration', `unsupported config file extension "${ext}" (use .yaml or .json)`);
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new GatewayError('Configuration', `failed to parse JSON config "${path}": ${messageOf(err)}`);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
