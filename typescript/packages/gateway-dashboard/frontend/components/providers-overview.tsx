// The Providers page's workspace views. A reader of the selected workspace
// who may not read credentials sees which providers its keys can reach, and
// nothing of the credentials behind them; an administrator sees one table of
// the credential bindings, each with what its providers are in the selected
// workspace and which workspaces they are on in, and changes either.

import Link from 'next/link';
import { useMemo } from 'react';
import * as client from '../../src/client.js';
import { valueReadFor } from '../../src/user-management/shared.js';
import { ALL_WORKSPACES, CUSTOM_ENDPOINTS_PROVIDER, parseWorkspaceAvailability, workspacesRequests, type ProviderAvailabilityView } from '../../src/user-management/workspaces.js';
import { Empty, ErrorMessage, Loading, PageHead } from './common.js';
import { CredentialNotice } from './credential-notice.js';
import { notUsed, providerOverviewRow, providerOverviewRows, providerTableRows, type ProviderTableRow } from './provider-rows.js';
import { useUserManagement } from './user-management/features.js';
import { useProvidersAccess, type ProvidersAccess } from './user-management/model-access.js';
import { useLoaded } from './user-management/use-loaded.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';

/** The selected workspace's providers, read-only: connected, not configured or turned off there, and the models each serves there. */
export function ProvidersOverview() {
  const um = useUserManagement();
  const scope = useWorkspaceScope();
  const workspaceId = scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? null : scope.id;
  // No workspace is chosen for someone who reads none, however long the page waits.
  const readsNone = scope?.id === null && um?.me != null && !um.can('workspaces.read');
  const place = scope?.name ?? '';
  const spec = workspaceId === null ? null : workspacesRequests.availability(workspaceId);
  const availability = useLoaded(spec, parseWorkspaceAvailability);
  // Another workspace's reply stays until this one's lands; it is not shown as this one's.
  const read = valueReadFor(spec, availability);
  const rows = useMemo(() => (read === null || workspaceId === null ? null : providerOverviewRows(read.providers, place, workspaceId)), [read, place, workspaceId]);
  return (
    <div className="page" id="page-providers">
      <PageHead
        title="Providers"
        actions={
          <button className="btn btn-secondary" onClick={availability.reload} disabled={workspaceId === null || availability.loading}>
            Refresh
          </button>
        }
      >
        {workspaceId === null ? 'The providers a workspace’s keys can use.' : `The providers ${place}’s keys can use. An administrator connects them and chooses the workspaces each is on in.`}
      </PageHead>
      <ErrorMessage error={availability.error} retry={availability.reload} />
      {workspaceId === null ? (
        readsNone ? (
          <Empty title="No workspace to show">Ask an administrator for a role in a workspace to see the providers its keys can use.</Empty>
        ) : scope?.id == null ? (
          <Loading />
        ) : (
          <Empty title="Choose a workspace">Choose a workspace at the top of the sidebar to see the providers its keys can use.</Empty>
        )
      ) : rows === null ? (
        availability.error === '' && <Loading />
      ) : (
        <div className="card tbl-scroll">
          <table className="tbl" aria-label={`Providers in ${place}`}>
            <thead>
              <tr>
                <th>Provider</th>
                <th>In {place}</th>
                <th>Models</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={3}>
                    <Empty title="No providers yet">An administrator connects the providers the gateway calls.</Empty>
                  </td>
                </tr>
              )}
              {rows.map((row) => (
                <tr key={row.id} className={row.status.tone === 'muted' ? 'provider-row-unset' : undefined}>
                  <td className="row-strong">{row.name}</td>
                  <td data-label={`In ${place}`}>
                    <span className={`avail avail-${row.status.tone}`}>
                      <span className="adot" aria-hidden="true" />
                      {row.status.text}
                    </span>
                  </td>
                  <td data-label="Models">
                    {row.modelsHref === null ? (
                      <span className="muted">None</span>
                    ) : (
                      <Link href={row.modelsHref} aria-label={`${modelsText(row.models)} served by ${row.name}, ${row.callable} callable in ${place}`}>
                        {modelsText(row.models)} · {row.callable} callable
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const modelsText = (count: number): string => `${count} ${count === 1 ? 'model' : 'models'}`;

const NONE: readonly string[] = [];
const NO_AVAILABLE_PROVIDERS: readonly ProviderAvailabilityView[] = [];
const NO_PROVIDERS: ReadonlyMap<string, ProviderAvailabilityView> = new Map();

/**
 * The administrator's Providers table: every credential binding, with its
 * secret's source and, on a gateway with user management, what its providers
 * are in the selected workspace and which workspaces they are on in, for
 * whoever may read that, with Manage access for whoever manages workspaces.
 */
export function ProvidersTable({ keys, aliases, busy, canAdd, onAdd, onRemove }: {
  /** The bindings. The page shows Loading while it reads them again, so each read mounts this table, and its own reads, afresh. */
  keys: readonly client.KeyView[];
  /** This browser's display labels, by binding name. */
  aliases: Readonly<Record<string, string>>;
  /** A change is under way: Remove waits for it. */
  busy: boolean;
  /** Whether the Add key drawer can open: the bindings are read. */
  canAdd: boolean;
  onAdd: (binding: string) => void;
  onRemove: (binding: string) => void;
}) {
  const um = useUserManagement();
  const scope = useWorkspaceScope();
  const workspaceId = um === null || scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? null : scope.id;
  const place = scope?.name ?? '';
  const spec = workspaceId === null ? null : workspacesRequests.availability(workspaceId);
  const availability = useLoaded(spec, parseWorkspaceAvailability);
  // Another workspace's reply stays until this one's lands; it is not shown as this one's.
  const read = valueReadFor(spec, availability);
  const reloadAvailability = availability.reload;
  // Turning a provider off or on changes what it is in the selected workspace.
  const { access, drawer } = useProvidersAccess(reloadAvailability);
  const places = useMemo(() => (read === null ? NO_PROVIDERS : new Map(read.providers.map((provider) => [provider.id, provider]))), [read]);
  const restricted = access?.restricted ?? NONE;
  const rows = useMemo(() => providerTableRows(keys, restricted, (id) => places.get(id)?.displayName, read?.providers ?? NO_AVAILABLE_PROVIDERS), [keys, restricted, places, read]);
  const inPlace = workspaceId === null ? null : { id: workspaceId, name: place, providers: places };
  const valueHeader = keys.some((key) => key.setting !== undefined) ? 'Value and source' : 'Secret';
  const headers = ['Provider', 'Env-var name', valueHeader, ...(inPlace === null ? [] : [`In ${place}`]), ...(access === null ? [] : ['Workspace access']), 'Actions'];
  const choosingWorkspace = scope !== null && !scope.settled && um?.loadError === '';
  // Both reads can change the height and order of the rows. Wait for the first
  // answers before showing the table, then keep it visible during refreshes.
  if (choosingWorkspace || (spec !== null && read === null && availability.error === '') || access?.pending) return <Loading />;
  return (
    <>
      {rows.length > 0 && (
        <p className="notice provider-notice">
          {um === null
            ? 'Connected providers are listed first. Not configured means no key yet.'
            : 'Connected providers are listed first. Not configured means no key yet; Turned off means a workspace has turned it off.'}
        </p>
      )}
      <ErrorMessage error={availability.error} retry={availability.reload} />
      {access !== null && <ErrorMessage error={access.error} retry={access.reload} />}
      <div className="card tbl-scroll">
        <table className="tbl" aria-label="Providers">
          <thead>
            <tr>
              {headers.map((header) => (
                <th key={header} className={header === 'Actions' ? 'actions' : undefined}>{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={headers.length}>
                  <Empty title="No keys yet">Click “Add key” to get started.</Empty>
                </td>
              </tr>
            )}
            {rows.map((row) => {
              const notice = row.binding === null ? null : client.credentialNotice(row.binding);
              // A credential the gateway cannot use reads as an error, in the chip's own words.
              const status = row.binding === null ? null : notice?.tone === 'err' ? { configured: true, label: 'Cannot be used', tone: 'err' as const } : client.credentialStatus(row.binding);
              const alias = row.binding === null ? '' : aliases[row.binding.name] ?? '';
              const setting = row.binding?.setting;
              const canEdit = row.binding?.configuration?.some(({ fields }) => fields.some((field) => field.configured)) === true;
              return (
                <tr key={row.key} className={row.configured ? undefined : 'provider-row-unset'}>
                  <td className="row-strong" data-label="Provider">
                    {row.name}
                    {alias !== '' && <span className="muted provider-alias">{alias}</span>}
                  </td>
                  {row.binding === null ? (
                    <td className="muted" data-label="Env-var name">—</td>
                  ) : (
                    <td className="mono row-strong" data-label="Env-var name">{row.binding.name}</td>
                  )}
                  <td data-label={valueHeader}>
                    {setting && <div className="mono wrap-anywhere">{setting.value ?? 'Invalid value'}</div>}
                    <span className="provider-status">
                      {status === null ? (
                        <span className="chip chip-err">
                          <span className="status-dot err" aria-hidden="true" />
                          No key
                        </span>
                      ) : (
                        <span className={`chip chip-${status.tone}`}>
                          <span className={`status-dot ${status.tone}`} aria-hidden="true" />
                          {status.label}
                        </span>
                      )}
                      {row.binding !== null && <CredentialNotice binding={row.binding} />}
                    </span>
                  </td>
                  {inPlace !== null && (
                    <td data-label={`In ${inPlace.name}`}>
                      <PlaceCell row={row} place={inPlace} />
                    </td>
                  )}
                  {access !== null && (
                    <td data-label="Workspace access">
                      <AccessCell row={row} access={access} />
                    </td>
                  )}
                  <td className="actions" data-label="Actions">
                    <span className="provider-actions">
                      {row.binding !== null && row.binding.fieldOnly !== true && (row.binding.source === 'unset' || canEdit) && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          aria-label={`${canEdit ? 'Edit' : 'Add'} key for ${row.providers.length === 0 ? row.binding.name : row.name}`}
                          disabled={!canAdd}
                          onClick={() => row.binding !== null && onAdd(row.binding.name)}
                        >
                          {canEdit ? 'Edit key' : 'Add key'}
                        </button>
                      )}
                      {row.binding?.source === 'store' && (
                        <button type="button" className="remove-btn" disabled={busy} onClick={() => row.binding !== null && onRemove(row.binding.name)}>
                          Remove
                        </button>
                      )}
                      {access?.manage !== undefined && row.providers.filter((provider) => provider.access).map((provider) => (
                        // Not before its access is read: the drawer would open at All workspaces and saving it would turn the provider back on.
                        <button
                          key={provider.id}
                          type="button"
                          className="btn btn-ghost"
                          aria-label={`Manage access for ${provider.name}`}
                          disabled={access.accessOf(provider.id) === undefined}
                          onClick={() => access.manage?.({ id: provider.id, label: provider.name })}
                        >
                          Manage access
                        </button>
                      ))}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {drawer}
    </>
  );
}

/** What each provider a row feeds is in the selected workspace, with how many of its models the workspace's keys can call through it. */
function PlaceCell({ row, place }: { row: ProviderTableRow; place: { readonly id: string; readonly name: string; readonly providers: ReadonlyMap<string, ProviderAvailabilityView> } }) {
  if (row.providers.length === 0) return <span className="muted">—</span>;
  const several = row.providers.length > 1;
  return (
    <span className="stack-tight">
      {row.providers.map((provider) => {
        const view = place.providers.get(provider.id);
        const shown = view === undefined ? null : providerOverviewRow(view, place.name, place.id);
        // The tip beside the credential says what to do about a provider that is not ready: adding a key is not it.
        const blocked = notUsed(shown?.status, row.binding);
        return (
          <span key={provider.id} className="provider-place" data-provider={provider.id}>
            {several && <span className="provider-place-name">{provider.name}</span>}
            {shown === null ? (
              <span className="muted">—</span>
            ) : (
              <>
                <span className={`avail avail-${shown.status.tone}`}>
                  <span className="adot" aria-hidden="true" />
                  {blocked ? 'Not used' : shown.status.text}
                </span>
                {shown.status.tone === 'muted' ? (
                  // A row with no binding has no key to add: it is kept only so the provider can be turned back on.
                  // A credential that cannot be used says why in its own tip.
                  !blocked && <span className="muted models-row-note">{row.binding !== null ? 'Add a key to use it in any workspace' : provider.id === CUSTOM_ENDPOINTS_PROVIDER ? 'No custom model is serving' : 'No credential names it any more'}</span>
                ) : (
                  shown.modelsHref !== null && (
                    <Link
                      className="models-row-note"
                      href={shown.modelsHref}
                      aria-label={`${shown.callable} of ${modelsText(shown.models)} served by ${provider.name} callable in ${place.name}`}
                    >
                      {shown.callable} of {modelsText(shown.models)}
                    </Link>
                  )
                )}
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}

/** Which workspaces each provider a row feeds is on in, on the one row that offers its access; a dash on the rows that leave it to another. */
function AccessCell({ row, access }: { row: ProviderTableRow; access: ProvidersAccess }) {
  const shown = row.providers.filter((provider) => provider.access);
  if (shown.length === 0) return <span className="muted">—</span>;
  const several = row.providers.length > 1;
  return (
    <span className="stack-tight">
      {shown.map((provider) => {
        const words = access.accessOf(provider.id);
        return (
          <span key={provider.id} className="provider-place" data-provider={provider.id}>
            {several && <span className="provider-place-name">{provider.name}</span>}
            {words === undefined ? (
              <span className="muted">—</span>
            ) : (
              <>
                <span>{words.text}</span>
                {words.detail !== null && <span className="muted models-row-note">{words.detail}</span>}
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}
