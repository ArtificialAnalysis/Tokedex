// Automation: the admin keys scripts use, and the organisation's policy as
// a file. A workspace owns its own admin keys, scoped to it alone, and the
// reveal says exactly what they reach. An admin key works while whoever holds
// its secret is active and still holds everything it can do, so it stops when
// they leave or can no longer do all of it, unless someone rotates it. The
// notice says so in words a solo owner reads too (no "role"). The organisation
// exports its whole policy as YAML, and a changed file is planned (every
// change by path, with the same review as a form) and applied only against
// the digest of that plan.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { controlRequests, parseKeyList, parseMintedKey, parsePermissionCatalog, type ExpiryChoice } from '../../../../src/user-management/shared.js';
import type { KeyView, MintedKeyView } from '../../../../src/user-management/shared-dto.js';
import {
  WORKSPACE_ADMIN_PRESETS,
  adminKeyScopeSentence,
  applyLabel,
  changeLines,
  parsePolicyPlan,
  planSummaryText,
  reviewSections,
  workspaceAdminKeyRequest,
  workspacesRequests,
  type PolicyPlanView,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field, Loading } from '../../common.js';
import { HttpError, useGateway } from '../../gateway.js';
import { DocumentationLink } from '../../documentation-link.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { CreateKeyDrawer, canCreateKey } from '../create-key-drawer.js';
import { DataTable, type Column } from '../data-table.js';
import { EmptyState } from '../empty-state.js';
import { ExpiryPicker } from '../expiry-picker.js';
import { useRequiredUserManagement } from '../features.js';
import { useFileDownload } from '../file-download.js';
import { KeyDetailDrawer } from '../key-detail.js';
import { KEY_COLUMNS } from '../key-list.js';
import { KeyStatusChip } from '../key-status-chip.js';
import { useQueryState } from '../page.js';
import { SecretRevealModal } from '../secret-reveal-modal.js';
import { useAction, useLoaded } from '../use-loaded.js';
import { displayName, type WorkspacesData } from './data.js';

const PRESET_WORDS: Readonly<Record<string, string>> = Object.fromEntries(WORKSPACE_ADMIN_PRESETS.map((preset) => [preset.id, preset.label]));

/** Admin keys: a workspace's own, or the organisation's (none of them a person's token). */
export function AdminKeys({ data, workspace }: { data: WorkspacesData; workspace: WorkspaceView | null }) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const spec = useMemo(() => workspacesRequests.keys({ type: 'management', status: 'active,disabled', limit: 200, ...(workspace === null ? {} : { workspaceId: workspace.id }) }), [workspace?.id]);
  const loaded = useLoaded(spec, parseKeyList);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<(MintedKeyView & { readonly token: string }) | null>(null);
  const [scope, setScope] = useState('');
  const rows = (loaded.value?.data ?? []).filter((key) => key.owner.kind !== 'personal' && (workspace === null ? key.owner.workspaceId === null : key.owner.workspaceId === workspace.id));
  const place = workspace === null ? null : displayName(workspace, data.flags);
  // An admin key is held by no one: its mint needs the grant over the place itself, never an own-token grant,
  // and for the organisation's, a preset the caller holds install-wide; a workspace's, one of its own presets the caller holds there.
  const catalog = useLoaded(controlRequests.permissions(), parsePermissionCatalog);
  const loadingTable = (loaded.value === null && loaded.error === '') || (catalog.value === null && catalog.error === '');
  const holdsPresetIn = (workspaceId: string) =>
    (catalog.value?.presets ?? []).some((preset) => WORKSPACE_ADMIN_PRESETS.some((own) => own.id === preset.id) && preset.permissions.every((permission) => um.allows(permission, { workspaceId })));
  const canCreate = workspace === null ? canCreateKey(um, 'management', false, catalog.value) : um.allows('management_keys.manage', { workspaceId: workspace.id }) && workspace.status === 'active' && holdsPresetIn(workspace.id);
  const columns: readonly Column<KeyView>[] = [
    KEY_COLUMNS.name,
    { id: 'status', header: 'Status', cell: (key) => <KeyStatusChip keyView={key} /> },
    { id: 'can', header: 'Can do', cell: (key) => PRESET_WORDS[key.preset ?? ''] ?? key.preset ?? `${key.grants?.length ?? 0} grants` },
    KEY_COLUMNS.expires,
    KEY_COLUMNS.used,
  ];
  const openId = query.get('type') === 'management' ? query.get('key') : '';
  return (
    <div className="stack">
      <div className="row"><h3 className="section-title">Admin keys{place === null ? '' : ` of ${place}`}</h3><DocumentationLink slug="api-keys" anchor="give-a-script-an-admin-key">Admin keys guide</DocumentationLink></div>
      <p className="notice">
        {place === null ? 'For scripts that manage this gateway. Each is shown once, when it is created.' : `Owned by ${place}: they reach ${place} only.`} An admin key works only while the person who holds its secret
        (whoever created or last rotated it) is active and still holds everything it can do: rotate it to keep it working when they leave or can no longer do all of it.
      </p>
      {scope && (
        <p className="um-banner" role="status">
          {scope}
        </p>
      )}
      <ErrorMessage error={loaded.error} retry={loaded.reload} />
      <ErrorMessage error={catalog.error} retry={catalog.reload} />
      {loadingTable ? <Loading /> : (
        <DataTable
          label={place === null ? 'Admin keys' : `Admin keys of ${place}`}
          rows={rows}
          columns={columns}
          rowKey={(key) => key.id}
          onRowClick={(key) => query.set({ key: key.id, type: 'management' })}
          toolbar={
            canCreate ? (
              <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
                Create admin key
              </button>
            ) : undefined
          }
          empty={<EmptyState title="No admin keys yet">{place === null ? 'Create one for a script or CI job.' : `Create one so a script can manage ${place}'s keys with curl.`}</EmptyState>}
        />
      )}
      {creating && workspace === null && (
        <CreateKeyDrawer
          type="management"
          personal={false}
          onClose={() => setCreating(false)}
          onCreated={(minted) => {
            setCreating(false);
            loaded.reload();
            if (minted.token !== null) setRevealed({ ...minted, token: minted.token });
          }}
        />
      )}
      {creating && workspace !== null && (
        <WorkspaceAdminKeyDrawer
          workspace={workspace}
          place={place ?? workspace.name}
          onClose={() => setCreating(false)}
          onCreated={(minted) => {
            setCreating(false);
            loaded.reload();
            setScope(adminKeyScopeSentence(place ?? workspace.name, minted.preset ?? '', minted.expiresAt));
            if (minted.token !== null) setRevealed({ ...minted, token: minted.token });
          }}
        />
      )}
      {revealed !== null && <SecretRevealModal minted={revealed} initialSnippet="curl" onDone={() => setRevealed(null)} />}
      {openId !== '' && <KeyDetailDrawer key={openId} type="management" keyId={openId} onClose={() => query.set({ key: '', type: '' })} onChanged={loaded.reload} />}
    </div>
  );
}

function WorkspaceAdminKeyDrawer({ workspace, place, onClose, onCreated }: { workspace: WorkspaceView; place: string; onClose: () => void; onCreated: (minted: MintedKeyView) => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [name, setName] = useState(`${workspace.slug}-automation`);
  const [preset, setPreset] = useState('workspace-key-manager');
  const [expiry, setExpiry] = useState<ExpiryChoice | null>(null);
  const action = useAction();
  const spec = workspaceAdminKeyRequest(workspace.id, { name, preset, expiry });
  return (
    <Drawer
      title={`Create an admin key for ${place}`}
      subtitle={`For a script or CI job that manages ${place}. It reaches nothing outside ${place}.`}
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={spec === null || action.pending} onClick={() => void action.run(async () => onCreated(parseMintedKey(await um.withStepUp(() => request(spec!)))))}>
            {action.pending ? 'Creating…' : 'Create key'}
          </button>
        </>
      }
    >
      <form className="drawer-form" onSubmit={(event) => event.preventDefault()}>
        <Field label="Name">
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <fieldset className="field">
          <legend className="field-label">What it can do in {place}</legend>
          {WORKSPACE_ADMIN_PRESETS.map((option) => (
            <label className="option-row" key={option.id}>
              <input type="radio" name={`${id}-preset`} checked={preset === option.id} onChange={() => setPreset(option.id)} />
              <span>
                {option.label}
                <span className="field-hint">{option.description.replace('here', `in ${place}`)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <ExpiryPicker onChange={setExpiry} initial="90d" maxLifetimeDays={365} allowNever={false} />
        <ErrorMessage error={action.error} />
      </form>
    </Drawer>
  );
}

/** Where All workspaces' Settings has the policy file, so a workspace's Settings links to it: `/settings/?ws=all#policy-file`. */
export const POLICY_FILE_ANCHOR = 'policy-file';

/**
 * The organisation's policy as a file: download it, change a copy, plan the
 * change and apply it. The plan lists every change by path and the same
 * review a form gets; applying needs its digest, so a file planned against
 * an organisation that has since changed is planned again.
 */
export function PolicyFile({ data }: { data: WorkspacesData }) {
  const um = useRequiredUserManagement();
  const section = useRef<HTMLElement>(null);
  // A workspace's Settings links here to change the organisation's limits for it; the jump waits for the page's own reads.
  useEffect(() => {
    if (window.location.hash === `#${POLICY_FILE_ANCHOR}`) section.current?.scrollIntoView({ block: 'start' });
  }, []);
  const { send, request } = useGateway();
  const download = useFileDownload();
  const [document, setDocument] = useState('');
  const [plan, setPlan] = useState<PolicyPlanView | null>(null);
  const [notice, setNotice] = useState('');
  const action = useAction();
  const canApply = um.can('policy.apply');
  async function load() {
    const response = await send(workspacesRequests.exportPolicy('yaml'));
    if (!response.ok) throw new Error(`The policy file could not be read (${response.status}).`);
    setDocument(await response.text());
    setPlan(null);
  }
  async function planIt() {
    setNotice('');
    setPlan(parsePolicyPlan(await request(workspacesRequests.planPolicy(document))));
  }
  async function apply(current: PolicyPlanView) {
    try {
      await um.withStepUp(() => request(workspacesRequests.applyPolicy(document, current.review.digest)));
      setNotice(`Applied: ${planSummaryText(current.summary).replace('Plan: ', '')}.`);
      setPlan(null);
    } catch (e) {
      if (e instanceof HttpError && e.code === 'review_stale') {
        await planIt();
        setNotice('Something changed since this plan. We planned it again — please check it.');
        return;
      }
      throw e;
    }
  }
  const sections = plan === null ? null : reviewSections(plan.review, data.words);
  return (
    <section ref={section} id={POLICY_FILE_ANCHOR} className="stack" aria-label="Policy file">
      <h3 className="section-title">Policy as a file</h3>
      <p className="notice">The whole organisation's policy in YAML: its layer and budgets, and every workspace's guardrail, rules, budgets and group bindings. Never a key, a secret or who holds which role.</p>
      <span className="row">
        <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={() => void action.run(() => download(workspacesRequests.exportPolicy('yaml'), 'policy.yaml'))}>
          Download policy.yaml
        </button>
        {canApply && (
          <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={() => void action.run(load)}>
            Edit a copy here
          </button>
        )}
      </span>
      {canApply && document !== '' && (
        <>
          <label className="field">
            <span className="field-label">Policy file</span>
            <textarea className="input mono" rows={18} spellCheck={false} value={document} onChange={(event) => { setDocument(event.target.value); setPlan(null); }} />
          </label>
          <span className="row">
            <button type="button" className="btn btn-primary" disabled={action.pending} onClick={() => void action.run(planIt)}>
              Plan
            </button>
          </span>
        </>
      )}
      <ErrorMessage error={action.error} />
      {notice && (
        <p className="um-banner" role="status" aria-live="polite">
          {notice}
        </p>
      )}
      {plan !== null && sections !== null && (
        <section className="card card-body stack" aria-label="Plan" aria-live="polite">
          <h4 className="section-title">{planSummaryText(plan.summary)}</h4>
          <pre className="snippet">{plan.changes.length === 0 ? 'No changes.' : plan.changes.flatMap((change) => changeLines(change, data.words)).join('\n')}</pre>
          {sections.providers.length > 0 && (
            <div className="stack-tight">
              <h4 className="section-title">Providers turned off ({sections.providers.length})</h4>
              <ul>{sections.providers.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
            </div>
          )}
          {sections.losing.length > 0 && (
            <div className="stack-tight">
              <h4 className="section-title">Keys that lose access ({sections.losing.length})</h4>
              <ul>{sections.losing.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
            </div>
          )}
          {sections.lowered.length > 0 && (
            <div className="stack-tight">
              <h4 className="section-title">Limits that go down ({sections.lowered.length})</h4>
              <ul>{sections.lowered.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
            </div>
          )}
          {sections.nonCompliant.length > 0 && (
            <div className="stack-tight">
              <h4 className="section-title">Keys that won't meet the new policy ({sections.nonCompliant.length})</h4>
              <ul>{sections.nonCompliant.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
            </div>
          )}
          {sections.warnings.length > 0 && (
            <div className="stack-tight">
              <h4 className="section-title">Warnings ({sections.warnings.length})</h4>
              <ul>{sections.warnings.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
            </div>
          )}
          <span className="row">
            <button type="button" className={sections.removesAccess ? 'btn btn-danger' : 'btn btn-primary'} disabled={action.pending || plan.changes.length === 0} onClick={() => void action.run(() => apply(plan))}>
              {applyLabel(plan.summary)}
            </button>
            <span className="subtle mono">Review {sections.shortDigest}</span>
          </span>
        </section>
      )}
    </section>
  );
}
