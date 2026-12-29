import type { DeploymentPrice } from './route-context.js';
import type { WorkspaceStatus } from './model.js';
import type { PolicySource } from './policy.js';

/**
 * Why a workspace's keys can or cannot call a model, most fundamental first.
 * A paused workspace's inference keys are suspended until it is resumed, so
 * there every model is `workspace_paused`, whatever else holds.
 */
export type ModelAvailability = 'workspace_paused' | 'needs_provider_key' | 'provider_off' | 'restricted' | 'not_listed' | 'available';

/** One model in a workspace's availability. */
export interface ModelAvailabilityEntry {
  readonly id: string;
  readonly kind: string;
  /** The providers its deployments call; a router's are its candidates'. */
  readonly providers: readonly string[];
  readonly status: ModelAvailability;
  /** Whether model access keeps it from the workspace, whatever reason `status` gives first. */
  readonly restricted: boolean;
  /** Its providers turned off in the workspace. */
  readonly providersOff: readonly string[];
  /**
   * While it is `available` there, what a call to it costs on each
   * deployment the workspace's keys can reach now (a ready provider that is
   * on there), one entry per provider and upstream model; absent otherwise,
   * and where the gateway keeps no price list.
   */
  readonly prices?: readonly DeploymentPrice[];
}

/** One upstream provider in a workspace's availability. */
export interface ProviderAvailabilityEntry {
  readonly id: string;
  readonly displayName: string;
  /** Turned off in the workspace (whatever its credentials), else connected when one of its deployments is ready. */
  readonly status: 'off' | 'connected' | 'not_configured';
  /** Every model it serves, whether or not the workspace's keys can call it. */
  readonly models: number;
  /**
   * The models the workspace's keys can call through it now: `available`
   * there, with a ready deployment on it, and it on there. None where it is
   * off, not configured, or the workspace is paused.
   */
  readonly callableModels: number;
}

/** `GET /control/v1/workspaces/:workspaceId/availability`. */
export interface WorkspaceAvailability {
  readonly object: 'workspace_availability';
  readonly workspaceId: string;
  /** The workspace's own status; when `paused`, every model is `workspace_paused`. */
  readonly workspaceStatus: WorkspaceStatus;
  readonly modelAccess: { readonly mode: 'all' | 'listed'; readonly listed: readonly string[] | null; readonly source: PolicySource | null };
  readonly models: readonly ModelAvailabilityEntry[];
  readonly providers: readonly ProviderAvailabilityEntry[];
}
