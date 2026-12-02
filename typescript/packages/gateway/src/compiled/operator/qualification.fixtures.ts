import { randomUUID } from 'node:crypto';
import type { EnvSource } from '@tokedex/engine';
import type { StoreState } from '../../config/store-state.js';
import { createAdmittedAdminConfiguration, type AdminInstalledAuthority } from '../admin-lifecycle.js';
import { narrowOperatorDeclaration } from './declarations.js';
import { finishOperatorQualification, operatorCredentialBinding, operatorDeclarationRevision, startOperatorQualification } from './qualification-state.js';

/** Synthetic persisted evidence for loading/egress tests, NOT proof that a qualification suite ran. */
export function qualifiedOperatorFixtureState(state: StoreState, installed: AdminInstalledAuthority, baseEnv: EnvSource): StoreState {
  const customModels = (state.adminConfiguration?.customModels ?? []).map((entry) => {
    const parsed = narrowOperatorDeclaration(entry);
    if (typeof parsed === 'string' || parsed.provider !== undefined) return entry;
    const declaration = { ...parsed, price: parsed.price ?? { free: true as const }, qualification: { status: 'pending' as const } };
    const runId = randomUUID();
    const credentialBinding = operatorCredentialBinding(declaration, state, baseEnv);
    return finishOperatorQualification(startOperatorQualification(declaration, { revision: operatorDeclarationRevision(declaration), credentialBinding,
      runId, capNanoUsd: 1_000_000 }), { runId, credentialBinding, completedAt: 1 });
  });
  const generated = createAdmittedAdminConfiguration(installed, state.adminConfiguration!.aliases, customModels);
  return { ...state, adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring };
}
