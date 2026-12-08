import { GatewayError } from '@tokedex/engine';
import { isMaxRequestBytes } from './request-body-limit.js';
import type { GatewayConfig, VirtualKey } from './types.js';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function narrowConfigShape(value: unknown, source: string): GatewayConfig {
  if (!isObject(value)) throw new GatewayError('Configuration', `config "${source}" did not resolve to a config object`);
  rejectOptOutNearMisses(value, source);
  return {
    server: narrowServer(value['server']),
    ...(value['virtualKeys'] === undefined ? {} : { virtualKeys: narrowVirtualKeys(value['virtualKeys']) }),
    ...(value['upstreamErrorMessages'] === undefined ? {} : { upstreamErrorMessages: booleanField(value['upstreamErrorMessages'], 'upstreamErrorMessages') }),
  };
}

// Unknown top-level keys are ignored (the shared store golden carries keys
// this gateway does not read), so a misspelled opt-out would silently leave its
// default on. For a key whose default publishes something, a near miss —
// same letters ignoring case, `_`/`-`, and a trailing `s` — is refused.
const GUARDED_OPT_OUTS = ['upstreamErrorMessages'] as const;

function nearMissForm(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
}

function rejectOptOutNearMisses(value: Record<string, unknown>, source: string): void {
  for (const key of Object.keys(value)) {
    const intended = GUARDED_OPT_OUTS.find((known) => key !== known && nearMissForm(key) === nearMissForm(known));
    if (intended !== undefined) {
      throw new GatewayError('Configuration', `config "${source}": unknown key "${key}" — did you mean "${intended}"?`);
    }
  }
}

export const MASTER_KEY_VERIFIER_GUIDANCE =
  'the one-way verifier of the master key (hmac1:v1:…), never the key itself. Copy it from a ' +
  'wizard-written store (~/.tokedex/config.json), or compute it in an authoring script with ' +
  'computeMasterKeyVerifier from @tokedex/gateway; see ' +
  'https://github.com/ArtificialAnalysis/Tokedex/blob/main/docs/hardening.md#master-key';

export function narrowServer(value: unknown): GatewayConfig['server'] {
  if (!isObject(value)) throw new GatewayError('Configuration', 'config: server must be an object');
  const port = value['port'];
  if (typeof port !== 'number') throw new GatewayError('Configuration', 'config: server.port must be a number');
  // Not `stringField`: its bare type complaint names neither the field nor
  // where a value comes from.
  const masterKeyVerifier = value['masterKeyVerifier'];
  if (typeof masterKeyVerifier !== 'string' || masterKeyVerifier === '') {
    throw new GatewayError(
      'Configuration',
      `config: server.masterKeyVerifier is required — ${MASTER_KEY_VERIFIER_GUIDANCE}`
    );
  }
  const maxRequestBytes = value['maxRequestBytes'];
  if (maxRequestBytes !== undefined && !isMaxRequestBytes(maxRequestBytes)) {
    throw new GatewayError('Configuration', 'config: server.maxRequestBytes must be a positive whole number of bytes');
  }
  return {
    port,
    masterKeyVerifier,
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
    ...(value['observability'] !== undefined ? { observability: narrowObservability(value['observability']) } : {}),
  };
}

// `server.observability`: `{ enabled?: boolean }`. Additive-optional — absent
// leaves the field off. A present `enabled` must be a boolean.
function narrowObservability(value: unknown): NonNullable<GatewayConfig['server']['observability']> {
  if (!isObject(value) || Array.isArray(value)) {
    throw new GatewayError('Configuration', 'config: server.observability must be an object');
  }
  return {
    ...(value['enabled'] !== undefined ? { enabled: booleanField(value['enabled'], 'server.observability.enabled') } : {}),
  };
}

function narrowVirtualKeys(value: unknown): NonNullable<GatewayConfig['virtualKeys']> {
  if (!Array.isArray(value)) throw new GatewayError('Configuration', 'config: virtualKeys must be an array');
  return value.map((vk) => narrowVirtualKey(vk));
}

export function narrowVirtualKey(value: unknown): VirtualKey {
  if (!isObject(value)) throw new GatewayError('Configuration', 'config: each virtualKey must be an object');
  const allowedModels = narrowVirtualKeyModels(value['allowedModels']);
  // ONE SHAPE. A virtual key is `keyId` + `verifier`. The legacy plaintext `key` is rejected outright:
  // there is no compatibility window, because a window is exactly a period
  // during which a live bearer token sits readable in `config.json`.
  if (value['key'] !== undefined) {
    throw new GatewayError(
      'Configuration',
      'config: virtualKeys[].key (a plaintext bearer token) is no longer accepted. Virtual keys are ' +
        'stored as `keyId` + `verifier`; the token itself is never stored. ' +
        'An existing store\u2019s legacy keys are marked reissue-required on first read — replace them with ' +
        'inference keys minted in the dashboard or with `POST /control/v1/inference-keys`.'
    );
  }
  return {
    keyId: stringField(value['keyId'], 'virtualKeys[].keyId'),
    verifier: stringField(value['verifier'], 'virtualKeys[].verifier'),
    ...(allowedModels === undefined ? {} : { allowedModels }),
  };
}

export function narrowVirtualKeyModels(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new GatewayError('Configuration', 'config: virtualKeys[].allowedModels must be an array');
  return value.map((model) => stringField(model, 'virtualKeys[].allowedModels[]'));
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new GatewayError('Configuration', `config: ${field} must be a string`);
  return value;
}

function booleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new GatewayError('Configuration', `config: ${field} must be a boolean`);
  return value;
}
