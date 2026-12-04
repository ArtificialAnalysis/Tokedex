// Local administration verbs behind `tokedex-gateway …` — the offline client
// of the same control-plane operations the HTTP API uses. PURE over
// `StoreState`: returns the next state (for mutations) and a structured,
// secret-free result; the caller (`admin-cli/operations.ts`) owns reading and
// writing the store. No fs, no prompts, and never a credential.

import type { ControlAuditAction, ControlChangedField, ControlEventResource } from '@tokedex/gateway-dashboard/control-events';
import { GatewayError } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import type { EnvSource } from '@tokedex/engine';
import type { StoreWriteGuard } from '../config/store.js';
import {
  assertStorableCredentialName,
  credentialVersionWriteGuard,
  listKeyNames,
  setSealedKey,
} from './operations.js';
import type { CredentialCustody, StagedCredential } from './credential-custody.js';
import { assertCredentialValue, isJsonCredentialBinding } from './provider-configuration.js';
import { dispatchCompiledVerb } from '../compiled/admin-verbs.js';
import type { AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';

// Audit descriptor for a mutating verb, so the offline coordinator can journal
// the exact `control_cli` action without ever serializing the request.
// `resource` is a non-secret stable id, such as a provider/env-var name.
export interface VerbAudit {
  readonly action: ControlAuditAction;
  readonly resource?: ControlEventResource;
  readonly changedFields?: ReadonlyArray<ControlChangedField>;
}

export interface VerbResult {
  /** JSON-serializable and secret-free: what `tokedex-gateway` reports. */
  readonly data: Readonly<Record<string, unknown>>;
  // Present only for mutations; absent for read-only verbs.
  readonly nextState?: StoreState;
  // Present only for mutations — drives the offline audit event.
  readonly audit?: VerbAudit;
  /**
   * Present only for a provider credential set: a credential that is SEALED but not yet durable.
   * The caller owns the store write, so the caller — not this
   * pure verb — is the only thing that can know whether the plaintext may go
   * live. `commit()` it after a successful write, `discard()` it after a failed
   * one. Ignoring it is safe here (a CLI process exits and the server re-primes
   * from disk), but wiring it keeps ONE ordering rule across both clients of the
   * custody seam rather than a rule the HTTP path follows and the CLI does not.
   */
  readonly staged?: StagedCredential;
  /**
   * Present only for a provider credential set: the compare-and-swap the store write must run
   * under. The version sealed into `staged` was minted from the state THIS verb
   * was dispatched over; by write time another process (a running server, a
   * second CLI) may have advanced the binding, and a whole-state write would
   * silently revert it under a colliding version. The caller passes this to
   * `store.write` so that write is refused instead.
   */
  readonly writeGuard?: StoreWriteGuard;
}

/**
 * Every verb except setting a provider credential, which takes its value
 * through `setProviderCredential` so that a secret never enters an argument
 * vector.
 */
export async function dispatchVerb(
  state: StoreState | undefined,
  argv: ReadonlyArray<string>,
  installed?: AdminInstalledAuthority,
  env: EnvSource = {}
): Promise<VerbResult> {
  if (installed !== undefined) assertInstalledAuthority(installed);
  const resource = argv[0];
  const action = argv[1];
  const rest = [...argv.slice(2)];

  switch (`${resource ?? ''} ${action ?? ''}`) {
    case 'keys list':
      return keysList(need(state));
    default: {
      const authority = installed ?? createInstalledCompiledGatewayAuthority();
      const customModels = createAdminCustomModelManager(authority, {
        policy: { allowPrivateNetworkOrigins: env['TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS'] === 'true' }, reservedCredentialNames: new Set(),
      });
      const compiled = resource === undefined || action === undefined ? undefined
        : dispatchCompiledVerb(need(state), resource, action, rest, authority, customModels);
      if (compiled !== undefined) return compiled;
      throw new GatewayError(
        'BadRequest',
        `unknown command "${[resource, action].filter((t) => t !== undefined).join(' ')}"`
      );
    }
  }
}

function need(state: StoreState | undefined): StoreState {
  if (state === undefined) {
    throw new GatewayError(
      'Configuration',
      'no config store found; run `npx @tokedex/gateway` to initialize one, or select an existing embedded store with --store <absolute path>'
    );
  }
  return state;
}

function keysList(state: StoreState): VerbResult {
  return { data: { bindings: listKeyNames(state).map((name) => ({ name })) } };
}

/**
 * Seal and stage one provider credential. `custody` is REQUIRED rather than
 * optional for the same reason it is on the HTTP deps: an optional custody
 * seam is a plaintext write waiting for a caller who forgets it.
 */
export async function setProviderCredential(
  state: StoreState | undefined,
  name: string,
  value: string,
  custody: CredentialCustody
): Promise<VerbResult> {
  const current = need(state);
  if (name === '') throw new GatewayError('BadRequest', 'a provider credential needs a binding name');
  if (value === '') throw new GatewayError('BadRequest', 'a provider credential needs a nonempty value');
  // BEFORE the seal, same as the HTTP route: a reserved name is refused
  // without doing KEK work or staging a credential for a write that must not happen.
  assertStorableCredentialName(name);
  // A JSON credential binding takes one JSON object, as the HTTP route requires; every other binding
  // takes no whitespace through this command line path, as before JSON credentials were accepted.
  assertCredentialValue(current, name, value);
  // \s is JavaScript whitespace, \x00-\x1f ASCII control characters, \x7f DEL.
  if (!isJsonCredentialBinding(current, name) && /[\s\x00-\x1f\x7f]/u.test(value)) {
    throw new GatewayError('BadRequest', `${name} is not a JSON credential binding, so its credential must not contain whitespace`);
  }
  // Sealed BEFORE the next state exists, so no `StoreState` this verb returns
  // has ever held the raw value — the caller cannot persist one by accident.
  const staged = await custody.seal(current, name, value);
  // `name` is the ENV-VAR BINDING name (safe as a resource id); `value` is the
  // secret and NEVER rides the event (only the binding name does).
  return {
    data: { binding: { name, set: true } },
    nextState: setSealedKey(current, name, staged.stored, staged.credentialVersion),
    audit: { action: 'credential.set', resource: { type: 'credential_binding', id: name } },
    staged,
    writeGuard: credentialVersionWriteGuard(name, staged.credentialVersion),
  };
}
