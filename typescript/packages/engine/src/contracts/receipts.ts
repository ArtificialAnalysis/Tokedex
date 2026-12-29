import type { CompiledServingSelection } from './serving-selection.js';

/** Non-secret attribution, not a continuation pin or credential locator. */
export interface CompiledServingKey {
  /** Operator-maintained entry ID within the credential slot's pool. */
  readonly id: string;
  /** The compiled credential slot, never its value. */
  readonly slot: string;
  readonly origin: 'workspace' | 'global' | 'environment';
}

/** Private execution identity and selection evidence, kept outside public bodies. */
export interface CompiledDeploymentServingReceipt {
  readonly kind?: undefined;
  /** Descriptive attribution only; never authorizes a key pin. */
  readonly providerKey?: CompiledServingKey;
  readonly authority: {
    readonly tenantId: string;
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
  };
  readonly root: {
    readonly groupId: string;
    readonly clientDialectId: string;
    readonly publicModelId: string;
  };
  readonly serving: {
    /** The ModelGroup that selected the serving group, when one was addressed. */
    readonly modelGroupId?: string;
    readonly groupId: string;
    readonly deploymentId: string;
    /** Proof of the exact credential that served, for retained continuations only. */
    readonly credentialAffinity?: string;
    readonly selection?: CompiledServingSelection;
  };
}

export interface CompiledProviderManagedServingReceipt {
  readonly kind: 'provider-managed';
  readonly providerKey?: CompiledServingKey;
  readonly authority: CompiledDeploymentServingReceipt['authority'];
  readonly root: CompiledDeploymentServingReceipt['root'];
  readonly dispatch: {
    readonly groupId: string;
    readonly deploymentId: string;
    readonly modelGroupId?: string;
  };
  readonly serving: {
    readonly provider: string;
    readonly model: string;
    readonly selection?: CompiledServingSelection;
  };
}

export type CompiledServingReceipt = CompiledDeploymentServingReceipt | CompiledProviderManagedServingReceipt;

/**
 * The Group member a receipt names. A provider that chose the model itself is
 * not known to have served from a deployment, so its receipt names the member
 * the call was sent to.
 */
export function receiptMember(receipt: CompiledServingReceipt): { readonly groupId: string; readonly deploymentId: string } {
  return receipt.kind === 'provider-managed' ? receipt.dispatch : receipt.serving;
}

/**
 * One ModelGroup candidate's admission for a request. A refusal carries a
 * closed `code` a log may keep, and operator-only `reason` text.
 */
export interface CompiledModelGroupAdmission {
  readonly modelId: string;
  readonly groupId: string;
  readonly admitted: boolean;
  /** Before readiness or dispatch. Contains no request values or refusal text. */
  readonly members?: readonly { readonly deploymentId: string; readonly degradations: readonly string[] }[];
  readonly code?: string;
  readonly reason?: string;
}
