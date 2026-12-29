import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { controlRequests, fitPresets, parseKeyList, parsePermissionCatalog, relativeTime, formatUtc, type KeyListFilters } from '../../../src/user-management/shared.js';
import type { KeyType, KeyView, MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { keyWorkspaceId } from '../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../common.js';
import { CreateKeyDrawer, canCreateKey } from './create-key-drawer.js';
import { DataTable, type Column } from './data-table.js';
import { EmptyState } from './empty-state.js';
import { useRequiredUserManagement } from './features.js';
import { FirstKeyFlow } from './first-key.js';
import { KeyDetailDrawer } from './key-detail.js';
import { KeyStatusChip } from './key-status-chip.js';
import { useQueryState } from './page.js';
import { SecretRevealModal } from './secret-reveal-modal.js';
import { useLoaded } from './use-loaded.js';
import { useWorkspacesData, workspaceNameOf } from './workspaces/data.js';

/** The columns every key table shows alike; each table sets them among its own. */
export const KEY_COLUMNS: Readonly<Record<'name' | 'expires' | 'used', Column<KeyView>>> = {
  name: { id: 'name', header: 'Name', cell: (key) => <span className="row-strong">{key.name}</span>, sort: (key) => key.name.toLowerCase() },
  expires: { id: 'expires', header: 'Expires', cell: (key) => <span title={formatUtc(key.expiresAt)}>{key.expiresAt === null ? 'Never' : relativeTime(key.expiresAt, Date.now())}</span>, sort: (key) => key.expiresAt ?? '9' },
  used: { id: 'used', header: 'Last used', cell: (key) => relativeTime(key.lastUsedAt, Date.now()), sort: (key) => key.lastUsedAt ?? '' },
};

/**
 * A directory of keys over the gateway's cursor, with the key's own drawer
 * one click (or one pasted token) away. The API keys page lists every key it
 * may; the account lists the person's own.
 */
export function KeyList({
  type,
  filters,
  personal,
  filterControls,
  createLabel,
  emptyTitle,
}: {
  type: KeyType;
  filters: KeyListFilters;
  /** New keys are the caller's own (account), or anyone's (the admin view). */
  personal: boolean;
  /** The controls that set `filters`, beside the table's search. */
  filterControls?: ReactNode;
  createLabel: string;
  emptyTitle: string;
}) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [creating, setCreating] = useState(false);
  // Offered only to someone the gateway lets mint one: not an org viewer on the API keys page.
  const catalog = useLoaded(type === 'management' ? controlRequests.permissions() : null, parsePermissionCatalog);
  const creatable = canCreateKey(um, type, personal, catalog.value);
  // Why someone is offered no access token: nothing they hold fits one, or no role in the organisation lets them hold one at all.
  // Only once what they hold (`um.me`) is read, or it would say they hold nothing.
  const noToken = type === 'management' && personal && um.me !== null && catalog.value !== null && !creatable ? (fitPresets(um.me, catalog.value, true).length === 0 ? 'none-fits' : 'no-org-role') : null;
  const [revealed, setRevealed] = useState<(MintedKeyView & { readonly token: string }) | null>(null);
  // What of the last key's request was not applied, said beside the list.
  const [notice, setNotice] = useState('');
  const filterKey = JSON.stringify(filters);
  // Another filter is another list: its first page.
  useEffect(() => setCursors([undefined]), [filterKey]);
  const cursor = cursors.at(-1);
  const spec = useMemo(() => controlRequests.keys(type, { ...filters, limit: 50, ...(cursor === undefined ? {} : { cursor }) }), [type, filterKey, cursor]);
  const list = useLoaded(spec, parseKeyList);
  const openId = query.get('key');
  const openType = query.get('type') === 'management' ? 'management' : query.get('type') === 'inference' ? 'inference' : type;
  const workspaces = useWorkspacesData();
  // With one workspace every API key is in it; past that, each row says which.
  const manyWorkspaces = type === 'inference' && (workspaces.workspaces?.length ?? 0) > 1;
  const columns: readonly Column<KeyView>[] = [
    KEY_COLUMNS.name,
    ...(manyWorkspaces
      ? [{ id: 'workspace', header: 'Workspace', cell: (key: KeyView) => workspaceNameOf(workspaces, keyWorkspaceId(key.owner)), sort: (key: KeyView) => workspaceNameOf(workspaces, keyWorkspaceId(key.owner)).toLowerCase() }]
      : []),
    { id: 'status', header: 'Status', cell: (key) => <KeyStatusChip keyView={key} />, sort: (key) => key.status },
    type === 'inference'
      ? { id: 'models', header: 'Models', cell: (key) => (key.allowedModels === null ? 'All permitted models' : `${key.allowedModels.length} model${key.allowedModels.length === 1 ? '' : 's'}`) }
      : { id: 'can', header: 'Can do', cell: (key) => key.preset ?? `${key.grants?.length ?? 0} grant${key.grants?.length === 1 ? '' : 's'}` },
    KEY_COLUMNS.expires,
    KEY_COLUMNS.used,
    { id: 'preview', header: 'Key', cell: (key) => <span className="mono">{key.preview}</span> },
  ];
  return (
    <div className="stack">
      {notice && (
        <p className="um-banner warn" role="status">
          {notice}
        </p>
      )}
      <ErrorMessage error={list.error} retry={list.reload} />
      <ErrorMessage error={catalog.error} retry={catalog.reload} />
      <DataTable
        label={type === 'inference' ? 'API keys' : 'Admin keys'}
        rows={list.value?.data ?? []}
        columns={columns}
        rowKey={(key) => key.id}
        loading={list.loading && list.value === null}
        search={(key) => `${key.name} ${key.id} ${key.description ?? ''}`}
        onRowClick={(key) => query.set({ key: key.id, type: key.type })}
        filters={filterControls}
        toolbar={
          creatable ? (
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              {createLabel}
            </button>
          ) : undefined
        }
        server={{
          hasNext: list.value?.next != null,
          hasPrevious: cursors.length > 1,
          onNext: () => list.value?.next != null && setCursors([...cursors, list.value.next]),
          onPrevious: () => setCursors(cursors.slice(0, -1)),
        }}
        empty={
          <EmptyState title={emptyTitle} quickstart={type === 'inference'} action={type === 'inference' ? <FirstKeyFlow onMinted={list.reload} /> : undefined}>
            {type === 'inference'
              ? 'Keys let apps, scripts and coding tools call models through this gateway.'
              : noToken === 'none-fits'
                ? 'An access token acts with permissions you hold, and you hold none it can carry yet.'
                : noToken === 'no-org-role'
                  ? 'Access tokens come with a role in the organisation. Ask an admin for one.'
                  : 'Admin keys let scripts manage this gateway.'}
          </EmptyState>
        }
      />
      {creating && (
        <CreateKeyDrawer
          type={type}
          personal={personal}
          onClose={() => setCreating(false)}
          onCreated={(minted, note) => {
            setCreating(false);
            list.reload();
            setNotice(note ?? '');
            if (minted.token !== null) setRevealed({ ...minted, token: minted.token });
          }}
        />
      )}
      {revealed !== null && <SecretRevealModal minted={revealed} onDone={() => setRevealed(null)} />}
      {openId !== '' && <KeyDetailDrawer key={openId} type={openType} keyId={openId} initialTab={query.get('keyTab') === 'connect' ? 'Connect' : 'Overview'} onClose={() => query.set({ key: '', type: '', keyTab: '' })} onChanged={list.reload} />}
    </div>
  );
}
