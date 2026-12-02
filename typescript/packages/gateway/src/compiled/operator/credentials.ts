// Which credential an operator-declared model may present. Operator input
// chooses the name, so it is an allowlist: only names carrying the dedicated
// prefix, whether stored in custody or set in the environment. Naming a key
// that way is what makes it available to operator models; any other stored key
// or process variable stays out of reach. Anything reviewed serving or the
// gateway itself uses is refused as a second layer, before either store is read.

import type { OperatorCredentialReference, OperatorCredentialResolver } from '@tokedex/custom-models';
import type { EnvSource } from '@tokedex/engine';
import { credentialSpellings } from '../../config/credential-spellings.js';
import type { StoreState } from '../../config/store-state.js';

export const OPERATOR_KEY_PREFIX = 'AA_OPERATOR_KEY_';
const RESERVED_PREFIX = 'TOKEDEX_';
const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{2,127}$/u;

export class OperatorCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorCredentialError';
  }
}

interface CredentialBinding {
  readonly providerId: string;
  readonly credentialResolverRef: { readonly kind: string; readonly reference: string };
}

/**
 * Every name reviewed serving may read, with the alternate spellings its
 * resolver also tries: the installed authority's references and the trusted
 * bindings' names.
 */
export function reviewedCredentialNames(
  deployments: readonly CredentialBinding[],
  trustedBindings: readonly { readonly providerId: string; readonly credential: string }[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { providerId, credentialResolverRef } of deployments) {
    for (const name of credentialSpellings(providerId, credentialResolverRef.reference)) names.add(name);
  }
  for (const { providerId, credential } of trustedBindings) {
    for (const name of credentialSpellings(providerId, credential)) names.add(name);
  }
  return names;
}

function nameOf(reference: Exclude<OperatorCredentialReference, { readonly provider: string } | { readonly pool: string }>): string {
  return 'custody' in reference ? reference.custody : reference.environment;
}

/**
 * Refuse a credential reference an operator model may not use. `custody` is
 * false in store-free `--config` mode, which has no custody.
 */
export function assertOperatorCredential(
  reference: OperatorCredentialReference,
  reserved: ReadonlySet<string>,
  options: { readonly custody: boolean },
): void {
  if ('provider' in reference) throw new OperatorCredentialError('provider credentials require an admitted provider binding');
  if ('pool' in reference) throw new OperatorCredentialError('pool credentials require an admitted pool binding');
  const name = nameOf(reference);
  if (!CREDENTIAL_NAME.test(name)) throw new OperatorCredentialError(`credential name ${JSON.stringify(name)} is not an upper-case variable name`);
  if (name.startsWith(RESERVED_PREFIX)) throw new OperatorCredentialError(`credential name ${name} is reserved for the gateway`);
  if (reserved.has(name)) throw new OperatorCredentialError(`credential name ${name} belongs to reviewed serving or a custom model key pool`);
  if (!name.startsWith(OPERATOR_KEY_PREFIX) || name.length === OPERATOR_KEY_PREFIX.length) {
    throw new OperatorCredentialError(`operator credential names must start with ${OPERATOR_KEY_PREFIX}`);
  }
  if ('custody' in reference && !options.custody) {
    throw new OperatorCredentialError('custody credentials need the gateway store; use an AA_OPERATOR_KEY_ environment variable');
  }
}

export interface OperatorCredentialResolverOptions {
  readonly reserved: ReadonlySet<string>;
  readonly state: StoreState | undefined;
  readonly baseEnv: EnvSource;
  readonly resolveSealedKey?: (state: StoreState, name: string) => string;
  readonly isSealedKeyReady?: (state: StoreState, name: string) => boolean;
}

/**
 * The operator engine's only credential resolver. A custody reference reads
 * custody and nothing else; an environment reference reads the environment
 * and nothing else. The reference is checked before either store is read.
 */
export function createOperatorCredentialResolver(options: OperatorCredentialResolverOptions): OperatorCredentialResolver {
  const custody = options.state !== undefined;
  const check = (reference: OperatorCredentialReference) => assertOperatorCredential(reference, options.reserved, { custody });
  return {
    resolve(reference) {
      check(reference);
      if ('provider' in reference || 'pool' in reference) throw new OperatorCredentialError('pooled and provider credentials require an admitted binding');
      return () => {
        if ('custody' in reference) {
          const state = options.state;
          if (state?.sealedKeys?.[reference.custody] === undefined || options.resolveSealedKey === undefined) {
            throw new OperatorCredentialError(`operator credential ${reference.custody} is not in custody`);
          }
          const value = options.resolveSealedKey(state, reference.custody);
          if (value === '') throw new OperatorCredentialError(`operator credential ${reference.custody} is empty`);
          return value;
        }
        const value = options.baseEnv[reference.environment];
        if (typeof value !== 'string' || value === '') throw new OperatorCredentialError(`operator credential ${reference.environment} is not set`);
        return value;
      };
    },
    isReady(reference) {
      try {
        check(reference);
      } catch {
        return false;
      }
      if ('provider' in reference || 'pool' in reference) return false;
      if ('custody' in reference) {
        const state = options.state;
        return state?.sealedKeys?.[reference.custody] !== undefined && (options.isSealedKeyReady?.(state, reference.custody) ?? false);
      }
      const value = options.baseEnv[reference.environment];
      return typeof value === 'string' && value !== '';
    },
  };
}
