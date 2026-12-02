import { GatewayError } from '@tokedex/engine';
import { assertAdminStateInitialized, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { editAdminSource, editAdminToggles } from './admin-addresses.js';
import { adminSourceGroup } from './admin-configuration.js';
import type { CompiledGroupManager } from './group-authoring.js';

/** The toggle API edits the same sparse intent over the installed reviewed Groups. */
export function createAdminGroupManager(installed: AdminInstalledAuthority): CompiledGroupManager {
  return {
    mutateToggles: (state, changes) => editAdminToggles(state, installed, changes),
    group(state, groupId) {
      assertAdminStateInitialized(state);
      // The reviewed source Group, not whatever now answers at its own address.
      const group = adminSourceGroup(installed.authoring, state.adminConfiguration!.aliases, groupId);
      if (group === undefined) throw new GatewayError('Configuration', 'compiled Group does not exist');
      return group;
    },
    mutate(state, mutation) {
      return editAdminSource(state, installed, mutation.groupId, {
        enabled: mutation.kind === 'enable',
        ...(mutation.kind === 'enable' && mutation.listed !== undefined ? { listed: mutation.listed } : {}),
      });
    },
  };
}
