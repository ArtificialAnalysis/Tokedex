import * as client from '../../src/client.js';
import { controlRequests, meHolds } from '../../src/user-management/shared.js';
import type { MeView, PrincipalKind } from '../../src/user-management/shared-dto.js';
import { HttpError, type GatewayContext } from './gateway.js';

export type ManagementKind = 'models' | 'providers' | 'vkeys';
type OptionalInventoryField = 'customModels';

/**
 * What the reader may read and change on these pages. Each read is one the
 * gateway serves only install-wide, and a refused one would fail the whole
 * page, so a reader without it is never sent it.
 */
export interface ManagementAccess {
  /** `GET /control/keys`: credential bindings, their env-var names and sources. Without it the Providers page shows the selected workspace's providers. */
  readonly credentials: boolean;
  /** Changing models, catalogue entries and routing. Without it the Models page only shows them. */
  readonly catalogue: boolean;
}

export const FULL_MANAGEMENT_ACCESS: ManagementAccess = { credentials: true, catalogue: true };

/**
 * The reader's access: everything for the master key and on a gateway without
 * user management (`principal` null); otherwise what `/me` holds install-wide,
 * and null until it is read. A `/me` that could not be read grants nothing.
 */
export function managementAccess(principal: PrincipalKind | null, me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null, loadError = ''): ManagementAccess | null {
  if (principal === null || principal === 'master') return FULL_MANAGEMENT_ACCESS;
  if (me === null && loadError === '') return null;
  const holds = (permission: string) => meHolds(me, permission, 'install');
  return { credentials: holds('credentials.read'), catalogue: holds('catalogue.manage') };
}

/**
 * Which Providers page the reader gets: the credential bindings for whoever
 * may read them, the selected workspace's providers for everyone else, and
 * neither until `/me` says which (`access` null), so a reader of a workspace
 * is never shown the administrator's page first.
 */
export function providersPage(access: ManagementAccess | null): 'loading' | 'credentials' | 'workspace' {
  if (access === null) return 'loading';
  return access.credentials ? 'credentials' : 'workspace';
}

/** Whether the Models page only shows models: its reader may not change them. Providers and Virtual keys keep their own controls. */
export function modelsReadOnly(kind: ManagementKind, access: ManagementAccess | null): boolean {
  return kind === 'models' && access !== null && !access.catalogue;
}

export interface ManagementInventory {
  readonly keys: readonly client.KeyView[];
  /** The `vkeys` page's rows, served only by a gateway without user management. */
  readonly vkeys: readonly client.VirtualKeyView[];
  readonly groups: readonly client.CompiledGroupView[];
  readonly customRoutes?: readonly client.CompiledCustomRouteView[];
  readonly modelGroupInventory: readonly client.CompiledModelGroupInventory[];
  /** The deployments the reviewed Groups reach, with their providers' names and catalogue prices. */
  readonly deployments: readonly client.CompiledDeploymentView[];
  readonly capabilities: client.CompiledCapabilities;
  readonly addresses: client.CompiledAddressesView | null;
  readonly customModels: readonly client.CustomModelRow[] | null;
}

/** Identity of the page and principal whose inventory may remain on screen. */
export interface ManagementScope {
  readonly kind: ManagementKind;
  readonly userManagement: boolean;
  readonly access: ManagementAccess;
  readonly request: GatewayContext['request'];
  readonly sessionKey: string;
  readonly ready: boolean;
  readonly grants: string;
}

export interface ManagementInventoryState {
  readonly scope: ManagementScope | null;
  readonly status: 'idle' | 'loading' | 'success' | 'error';
  readonly data: ManagementInventory | null;
  readonly error: string;
}

type InventoryEvent =
  | { type: 'start'; scope: ManagementScope }
  | { type: 'success'; scope: ManagementScope; data: ManagementInventory }
  | { type: 'unavailable'; scope: ManagementScope; field: OptionalInventoryField }
  | { type: 'error'; scope: ManagementScope; error: unknown };

export const EMPTY_MANAGEMENT_INVENTORY: ManagementInventoryState = {
  scope: null, status: 'idle', data: null, error: '',
};

function accessRefused(error: unknown): error is HttpError {
  return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

/** An access refusal must clear retained inventory even when another read failed first. */
function joinInventoryReads<First, Second>(
  reads: readonly [Promise<First>, Promise<Second>],
  signal: AbortSignal,
): Promise<[First, Second]> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void Promise.allSettled(reads).then(([first, second]) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) {
        stop();
        return;
      }
      const refusal = [first, second].find((result) => result.status === 'rejected' && accessRefused(result.reason));
      if (refusal?.status === 'rejected') reject(refusal.reason);
      else if (first.status === 'rejected') reject(first.reason);
      else if (second.status === 'rejected') reject(second.reason);
      else resolve([first.value, second.value]);
    });
  });
}

/** Keep Models mounted during refresh, but never across a page or principal change. */
export function managementInventoryReducer(
  state: ManagementInventoryState,
  event: InventoryEvent,
): ManagementInventoryState {
  if (event.type === 'start') {
    const active = event.scope.ready && event.scope.sessionKey !== '';
    return {
      scope: event.scope,
      status: active ? 'loading' : 'idle',
      data: active && event.scope.kind === 'models' && state.scope === event.scope ? state.data : null,
      error: '',
    };
  }
  if (state.scope !== event.scope) return state;
  if (event.type === 'unavailable') {
    if (state.data === null || state.data[event.field] === null) return state;
    return { ...state, data: { ...state.data, [event.field]: null } };
  }
  if (event.type === 'success') {
    return { scope: event.scope, status: 'success', data: event.data, error: '' };
  }
  return {
    ...state,
    status: 'error',
    data: accessRefused(event.error) ? null : state.data,
    error: event.error instanceof Error ? event.error.message : String(event.error),
  };
}

/** Load one complete inventory, overlapping independent Models reads, and only the reads `access` allows. */
export async function loadManagementInventory(
  kind: ManagementKind,
  userManagement: boolean,
  access: ManagementAccess,
  request: GatewayContext['request'],
  signal: AbortSignal,
  onUnavailable: (field: OptionalInventoryField) => void = () => undefined,
): Promise<ManagementInventory> {
  const unavailable = (field: OptionalInventoryField): null => {
    signal.throwIfAborted();
    // Redact retained details immediately, even if another read later fails.
    onUnavailable(field);
    return null;
  };
  const read = async (spec: client.RequestSpec): Promise<unknown> => {
    signal.throwIfAborted();
    const json = await request(spec, signal);
    signal.throwIfAborted();
    return json;
  };
  // The legacy shell must establish control access before it reads inventory.
  if (!userManagement) await read(client.statusRequest());

  const loadCatalogue = async () => {
    // User-management sessions read inventory from the control plane: `/v1`
    // accepts inference keys only.
    const json = await read(userManagement ? controlRequests.catalogueGroups() : client.listCompiledGroupsRequest());
    const customRoutes = client.parseCompiledCustomRoutes(json);
    return {
      groups: client.parseCompiledGroups(json),
      ...(customRoutes.length === 0 ? {} : { customRoutes }),
      modelGroupInventory: client.parseCompiledModelGroupInventory(json),
      deployments: client.parseCompiledDeployments(json),
    };
  };
  if (kind !== 'models') {
    const catalogue = await loadCatalogue();
    return {
      ...catalogue,
      keys: kind === 'providers' && access.credentials ? client.parseKeys(await read(client.listKeysRequest())) : [],
      vkeys: kind === 'vkeys' ? client.parseVirtualKeys(await read(client.listVirtualKeysRequest())) : [],
      capabilities: client.READ_ONLY_CAPABILITIES,
      addresses: null,
      customModels: null,
    };
  }

  // Details the reader may no longer read are redacted at once, before any read can fail.
  if (!access.credentials) unavailable('customModels');

  const loadControls = async () => {
    // The capability document gates editor reads; unsupported endpoints are
    // never probed. Catalogue readiness is independent of those capabilities.
    const capabilities = client.parseCompiledCapabilities(await read(client.compiledCapabilitiesRequest()));
    const loadAddresses = async () => {
      if (!capabilities.addresses) return { addresses: null };
      return { addresses: client.parseCompiledAddresses(await read(client.compiledAddressesRequest())) };
    };
    const loadCustomModels = async () => {
      // Declarations need credentials.read too, so a reader without it is not sent for them.
      if (!capabilities.customModels || !access.credentials) return unavailable('customModels');
      let declarations: unknown;
      try {
        declarations = await read(client.compiledCustomModelsRequest());
      } catch (error) {
        // Declarations include upstreams and credential names. A session
        // without credentials.read must not proceed to custom-model status.
        if (!(userManagement && error instanceof HttpError && error.status === 403)) throw error;
        return unavailable('customModels');
      }
      if (declarations === undefined) return null;
      const status = await read(userManagement ? controlRequests.catalogueCustomModels() : client.customModelStatusRequest());
      return client.parseCustomModels(declarations, status);
    };
    const [addresses, customModels] = await joinInventoryReads([loadAddresses(), loadCustomModels()], signal);
    return { capabilities, ...addresses, customModels };
  };
  const [catalogue, controls] = await joinInventoryReads([loadCatalogue(), loadControls()], signal);
  signal.throwIfAborted();
  return { ...catalogue, ...controls, keys: [], vkeys: [] };
}
