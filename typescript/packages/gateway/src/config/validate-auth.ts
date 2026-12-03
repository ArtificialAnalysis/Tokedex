import { GatewayError } from '@tokedex/engine';
import { isMasterKeyVerifier } from '../auth/master-key.js';
import { VERIFIER_SCHEME } from '../auth/credential-verifier.js';
import { MASTER_KEY_VERIFIER_GUIDANCE, narrowVirtualKeyModels } from './parse.js';
import type { GatewayConfig } from './types.js';

/**
 * The credential half of `validateConfig`, shared with the gateway so
 * both refuse a plaintext credential at construction rather than dropping it.
 */
export function validateAuthConfiguration(config: Pick<GatewayConfig, 'server' | 'virtualKeys'>): void {
  // The SHAPE is checked, not just the presence: a value that is
  // not a stored verifier is almost always a plaintext master key someone
  // renamed the field on, and accepting it would put the token straight back
  // into `config.json` while the schema claimed otherwise. `verifyStored`
  // rejects an unknown scheme at auth time, so an unchecked non-verifier would
  // also lock the operator out with no explanation — fail at load, where the
  // message can say what happened.
  const masterKeyVerifier: unknown = config.server?.masterKeyVerifier;
  // Carries the mint guidance too: the embed API reaches here without
  // passing through the narrower's copy of it.
  if (typeof masterKeyVerifier !== 'string' || masterKeyVerifier === '') {
    throw new GatewayError(
      'Configuration',
      `gateway config: server.masterKeyVerifier is required — ${MASTER_KEY_VERIFIER_GUIDANCE}`
    );
  }
  if (!isMasterKeyVerifier(masterKeyVerifier)) {
    throw new GatewayError(
      'Configuration',
      `gateway config: server.masterKeyVerifier must be a stored verifier (${VERIFIER_SCHEME}:…), not a plaintext key. ` +
        `The master key is never stored — only a one-way keyed digest of it is. Store ${MASTER_KEY_VERIFIER_GUIDANCE}`
    );
  }
  // VERIFIER-ONLY VIRTUAL KEYS, CHECKED HERE AND NOT ONLY IN THE NARROWER. `narrowConfigShape`
  // guards the two UNTRUSTED entry modes (the store file, the declarative file);
  // this gate also guards the EMBED API, where a caller hands
  // `createCompiledGatewayApp` an authentication configuration object directly and no narrowing runs.
  // The release scan found exactly that hole: a `key`-bearing entry passed to
  // the built runtime was silently ignored rather than refused. Ignoring is not
  // safe-by-default — it leaves an embedder believing a credential is live.
  for (const vk of config.virtualKeys ?? []) {
    if ((vk as { key?: unknown }).key !== undefined) {
      throw new GatewayError(
        'Configuration',
        'gateway config: virtualKeys[].key (a plaintext bearer token) is no longer accepted. Virtual keys are ' +
          'server-minted and stored as `keyId` + `verifier`.'
      );
    }
    if (vk.keyId === undefined || vk.verifier === undefined) {
      throw new GatewayError('Configuration', 'gateway config: each virtualKey must carry `keyId` + `verifier`');
    }
    narrowVirtualKeyModels(vk.allowedModels);
  }
}
