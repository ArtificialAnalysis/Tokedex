// A declarative compiled gateway file. It carries the same sparse admin intent
// a store does, and derives against the installed reviewed catalogue at boot,
// so a file and a store with the same intent serve the same authority.

import { GatewayError } from '@tokedex/engine';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { isMasterKeyVerifier } from '../auth/master-key.js';
import { VERIFIER_SCHEME } from '../auth/credential-verifier.js';
import { MASTER_KEY_VERIFIER_GUIDANCE, isObject, narrowServer, narrowVirtualKey } from '../config/parse.js';
import { narrowProviderKeyPools, validateProviderKeyPools, type ProviderKeyPools } from '../config/provider-key-pools.js';
import type { StoreState } from '../config/store-state.js';
import type { GatewayConfig, VirtualKey } from '../config/types.js';
import { emptyAdminIntent, narrowAdminAliases, type AdminConfiguration } from './admin-configuration.js';
import { initializeAdminState, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { operatorModelGroupContext } from './admin-model-groups.js';

export const COMPILED_CONFIG_SCHEMA_VERSION = 'compiled-gateway-config.v2';

export interface CompiledConfigFile {
  readonly server: GatewayConfig['server'];
  readonly virtualKeys?: readonly VirtualKey[];
  readonly upstreamErrorMessages?: boolean;
  readonly aliases: AdminConfiguration['aliases'];
  /** Startup pool metadata; credential values come only from referenced environment variables. */
  readonly providerKeyPools?: ProviderKeyPools;
}

const FIELDS = ['schemaVersion', 'server', 'virtualKeys', 'upstreamErrorMessages', 'aliases', 'customModels', 'providerKeyPools'];
const SERVER_FIELDS = ['port', 'masterKeyVerifier', 'maxRequestBytes', 'observability'];
const CREDENTIAL_FIELDS = ['keys', 'sealedKeys'];

export function narrowCompiledConfigFile(value: unknown, source: string): CompiledConfigFile {
  const fail = (detail: string) => new GatewayError('Configuration', `config "${source}": ${detail}`);
  if (!isObject(value) || Array.isArray(value)) throw fail('did not resolve to a config object');
  if (value['schemaVersion'] !== COMPILED_CONFIG_SCHEMA_VERSION) {
    throw fail(`schemaVersion must be "${COMPILED_CONFIG_SCHEMA_VERSION}"`);
  }
  if (Object.keys(value).some((key) => CREDENTIAL_FIELDS.includes(key))) {
    throw fail(
      'provider credentials are never read from a config file; supply each one the catalogue binds ' +
        '(for example OPENAI_API_KEY) through the environment',
    );
  }
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) throw fail(`unknown key "${unknown}"`);

  const server = narrowServer(value['server']);
  const unknownServer = Object.keys(value['server'] as Record<string, unknown>).find((key) => !SERVER_FIELDS.includes(key));
  if (unknownServer === 'allowPrivateNetworkOrigins') {
    throw fail(
      'server.allowPrivateNetworkOrigins is not read from a config file; set TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS=true ' +
        'in the environment to let custom models reach loopback and private networks',
    );
  }
  if (unknownServer !== undefined) throw fail(`unknown key "server.${unknownServer}"`);
  if (!isMasterKeyVerifier(server.masterKeyVerifier)) {
    throw fail(
      `server.masterKeyVerifier must be a stored verifier (${VERIFIER_SCHEME}:…), not a plaintext key. Store ${MASTER_KEY_VERIFIER_GUIDANCE}`,
    );
  }
  if (!Number.isInteger(server.port) || server.port < 0 || server.port > 65_535) {
    throw fail('server.port must be an integer from 0 to 65535');
  }

  if (Object.hasOwn(value, 'customModels')) {
    throw fail('customModels require qualification through the control-plane in store mode; declarative --config mode cannot activate custom endpoints');
  }
  const rawKeys = value['virtualKeys'];
  if (rawKeys !== undefined && !Array.isArray(rawKeys)) throw fail('virtualKeys must be an array');
  const upstreamErrorMessages = value['upstreamErrorMessages'];
  if (upstreamErrorMessages !== undefined && typeof upstreamErrorMessages !== 'boolean') {
    throw fail('upstreamErrorMessages must be a boolean');
  }
  const providerKeyPools = value['providerKeyPools'] === undefined ? undefined : narrowProviderKeyPools(value['providerKeyPools']);
  if ((providerKeyPools?.customPools?.length ?? 0) > 0) throw fail('providerKeyPools.customPools require store mode');
  return {
    server,
    ...(rawKeys === undefined ? {} : { virtualKeys: rawKeys.map((key) => narrowVirtualKey(key)) }),
    ...(upstreamErrorMessages === undefined ? {} : { upstreamErrorMessages }),
    aliases: narrowFileAliases(value['aliases'], fail),
    ...(providerKeyPools === undefined ? {} : { providerKeyPools }),
  };
}

function narrowFileAliases(
  value: unknown,
  fail: (detail: string) => GatewayError,
): AdminConfiguration['aliases'] {
  if (value === undefined) return emptyAdminIntent();
  if (!isObject(value) || Array.isArray(value)) throw fail('aliases must be an object');
  try {
    return narrowAdminAliases({ ...emptyAdminIntent(), ...value });
  } catch (error) {
    throw error instanceof GatewayError ? fail(error.message) : error;
  }
}

/** The in-memory state a file describes, derived and admitted exactly as a store's intent is. */
export function compiledConfigState(
  file: CompiledConfigFile,
  installed: AdminInstalledAuthority,
): StoreState {
  const reviewed = operatorModelGroupContext(installed.authoring).strategies;
  for (const id of Object.keys(file.aliases.modelGroupStrategies ?? {})) {
    if (id.startsWith('model-group.') || reviewed.some((strategy) => strategy.id === id)) {
      throw new GatewayError('Configuration', `operator strategy ${JSON.stringify(id)} uses the reviewed namespace`);
    }
  }
  const state = initializeAdminState(
    {
      config: {
        server: file.server,
        ...(file.virtualKeys === undefined ? {} : { virtualKeys: file.virtualKeys }),
        ...(file.upstreamErrorMessages === undefined ? {} : { upstreamErrorMessages: file.upstreamErrorMessages }),
      },
    },
    installed,
    file.aliases,
    [],
    true,
  );
  if (file.providerKeyPools !== undefined) {
    const admitted = resolveAdminState(state, installed).input as CompiledProviderConfiguration;
    validateProviderKeyPools(narrowProviderKeyPools(file.providerKeyPools), admitted.deployments);
  }
  return state;
}
