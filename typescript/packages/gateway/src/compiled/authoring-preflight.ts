// A credential reveal must not precede a persistence failure already detectable.
import { GatewayError } from '@tokedex/engine';
import { validateStoredAuthoring, type InstalledMemberRoots } from './authoring.js';
import type { StoreState } from '../config/store-state.js';

/** Refuse before a credential mutation exposes a secret it cannot durably retain. */
export function assertStoredAuthoringPersistable(state: StoreState, location: string, stillTrue?: string, roots?: InstalledMemberRoots): void {
  if (state.compiledAuthoring === undefined) return;
  try {
    validateStoredAuthoring(state.compiledAuthoring, roots);
  } catch (rejection) {
    const detail = rejection instanceof Error ? rejection.message : String(rejection);
    throw new GatewayError(
      'Configuration',
      `the compiled catalogue saved in ${location} cannot be persisted by this build (${detail}). No store write was made${stillTrue === undefined ? '' : `, and ${stillTrue}`}`,
    );
  }
}
