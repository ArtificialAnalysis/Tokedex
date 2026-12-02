// Pure control-plane operations over `StoreState`. The single source of the
// CRUD business rules — shared by the HTTP control-plane router AND the CLI
// verbs (both are thin clients of these functions). Every function is
// referentially transparent: it returns a NEW `StoreState` (or a read view)
// and never mutates its input. Conflict/absence rules throw typed
// `GatewayError`s so callers map them to HTTP status uniformly.
//
// These checks are structural/relational (duplicate name, ≥1 model, resource
// presence); the deeper provider-shape gate is `validateConfig`, run when the
// state is applied to the running config.

import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import type { StoredEnvelope } from '@tokedex/credential-envelope';
import { GatewayError } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import type { StoreWriteGuard } from '../config/store.js';

// Persist the embedded observability store's server-settings toggle
// (`server.observability.enabled`). Referentially transparent: returns a NEW
// state, never mutating its input. No guard — enabling/disabling is always a
// valid, recoverable state; the store activates on the next restart (option 1,
// no hot reload). Setting `false` writes an explicit `enabled: false` (rather
// than deleting the field) so the config records the operator's choice.
export function setObservabilityEnabled(state: StoreState, enabled: boolean): StoreState {
  return withConfig(state, {
    ...state.config,
    server: { ...state.config.server, observability: { ...state.config.server.observability, enabled } },
  });
}

/**
 * Replace the stored master-key verifier — `master-key rotate`.
 *
 * Takes the VERIFIER, never the key. The plaintext is hashed by the caller
 * (`master-key-rotate.ts`) and dropped there, so no `StoreState` this function
 * touches has ever held it and no caller can persist one by accident — the same
 * rule `setSealedKey` follows for provider credentials.
 *
 * No guard, like `setObservabilityEnabled`: replacing a verifier is always a
 * valid, recoverable state. The rule that matters is what this does NOT do —
 * `sealedKeys`, `credentialVersions`, compiled authoring and `virtualKeys` all
 * ride through BY REFERENCE, which is the object-level form of the acceptance
 * criterion that a rotate leaves every provider credential untouched. Anything
 * that re-derived them here could re-seal or re-version a credential as a side
 * effect of an operator recovering a lost master key.
 */
export function rotateMasterKeyVerifier(state: StoreState, verifier: string): StoreState {
  return withConfig(state, { ...state.config, server: { ...state.config.server, masterKeyVerifier: verifier } });
}

/**
 * Every sealed credential binding, sorted so the CLI and `GET /control/keys`
 * render a stable order.
 */
export function listKeyNames(state: StoreState): ReadonlyArray<string> {
  return Object.keys(state.sealedKeys ?? {}).sort();
}

/**
 * Store a credential AS A SEALED ENVELOPE. The only write path for provider
 * credentials — sealing itself is async and lives in
 * `credential-custody.ts`, so what arrives here is already an envelope and this
 * function stays pure like every other operation.
 */
// ── TOKEDEX_* IS A RESERVED CREDENTIAL NAME SPACE ────────────────
//
// Reject gateway configuration names at every credential write path. Serving
// resolves only admitted credential bindings and separately refuses reserved
// names in compiled/from-store.ts, keeping credentials apart from gateway settings.

export const RESERVED_CREDENTIAL_NAME_PREFIX = 'TOKEDEX_';

/** Refuse a credential binding name that would shadow gateway configuration. */
export function assertStorableCredentialName(name: string): void {
  if (!name.startsWith(RESERVED_CREDENTIAL_NAME_PREFIX)) return;
  throw new GatewayError(
    'BadRequest',
    `credential names beginning "${RESERVED_CREDENTIAL_NAME_PREFIX}" are reserved for gateway configuration and ` +
      `cannot be stored — a stored value that shadowed one (for example TOKEDEX_VERIFIER_ROOT) would silently ` +
      `reconfigure the gateway's own authentication. Set "${name}" in the process environment instead.`
  );
}

export function setSealedKey(state: StoreState, name: string, envelope: StoredEnvelope, credentialVersion: number): StoreState {
  assertStorableCredentialName(name);
  return {
    ...state,
    sealedKeys: { ...(state.sealedKeys ?? {}), [name]: envelope },
    // Recorded ALONGSIDE the envelope, in the same pure step, so the column and
    // the row can never disagree about which version this binding is on.
    // `credentialVersion` is REQUIRED rather than defaulted: a
    // default is how a call site silently keeps writing version 1, which is the
    // defect being closed.
    credentialVersions: { ...(state.credentialVersions ?? {}), [name]: credentialVersion },
  };
}

/**
 * The version a stored envelope for `name` must authenticate under.
 *
 * ABSENT MEANS 1 — see `StoreState.credentialVersions`. This is the value
 * `credentialAad` reconstructs at open time, so it must be derived from the
 * store's own columns and never from the envelope being opened.
 */
export const FIRST_CREDENTIAL_VERSION = 1;

export function credentialVersionOf(state: StoreState, name: string): number {
  return state.credentialVersions?.[name] ?? FIRST_CREDENTIAL_VERSION;
}

/**
 * The version the NEXT write to `name` must be sealed under.
 *
 * A binding nobody has written starts at 1. Anything already known — a sealed
 * row or a name whose version survives its deletion —
 * advances. Advancing is the whole mechanism: it is what makes the previous
 * envelope's AAD stop matching.
 */
export function nextCredentialVersion(state: StoreState, name: string): number {
  const recorded = state.credentialVersions?.[name];
  if (recorded !== undefined) return recorded + 1;
  const known = name in (state.sealedKeys ?? {});
  return known ? FIRST_CREDENTIAL_VERSION + 1 : FIRST_CREDENTIAL_VERSION;
}

/**
 * A `keys set` whose minted version was outrun by a concurrent write to the
 * same binding. The write was REFUSED before anything reached disk; the caller
 * either retries against the current state (the HTTP route does) or reports it
 * (the one-shot CLI does — the message is the operator's whole recovery).
 */
export class CredentialVersionConflictError extends GatewayError {
  constructor(name: string, mintedVersion: number) {
    super(
      'Conflict',
      `the credential binding "${name}" was written concurrently: version ${mintedVersion} was minted from a state ` +
        'another write has since superseded. Nothing was changed — re-run the command to seal against the current state.'
    );
    this.name = 'CredentialVersionConflictError';
  }
}

/**
 * The compare-and-swap for a sealed credential write.
 *
 * `seal` binds the minted version into the envelope's AAD, and the version was
 * computed from the CALLER'S snapshot — so by the time the write reaches disk,
 * a concurrent set of the same binding may already occupy that version. Letting
 * it land would give two different envelopes the same AAD (the retired one
 * would open again, defeating anti-resurrection) and silently overwrite the
 * other writer's credential. This guard makes that impossible: the minted
 * version must still be the durable state's successor at publish time, checked
 * atomically with the publish (see `StoreWriteGuard`).
 */
export function credentialVersionWriteGuard(name: string, mintedVersion: number): StoreWriteGuard {
  return (durable) => {
    const expected = durable === undefined ? FIRST_CREDENTIAL_VERSION : nextCredentialVersion(durable, name);
    if (expected !== mintedVersion) throw new CredentialVersionConflictError(name, mintedVersion);
  };
}

export function removeKey(state: StoreState, name: string): StoreState {
  const sealed = state.sealedKeys ?? {};
  if (!(name in sealed)) {
    throw new GatewayError('NotFound', `no key named "${name}"`);
  }
  const nextSealed: Record<string, StoredEnvelope> = {};
  for (const [k, v] of Object.entries(sealed)) {
    if (k !== name) nextSealed[k] = v;
  }
  // `credentialVersions` is deliberately NOT pruned: the counter is monotone per
  // binding NAME so that delete → re-create cannot hand a retired envelope a
  // version it matches again. It holds no secret — a name and an
  // integer — so retaining it costs nothing.
  return { ...state, sealedKeys: nextSealed };
}

function withConfig(state: StoreState, config: StoreState['config']): StoreState {
  return { ...state, config };
}

export interface GatewayStatus {
  readonly deploymentGroups: readonly { readonly groupId: string; readonly clientDialectId: string; readonly publicModelId: string; readonly enabled: boolean; readonly listed: boolean }[];
  readonly modelGroups: readonly { readonly modelGroupId: string; readonly publicModelId: string }[];
  readonly keyNames: readonly string[];
}

/** `modelGroups`, when supplied, is the live runtime's inventory, which also holds resolved installed routers. */
export function status(state: StoreState, modelGroups?: GatewayStatus['modelGroups']) {
  const tenant = state.compiledAuthoring === undefined ? undefined : narrowTenantConfiguration(state.compiledAuthoring.tenantConfiguration);
  return {
    deploymentGroups: (tenant?.deploymentGroups ?? []).map(({ groupId, clientDialectId, publicModelId, enabled, discovery }) => ({ groupId, clientDialectId, publicModelId, enabled, listed: discovery.listed })),
    modelGroups: (modelGroups ?? tenant?.modelGroups ?? []).map(({ modelGroupId, publicModelId }) => ({ modelGroupId, publicModelId })),
    keyNames: listKeyNames(state),
  } satisfies GatewayStatus;
}
