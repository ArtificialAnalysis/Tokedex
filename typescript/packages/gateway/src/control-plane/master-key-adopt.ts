// The deployment's TOKEDEX_MASTER_KEY is the master key. To change it, an
// operator sets a new value (at least 32 visible ASCII characters, no comma)
// and restarts; at start-up this module notices the value no longer matches
// the store's verifier and replaces the verifier with it.
//
// It is `master-key rotate` without the terminal: the same orchestration (the
// writer-ownership check, the audit journal, the `master_key.rotate` event, the
// whole-state compare-and-swap), so a key changed this way is recorded and
// refused under exactly the conditions a rotate would be. Authority is the
// same as rotate's, too: whoever sets the gateway's environment already runs the
// gateway. A gateway still running with the old value keeps honouring it until
// it restarts, and with shared state a rotation refuses while another replica
// owns the store, so every replica has to stop first.

import { verifyMasterKey } from '../auth/master-key.js';
import type { StateStore } from '../config/store.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { runMasterKeyRotate } from './master-key-rotate.js';
import { runMasterKeyRotateOrchestration } from './master-key-rotate-orchestration.js';
import type { MutationCoordinator } from './mutation-coordinator.js';
import type { PromptIo } from './wizard.js';

const NO_TERMINAL: PromptIo = {
  ask: () => Promise.reject(new Error('a start-up master key change never prompts')),
  askHidden: () => Promise.reject(new Error('a start-up master key change never prompts')),
};

export interface AdoptSuppliedMasterKeyInput {
  readonly store: StateStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The authoring the store's admin publication is verified against; the shipped one by default. */
  readonly installed?: Pick<InstalledCompiledGatewayAuthority, 'authoring'>;
  openCoordinator(): MutationCoordinator | Promise<MutationCoordinator>;
}

/**
 * Make a supplied `TOKEDEX_MASTER_KEY` the master key of an existing store.
 * True when the key was replaced; false when none is supplied, there is no
 * store yet, or the supplied key is already the one in force.
 */
export async function adoptSuppliedMasterKey(input: AdoptSuppliedMasterKeyInput): Promise<boolean> {
  const supplied = input.env[MASTER_KEY_ENV]?.trim();
  if (supplied === undefined || supplied === '') return false;
  const state = await input.store.read();
  if (state === undefined || verifyMasterKey(supplied, state.config.server.masterKeyVerifier, input.env)) return false;
  await runMasterKeyRotateOrchestration({
    store: input.store,
    env: input.env,
    ...(input.installed === undefined ? {} : { installed: input.installed }),
    openCoordinator: () => input.openCoordinator(),
    rotate: (current) =>
      runMasterKeyRotate(NO_TERMINAL, current, {
        env: input.env,
        interactive: false,
        generate: () => {
          throw new Error('a start-up master key change uses the supplied key');
        },
        print: () => undefined,
      }),
    committed: () => undefined,
  });
  return true;
}

/** What start-up says after `adoptSuppliedMasterKey` replaced the key. Never the key itself. */
export function formatMasterKeyAdoptedNotice(): string {
  return `${MASTER_KEY_ENV} changed, so it is now the master key. The previous key no longer signs in.`;
}
