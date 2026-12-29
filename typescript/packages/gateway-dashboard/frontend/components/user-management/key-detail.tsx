// One key: what it is, its secrets and their last use, its budget (whoever
// writes it as the install also sets, changes, resets or removes the key's
// own) and its usage, and every lifecycle action (edit, rotate, disable,
// revoke, delete, pick up). The API keys page and the account's own keys open this; a reader
// who may not change the key (a workspace's viewer) reads it without them,
// and only the person who holds a personal key rotates it.

import { useEffect, useMemo, useState } from 'react';
import {
  controlRequests,
  formatLocal,
  formatUtc,
  keyDrawerActions,
  keySecretsSummary,
  parseKey,
  parseMintedKey,
  relativeTime,
} from '../../../src/user-management/shared.js';
import type { KeyType, KeyView, MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { keyWorkspaceId } from '../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field, Tabs } from '../common.js';
import { useGateway } from '../gateway.js';
import { KeyValues } from '../observability/parts.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { ConnectAgents } from './connect-agents.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { CopyButton } from './copy-button.js';
import { useRequiredUserManagement } from './features.js';
import { useWorkspacesData, workspaceNameOf } from './workspaces/data.js';
import { KeyBudgets } from './key-budgets.js';
import { KeyStatusChip } from './key-status-chip.js';
import { RotateDialog } from './rotate-dialog.js';
import { ProviderScopePicker } from './provider-scope-picker.js';
import { SecretRevealModal } from './secret-reveal-modal.js';
import { useDraft } from './use-draft.js';
import { UsagePanel } from './usage-panel.js';

type Confirm = 'revoke' | 'purge' | null;

function holderText(keyView: KeyView, selfId: string | null): string {
  if (keyView.owner.kind === 'personal') return keyView.owner.userId === selfId ? 'You' : keyView.owner.userId ?? 'A person';
  if (keyView.owner.kind === 'service') return keyView.owner.userId ?? 'A service';
  return 'Nobody: a service or script';
}

/** Give it the key's id as its `key`: another key in the same drawer is another form. */
export function KeyDetailDrawer({
  type,
  keyId,
  onClose,
  onChanged,
  initialTab = 'Overview',
}: {
  type: KeyType;
  keyId: string;
  onClose: () => void;
  onChanged: () => void;
  /** The tab it opens on: a link can open an API key straight on Connect. */
  initialTab?: string;
}) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [keyView, setKeyView] = useState<KeyView | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState(initialTab);
  const [revision, setRevision] = useState(0);
  const [rotating, setRotating] = useState(false);
  const [revealed, setRevealed] = useState<(MintedKeyView & { readonly token: string }) | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const draft = useDraft(useMemo(() => keyView && { name: keyView.name, description: keyView.description ?? '', allowedProviders: keyView.allowedProviders }, [keyView]));
  const [pending, setPending] = useState(false);
  const workspaces = useWorkspacesData();
  useEffect(() => {
    const abort = new AbortController();
    setError('');
    request(controlRequests.key(type, keyId), abort.signal).then(
      (json) => setKeyView(parseKey(json)),
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request, type, keyId, revision]);
  const reload = () => {
    setRevision((value) => value + 1);
    onChanged();
  };
  async function act(run: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await um.withStepUp(run);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  if (keyView === null || draft.value === null) {
    return (
      <Drawer title="Key" onClose={onClose}>
        {error ? <ErrorMessage error={error} /> : <p className="notice">Loading…</p>}
      </Drawer>
    );
  }
  const selfId = um.principal.kind === 'user' ? um.principal.id : null;
  const secrets = keySecretsSummary(keyView);
  const live = keyView.status !== 'revoked' && keyView.status !== 'expired';
  // Rotate, disable, revoke, delete, end of grace and edit, where the gateway
  // allows them on this key: a developer's own keys, not a viewer's.
  const { manage, rotate, pickup } = keyDrawerActions(um.me, keyView);
  const { name, description, allowedProviders } = draft.value;
  const edit = controlRequests.updateKey(type, keyView.id, { name: name.trim(), description: description.trim() || null, ...(type === 'inference' && JSON.stringify(allowedProviders) !== JSON.stringify(keyView.allowedProviders) ? { allowedProviders } : {}) });
  const tabs = type === 'inference' ? ['Overview', 'Connect', 'Budget', 'Usage'] : ['Overview'];
  return (
    <>
      <Drawer
        title={keyView.name}
        subtitle={type === 'inference' ? 'API key' : keyView.owner.kind === 'personal' ? 'Access token' : 'Admin key'}
        wide={tab === 'Usage'}
        onClose={onClose}
        footer={
          <>
            {pickup && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={pending}
                onClick={() =>
                  void act(async () => {
                    const minted = parseMintedKey(await request(controlRequests.pickupKey(keyView.id)));
                    if (minted.token !== null) setRevealed({ ...minted, token: minted.token });
                  })
                }
              >
                Pick up the key
              </button>
            )}
            {rotate && (
              <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => setRotating(true)}>
                Rotate
              </button>
            )}
            {manage && live && keyView.status !== 'awaiting_pickup' && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={pending}
                onClick={() => void act(() => request(keyView.status === 'disabled' ? controlRequests.enableKey(type, keyView.id) : controlRequests.disableKey(type, keyView.id)))}
              >
                {keyView.status === 'disabled' ? 'Enable' : 'Disable'}
              </button>
            )}
            {manage &&
              (keyView.status !== 'revoked' ? (
                <button type="button" className="btn btn-danger" disabled={pending} onClick={() => setConfirm('revoke')}>
                  Revoke
                </button>
              ) : (
                <button type="button" className="btn btn-danger" disabled={pending} onClick={() => setConfirm('purge')}>
                  Delete permanently
                </button>
              ))}
          </>
        }
      >
        <Tabs values={tabs} active={tab} onChange={setTab} />
        <ErrorMessage error={error} />
        {tab === 'Overview' && (
          <>
            <KeyValues
              values={[
                ['Status', <KeyStatusChip key="status" keyView={keyView} />],
                [
                  'Key',
                  <span key="preview" className="row">
                    <span className="mono">{keyView.preview}</span>
                    <CopyButton text={keyView.id} label="Copy id" className="btn btn-ghost" />
                  </span>,
                ],
                ['Held by', holderText(keyView, selfId)],
                // An API key always lives in a workspace; an admin key only when a workspace owns it.
                ...(type === 'inference' || keyView.owner.workspaceId !== null ? [['Workspace', workspaceNameOf(workspaces, keyWorkspaceId(keyView.owner))] as [string, string]] : []),
                type === 'inference'
                  ? ['Models', keyView.allowedModels === null ? 'All permitted models' : keyView.allowedModels.join(', ') || '—']
                  : ['Can do', keyView.preset ?? keyView.grants?.flatMap((grant) => grant.permissions).join(', ') ?? '—'],
                ['Expires', keyView.expiresAt === null ? 'Never' : `${formatUtc(keyView.expiresAt)} (${formatLocal(keyView.expiresAt)})`],
                ['Created', keyView.createdAt === null ? '—' : `${formatUtc(keyView.createdAt)}`],
                ['Last used', relativeTime(keyView.lastUsedAt, Date.now())],
                ['Requests a minute', keyView.rpm === null ? 'No limit' : String(keyView.rpm)],
                ['Note', keyView.description ?? '—'],
              ]}
            />
            {type === 'inference' && keyView.allowedModels === null && <p className="field-hint">Reviewed models within access limits, plus custom models included in an inherited model list.</p>}
            {type === 'inference' && <p>Providers: {keyView.allowedProviders === null ? 'All providers (within organization and workspace policy)' : keyView.allowedProviders.join(', ')}</p>}
            <div className="stack-tight">
              <h4 className="section-title">Secrets</h4>
              {keyView.secrets.filter((secret) => secret.state !== 'retired').length === 0 && <p className="notice">No live secret.</p>}
              {keyView.secrets
                .filter((secret) => secret.state !== 'retired')
                .map((secret) => (
                  <div className="row-between" key={secret.generation}>
                    <span>
                      Generation {secret.generation} · {secret.state === 'current' ? 'current' : `in grace until ${formatUtc(secret.notAfter)}`} · last used {relativeTime(secret.lastUsedAt, Date.now())}
                    </span>
                    {manage && secret.state === 'grace' && (
                      <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => void act(() => request(controlRequests.retireSecret(type, keyView.id, secret.generation)))}>
                        End grace now
                      </button>
                    )}
                  </div>
                ))}
              {manage && secrets.grace !== null && <p className="notice">After a rotation, the old secret works until its grace ends. End it once nothing uses it.</p>}
            </div>
            {manage && live && (
              <form
                className="drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(async () => {
                    await request(edit);
                    draft.saved({ name, description, allowedProviders });
                  });
                }}
              >
                <h4 className="section-title">Edit</h4>
                <Field label="Name">
                  <input className="input" value={name} onChange={(event) => draft.change({ name: event.target.value })} />
                </Field>
                <Field label="Note">
                  <input className="input" value={description} onChange={(event) => draft.change({ description: event.target.value })} />
                </Field>
                {type === 'inference' && <ProviderScopePicker value={allowedProviders} onChange={(chosen) => draft.change({ allowedProviders: chosen })} />}
                <span className="row">
                  <button type="submit" className="btn btn-secondary" disabled={pending || name.trim() === '' || (type === 'inference' && allowedProviders !== null && allowedProviders.length === 0)}>
                    Save
                  </button>
                  <CopyAsCurl spec={edit} />
                </span>
              </form>
            )}
          </>
        )}
        {tab === 'Connect' && type === 'inference' && <ConnectAgents keyView={keyView} />}
        {tab === 'Budget' && <KeyBudgets keyView={keyView} />}
        {tab === 'Usage' && <UsagePanel subject={{ keyId: keyView.id }} />}
      </Drawer>
      {rotating && (
        <RotateDialog
          keyView={keyView}
          onClose={() => setRotating(false)}
          onRotated={(minted) => {
            setRotating(false);
            setRevealed(minted);
            reload();
          }}
        />
      )}
      {revealed !== null && <SecretRevealModal minted={revealed} onDone={() => setRevealed(null)} />}
      {confirm !== null && (
        <ConfirmDialog
          title={confirm === 'revoke' ? `Revoke ${keyView.name}?` : `Delete ${keyView.name} permanently?`}
          body={
            confirm === 'revoke'
              ? `Every secret of this key stops working at once, everywhere it is stored${type === 'inference' ? ', and any budget set on this key alone ends with it' : ''}. Its name and history stay, so its usage still reads. This cannot be undone.`
              : 'The revoked key and its record are removed. Its past usage keeps its id. This cannot be undone.'
          }
          confirmLabel={confirm === 'revoke' ? 'Revoke key' : 'Delete key'}
          typeToConfirm={keyView.name}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            await um.withStepUp(() => request(confirm === 'revoke' ? controlRequests.revokeKey(type, keyView.id) : controlRequests.purgeKey(type, keyView.id)));
            if (confirm === 'purge') onClose();
            reload();
          }}
        />
      )}
    </>
  );
}
