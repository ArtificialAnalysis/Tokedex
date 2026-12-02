// The keys of a workspace (or of every workspace the reader sees): a table
// over the foundation's key list, each row stamped with the template and the
// role it was minted under, filtered as `/api-keys/` is (unused, expiring,
// whose) and, where the workspace limits how long a key lives, to the keys
// outside that, the filters kept in the address; the foundation's own key
// drawer for the lifecycle (rotate with grace, disable, revoke, budget,
// usage); a create drawer that previews how the workspace's rules will adjust
// a key before it is minted, which with every workspace listed asks which
// workspace first; "Why this key?", its provenance; and, in the
// Default workspace, the virtual keys of the gateway's configuration.

import Link from 'next/link';
import { BudgetAmountInput } from '../budget-field.js';
import { useEffect, useId, useMemo, useState } from 'react';
import { API_KEY_DEFAULT_EXPIRY, controlRequests, formatUsd, keyFilterParams, keyFiltersOf, keyFiltersSet, parseKeyList, parseMintedKey, parseSubjectLimits, parseUserList, setsKeyBudgets, type KeyFilters } from '../../../../src/user-management/shared.js';
import type { KeyView, MintedKeyView } from '../../../../src/user-management/shared-dto.js';
import {
  SEEDED_TEMPLATES,
  TEMPLATE_IDS,
  authorityText,
  keyBudgetAuditLinks,
  keyBudgetFollowUp,
  keyBudgetNote,
  keyBudgetWrite,
  keyPreviewBody,
  keyPreviewNotice,
  mintAdjustedNote,
  mintableWorkspaces,
  mintsKeysIn,
  parseKeyPreview,
  parseKeyStamps,
  parseProvenance,
  parseTemplates,
  parseWorkspace,
  provenanceLines,
  templateBudgetLine,
  templateBudgetText,
  advancedSummary,
  templateExpiry,
  templateUnavailable,
  workspaceKeyFilterOffers,
  workspaceKeyQuery,
  workspacesRequests,
  type KeyOwnerChoice,
  type KeyPreviewView,
  type ProvenanceView,
  type TemplateView,
  type WorkspaceKeyForm,
  type WorkspaceKeyStamp,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field } from '../../common.js';
import { useGateway } from '../../gateway.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { CreateAccountForm } from '../create-account.js';
import { DataTable, type Column } from '../data-table.js';
import { EmptyState } from '../empty-state.js';
import { ExpiryPicker } from '../expiry-picker.js';
import { useCatalogueModels, useRequiredUserManagement } from '../features.js';
import { FirstKeyFlow } from '../first-key.js';
import { needsAccountFirst } from '../invite.js';
import { KeyDetailDrawer } from '../key-detail.js';
import { KeyFilterControls } from '../key-filters.js';
import { KEY_COLUMNS } from '../key-list.js';
import { KeyStatusChip } from '../key-status-chip.js';
import { ProviderScopePicker } from '../provider-scope-picker.js';
import { Modal } from '../modal.js';
import { useQueryState } from '../page.js';
import { PasteToFind } from '../paste-to-find.js';
import { SecretRevealModal } from '../secret-reveal-modal.js';
import { useLoaded } from '../use-loaded.js';
import { displayName, workspaceNameOf, type WorkspacesData } from './data.js';

interface StampedKeys {
  readonly keys: readonly KeyView[];
  readonly stamps: ReadonlyMap<string, WorkspaceKeyStamp>;
  readonly next: string | null;
}

/** The query parameter that opens the create-key drawer on a template, by its slug. */
const CREATE_PARAM = 'create';

function parseStampedKeys(json: unknown): StampedKeys {
  const list = parseKeyList(json);
  return { keys: list.data, stamps: parseKeyStamps(json), next: list.next };
}

export function WorkspaceKeys({
  data,
  workspace,
  mine = false,
  firstKeyAbove = false,
  onKeysChanged,
}: {
  data: WorkspacesData;
  /** Null: every workspace the reader sees, with a column saying which. */
  workspace: WorkspaceView | null;
  /** Only the reader's own keys (a developer's view). */
  mine?: boolean;
  /**
   * The first-key hero is above, the way in to a first key: the table's own
   * Create key steps back to secondary, its empty state says only where keys
   * appear, and there is no key to find yet.
   */
  firstKeyAbove?: boolean;
  /** A key was created, changed or revoked here (the hero above counts keys). */
  onKeysChanged?: () => void;
}) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const filters = keyFiltersOf(query.get);
  const setFilters = (next: KeyFilters) => query.set(keyFilterParams(next));
  const offers = workspaceKeyFilterOffers({ workspace, mine, principal: um.principal.kind, disclosure: data.disclosure, installPeople: um.canInstallWide('users.read') });
  const people = useLoaded(offers.people ? controlRequests.users({ status: 'active', limit: 200 }) : null, parseUserList);
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [creating, setCreating] = useState(false);
  const [provenance, setProvenance] = useState<{ readonly key: KeyView; readonly workspaceId: string } | null>(null);
  const [revealed, setRevealed] = useState<(MintedKeyView & { readonly token: string }) | null>(null);
  const [notice, setNotice] = useState('');
  const [pasteMessage, setPasteMessage] = useState('');
  const cursor = cursors.at(-1);
  // Every filter is in the list's key: a cursor is the gateway's for one set of filters, and refused under another.
  const filterKey = JSON.stringify([filters, offers]);
  const spec = useMemo(
    () => workspacesRequests.keys(workspaceKeyQuery(filters, offers, { workspaceId: workspace?.id ?? null, mine, limit: 100, ...(cursor === undefined ? {} : { cursor }) })),
    [filterKey, workspace?.id, mine, cursor],
  );
  useEffect(() => setCursors([undefined]), [filterKey, workspace?.id, mine]);
  const loaded = useLoaded(spec, parseStampedKeys);
  const changed = () => {
    loaded.reload();
    onKeysChanged?.();
  };
  const selfId = um.principal.kind === 'user' ? um.principal.id : null;
  const soloWords = data.disclosure.soloWords;
  const paused = workspace !== null && workspace.status !== 'active';
  const pausedIds = new Set((data.workspaces ?? []).filter((entry) => entry.status !== 'active').map((entry) => entry.id));
  // Workspace keys are its admins'; a developer mints their own while the workspace lets them, as the workspace itself says.
  // With every workspace listed, Create key asks which first, among those the reader mints in.
  const mintable = useMemo(() => (workspace === null ? mintableWorkspaces(data.workspaces ?? [], um.me) : []), [workspace, data.workspaces, um.me]);
  const canCreate = workspace === null ? mintable.length > 0 : mintsKeysIn(workspace, um.principal.kind);
  // `create=<template>` holds the drawer open on that template until it closes: how it comes back after the master key
  // makes its own account in it, since the new session reloads this page, more than once, under it.
  const createParam = query.get(CREATE_PARAM);
  const startFrom = createParam === '' ? null : (SEEDED_TEMPLATES.find((entry) => entry.slug === createParam)?.id ?? null);
  const drawerOpen = creating || (createParam !== '' && canCreate);
  const closeDrawer = () => {
    setCreating(false);
    if (createParam !== '') query.set({ [CREATE_PARAM]: '' });
  };
  const ownerText = (key: KeyView): string => {
    const stamp = loaded.value?.stamps.get(key.id);
    // Named where the reader reads people; never "Personal", which read as a workspace's old name.
    if (key.owner.kind === 'personal') return key.owner.userId === selfId ? 'You' : (people.value?.data.find((person) => person.id === key.owner.userId)?.displayName ?? "A person's own key");
    // "Workspace key": it outlives whoever created it.
    return stamp?.heldByLabel ? `Workspace key · held by ${stamp.heldByLabel}` : 'Workspace key';
  };
  const modelsText = (key: KeyView): string => {
    if (key.allowedModels !== null) return `${key.allowedModels.length} model${key.allowedModels.length === 1 ? '' : 's'}`;
    const ceiling = workspace?.detail?.effective.models.value;
    if (ceiling === undefined || ceiling === 'all') return 'All permitted models';
    return `All allowed in ${workspace === null ? 'it' : displayName(workspace, data.flags)} (${ceiling.length})`;
  };
  const columns: readonly Column<KeyView>[] = [
    KEY_COLUMNS.name,
    {
      id: 'status',
      header: 'Status',
      // A paused workspace stops its keys without writing them: the chip says so.
      cell: (key) => <KeyStatusChip keyView={key} suspended={paused || pausedIds.has(loaded.value?.stamps.get(key.id)?.workspaceId ?? '')} />,
      sort: (key) => key.status,
    },
    { id: 'owner', header: 'Held by', cell: ownerText, sort: ownerText },
    ...(workspace === null && data.disclosure.switcher
      ? [{ id: 'workspace', header: 'Workspace', cell: (key: KeyView) => data.names.get(loaded.value?.stamps.get(key.id)?.workspaceId ?? '') ?? '—', sort: (key: KeyView) => data.names.get(loaded.value?.stamps.get(key.id)?.workspaceId ?? '') ?? '' }]
      : []),
    { id: 'models', header: 'Models', cell: modelsText },
    KEY_COLUMNS.expires,
    KEY_COLUMNS.used,
    {
      id: 'why',
      header: 'Minted from',
      cell: (key) => {
        const stamp = loaded.value?.stamps.get(key.id);
        return (
          <button
            type="button"
            className="link-button"
            onClick={(event) => {
              event.stopPropagation();
              setProvenance({ key, workspaceId: stamp?.workspaceId ?? workspace?.id ?? 'ws_default' });
            }}
            aria-label={`Why ${key.name} exists`}
          >
            {stamp === undefined ? 'Why?' : authorityText(stamp, soloWords)}
          </button>
        );
      },
    },
  ];
  const openId = query.get('key');
  const where = workspace === null ? 'here' : `in ${displayName(workspace, data.flags)}`;
  return (
    <div className="stack">
      {notice && (
        <p className="um-banner" role="status">
          {notice}
        </p>
      )}
      <p className={pasteMessage ? 'um-banner warn' : 'sr-only'} role="status" aria-live="polite">
        {pasteMessage}
      </p>
      <ErrorMessage error={loaded.error} retry={loaded.reload} />
      <DataTable
        label={workspace === null ? 'Keys' : `Keys in ${displayName(workspace, data.flags)}`}
        rows={loaded.value?.keys ?? []}
        columns={columns}
        rowKey={(key) => key.id}
        loading={loaded.loading && loaded.value === null}
        search={(key) => `${key.name} ${key.id} ${key.description ?? ''}`}
        onRowClick={(key) => query.set({ key: key.id, type: 'inference' })}
        filters={<KeyFilterControls filters={filters} offers={offers} people={people.value?.data ?? null} limits={data.words.limits} lifetimeDays={workspace?.detail?.effective.maxKeyLifetimeDays.value ?? null} onChange={setFilters} />}
        toolbar={
          <>
            {/* A leaked key found in a log opens here, an admin key on the Admin keys tab: only its public id survives the paste. */}
            {!firstKeyAbove && <PasteToFind onFound={(type, keyId) => query.set({ key: keyId, type, ...(type === 'management' ? { tab: 'admin' } : {}) })} onMessage={setPasteMessage} />}
            {canCreate && (
              <button type="button" className={`btn ${firstKeyAbove ? 'btn-secondary' : 'btn-primary'}`} onClick={() => setCreating(true)}>
                Create key
              </button>
            )}
          </>
        }
        server={{
          hasNext: loaded.value?.next != null,
          hasPrevious: cursors.length > 1,
          onNext: () => loaded.value?.next != null && setCursors([...cursors, loaded.value.next]),
          onPrevious: () => setCursors(cursors.slice(0, -1)),
        }}
        empty={
          // The bar's Create key is the one way in; the empty state points at it rather than repeating it.
          keyFiltersSet(filters, offers) ? (
            <EmptyState title="No keys match these filters." />
          ) : (
            <EmptyState title={workspace === null ? 'No keys yet' : `No keys ${where} yet`}>
              {workspace === null || firstKeyAbove || !canCreate ? 'Keys appear here once one is created.' : 'Create one from a template — 20 seconds.'}
            </EmptyState>
          )
        }
      />
      {paused && <p className="notice">Paused: its keys are refused until it is resumed. Nothing about them changed: they can still be read and revoked, and their spend still shows.</p>}
      {drawerOpen && (
        <KeyWorkspaceDrawer
          data={data}
          workspace={workspace}
          choices={mintable}
          startFrom={startFrom}
          onClose={closeDrawer}
          onCreated={(minted, note) => {
            closeDrawer();
            changed();
            setNotice(note);
            if (minted.token !== null) setRevealed({ ...minted, token: minted.token });
          }}
        />
      )}
      {revealed !== null && <SecretRevealModal minted={revealed} onDone={() => setRevealed(null)} />}
      {provenance !== null && <ProvenanceDialog data={data} keyView={provenance.key} workspaceId={provenance.workspaceId} onClose={() => setProvenance(null)} />}
      {/* The quick start links a key's Connect tab (`keyTab=connect`). */}
      {openId !== '' && query.get('type') !== 'management' && <KeyDetailDrawer type="inference" keyId={openId} initialTab={query.get('keyTab') === 'connect' ? 'Connect' : 'Overview'} onClose={() => query.set({ key: '', type: '', keyTab: '' })} onChanged={changed} />}
    </div>
  );
}

/** The first-key hero of a workspace with no keys yet: the first-key flow, minting there, with this page's words around it. */
export function FirstKeyHero({ workspaceId, onMinted }: { workspaceId: string; onMinted: () => void }) {
  return (
    <section className="um-card" aria-labelledby="ws-first-key">
      <h3 id="ws-first-key">Create your first API key</h3>
      <p>Works with Claude Code, Cursor and any OpenAI or Anthropic SDK. You can add workspaces and teammates later.</p>
      <FirstKeyFlow workspaceId={workspaceId} onMinted={onMinted} />
    </section>
  );
}

// ── Create a key ─────────────────────────────────────────────────────────────

/**
 * The create-key drawer of the workspace on screen or, with every workspace
 * listed, of the one the reader chooses first, among `choices` (those they
 * mint in), once its own read says what they may do there.
 */
function KeyWorkspaceDrawer({ data, workspace, choices, startFrom, onClose, onCreated }: { data: WorkspacesData; workspace: WorkspaceView | null; choices: readonly string[]; startFrom: string | null; onClose: () => void; onCreated: (minted: MintedKeyView, note: string) => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const [picked, setPicked] = useState(choices[0] ?? '');
  const [chosen, setChosen] = useState<string | null>(null);
  const read = useLoaded(workspace === null && chosen !== null ? workspacesRequests.get(chosen) : null, parseWorkspace);
  if (workspace !== null) return <WorkspaceKeyDrawer data={data} workspace={workspace} startFrom={startFrom} onClose={onClose} onCreated={onCreated} />;
  if (chosen === null) {
    return (
      <Modal
        title="Create a key in which workspace?"
        subtitle="The key calls the models that workspace allows, and its spend counts there."
        onClose={onClose}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" disabled={picked === ''} onClick={() => setChosen(picked)}>
              Continue
            </button>
          </>
        }
      >
        <div className="field">
          <label className="field-label" htmlFor={`${id}-workspace`}>
            Workspace
          </label>
          <select id={`${id}-workspace`} className="input input-narrow" value={picked} onChange={(event) => setPicked(event.target.value)}>
            {choices.map((choice) => (
              <option key={choice} value={choice}>
                {workspaceNameOf(data, choice)}
              </option>
            ))}
          </select>
        </div>
      </Modal>
    );
  }
  const place = workspaceNameOf(data, chosen);
  const value = read.value !== null && read.value.id === chosen ? read.value : null;
  if (value !== null && mintsKeysIn(value, um.principal.kind)) return <WorkspaceKeyDrawer data={data} workspace={value} startFrom={startFrom} onClose={onClose} onCreated={onCreated} />;
  return (
    <Drawer title={`Create a key in ${place}`} onClose={onClose}>
      {read.error ? <ErrorMessage error={read.error} retry={read.reload} /> : value === null ? <p className="notice">Loading…</p> : <p className="notice">You can&apos;t create a key in {place}: it is paused, or no longer lets you make keys there.</p>}
    </Drawer>
  );
}

function templateChoices(loaded: readonly TemplateView[] | null): readonly TemplateView[] {
  return loaded !== null && loaded.length > 0 ? loaded : SEEDED_TEMPLATES;
}

/**
 * Create a key in one workspace from a template. Every change of the form is
 * previewed against the workspace's rules, and the clamps it would make are
 * shown before anything is minted: "Adjusted to fit Acme: expiry 1 year →
 * 90 days". The mint itself is the foundation's.
 */
export function WorkspaceKeyDrawer({ data, workspace, startFrom = null, onClose, onCreated }: { data: WorkspacesData; workspace: WorkspaceView; startFrom?: string | null; onClose: () => void; onCreated: (minted: MintedKeyView, note: string) => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const models = useCatalogueModels();
  const templates = useLoaded(workspacesRequests.templates(), parseTemplates);
  const person = um.principal.kind === 'user' ? um.principal.id : null;
  // Whether the reader mints the workspace's own keys, or only keys of their own there.
  const shared = workspace.detail?.access.mintKeys === true;
  const choices = templateChoices(templates.value);
  const place = displayName(workspace, data.flags);
  const reader = { principal: um.session.principal.kind, breakGlass: um.session.principal.breakGlass, mintsWorkspaceKeys: shared, place };
  const asked = startFrom === null ? undefined : SEEDED_TEMPLATES.find((entry) => entry.id === startFrom);
  const [templateId, setTemplateId] = useState<string | null>(asked !== undefined && templateUnavailable(asked, reader) === null ? asked.id : person === null ? TEMPLATE_IDS.productionService : TEMPLATE_IDS.codingAgent);
  const template = choices.find((entry) => entry.id === templateId) ?? null;
  const [owner, setOwner] = useState<KeyOwnerChoice>(person === null ? 'workspace' : 'personal');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const ceiling = workspace.detail?.effective.models.value ?? 'all';
  const [allowed, setAllowed] = useState<readonly string[] | null>(null);
  const [allowedProviders, setAllowedProviders] = useState<readonly string[] | null>(null);
  const providerCeiling = workspace.detail?.effective.providers.value ?? 'all';
  const [expiry, setExpiry] = useState<WorkspaceKeyForm['expiry'] | null>(null);
  const [rpm, setRpm] = useState('');
  const [heldBy, setHeldBy] = useState('');
  const [budget, setBudget] = useState('');
  const [preview, setPreview] = useState<KeyPreviewView | null>(null);
  const [previewFailure, setPreviewFailure] = useState<string | null>(null);
  // Asks the preview again after one that could not be read, without an edit.
  const [recheck, setRecheck] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  // The master key's own account, made here so a Coding agent key has someone to belong to.
  const [creatingAccount, setCreatingAccount] = useState(false);
  const query = useQueryState();
  const maxDays = workspace.detail?.effective.maxKeyLifetimeDays.value ?? null;

  // A template fills the form. Everything stays editable but its budget,
  // which the mint gives the key and only someone who sets budgets changes.
  useEffect(() => {
    if (template === null) return;
    setOwner(template.kind === 'personal' && person !== null ? 'personal' : shared ? 'workspace' : 'personal');
    setRpm(template.rpm === null ? '' : String(template.rpm));
    setBudget(template.budget === null ? '' : template.budget.limit);
    if (name === '' || SEEDED_TEMPLATES.some((entry) => name === `${place} ${entry.name.toLowerCase()}`)) setName(`${place} ${template.name.toLowerCase()}`);
  }, [templateId]);
  const form: WorkspaceKeyForm | null =
    expiry === null || name.trim() === ''
      ? null
      : {
          name,
          description,
          workspaceId: workspace.id,
          owner,
          userId: person,
          templateId,
          allowedModels: allowed,
          allowedProviders,
          expiry,
          rpm: rpm.trim() === '' ? null : Number(rpm),
          heldBy,
        };
  const previewKey = form === null ? '' : JSON.stringify(keyPreviewBody(form));
  useEffect(() => {
    if (form === null) return;
    const body = keyPreviewBody(form);
    if (body === null) {
      setPreview(null);
      setPreviewFailure(null);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      // A reply that cannot be read is a failure too, not a key that fits.
      request(workspacesRequests.keyPreview(workspace.id, body), abort.signal)
        .then(parseKeyPreview)
        .then(
          (next) => {
            if (abort.signal.aborted) return;
            setPreview(next);
            setPreviewFailure(null);
          },
          (e: unknown) => {
            if (abort.signal.aborted) return;
            setPreview(null);
            setPreviewFailure(e instanceof Error ? e.message : String(e));
          },
        );
    }, 250);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [previewKey, recheck]);

  const spec = form === null || (allowed !== null && allowed.length === 0) || (allowedProviders !== null && allowedProviders.length === 0) ? null : workspacesRequests.mintKey(form);
  const setsBudgets = setsKeyBudgets(um.me);
  // Null: what was typed in the budget box is not an amount.
  const followUp = setsBudgets ? keyBudgetFollowUp(template, budget) : ({ kind: 'none' } as const);
  const budgetWindow = template?.budget?.window ?? 'month';
  async function create() {
    if (spec === null || followUp === null || pending) return;
    setPending(true);
    setError('');
    try {
      const minted = parseMintedKey(await um.withStepUp(() => request(spec)));
      let note = mintAdjustedNote(minted.name, minted.adjustments);
      if (followUp.kind !== 'none') {
        try {
          const budgets = followUp.kind === 'change' ? await request(controlRequests.budgets({ kind: 'key', id: minted.id })) : null;
          await request(keyBudgetWrite(followUp, minted.id, budgets));
        } catch (e) {
          // The key exists with what its template gave it; only the budget asked for was not applied. Say so beside it.
          note = `${note ? `${note}. ` : ''}${keyBudgetNote(minted.name, template, followUp, e instanceof Error ? e.message : String(e))}`;
        }
      }
      onCreated(minted, note);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  const notice = keyPreviewNotice(preview, previewFailure, place, data.words.limits);
  const budgetLine = setsBudgets ? null : templateBudgetLine(template);
  if (creatingAccount && needsAccountFirst(um.session.principal)) {
    return (
      <Drawer
        title={`Create a key in ${place}`}
        subtitle="Step 1 of 2: Create your own account."
        onClose={onClose}
        footer={
          <button type="button" className="btn btn-secondary" onClick={() => setCreatingAccount(false)}>
            Back
          </button>
        }
      >
        <div className="stack">
          <p>A Coding agent key is your own, and the master key isn&apos;t a person. Make your own account first: you become the Owner, and the master key is kept for recovery.</p>
          <CreateAccountForm
            config={um.config}
            submitLabel="Create account and continue"
            onCreated={(session) => {
              // The new session reloads the page under this drawer; the address brings it back on Coding agent.
              query.set({ [CREATE_PARAM]: 'coding-agent' });
              um.session.adopt(session);
              setTemplateId(TEMPLATE_IDS.codingAgent);
              setCreatingAccount(false);
            }}
            autoFocus
          />
        </div>
      </Drawer>
    );
  }
  return (
    <Drawer
      title={`Create a key in ${place}`}
      subtitle={`For an app, a script or a coding tool, held to ${place}'s ${data.words.limits}.`}
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          {/* The preview is authorized as the mint is: a refusal is the mint's, and a preview that could not be read leaves the clamps unseen. */}
          <button type="button" className="btn btn-primary" disabled={spec === null || followUp === null || pending || preview?.allowed === false || previewFailure !== null} onClick={() => void create()}>
            {pending ? 'Creating…' : 'Create key'}
          </button>
        </>
      }
    >
      <form
        className="drawer-form"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <fieldset className="field">
          <legend className="field-label">Start from</legend>
          {choices.map((entry) => {
            // A template the reader cannot start from says why, beside it; the way forward, when there is one, sits outside its label.
            const unavailable = templateUnavailable(entry, reader);
            const optionId = `${id}-template-${entry.id}`;
            return (
              <div className="option-row" key={entry.id}>
                <input id={optionId} type="radio" name={`${id}-template`} checked={templateId === entry.id} disabled={unavailable !== null} aria-describedby={unavailable === null ? undefined : `${optionId}-why`} onChange={() => setTemplateId(entry.id)} />
                <span className="option-with-reason">
                  <label htmlFor={optionId}>
                    {entry.name}
                    <span className="field-hint">{entry.description}</span>
                  </label>
                  {unavailable !== null && (
                    <span className="field-hint" id={`${optionId}-why`}>
                      {unavailable.reason}
                      {unavailable.createAccount && (
                        <>
                          {' '}
                          <button type="button" className="link-button" onClick={() => setCreatingAccount(true)}>
                            Create account
                          </button>
                        </>
                      )}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
          <label className="option-row">
            <input type="radio" name={`${id}-template`} checked={templateId === null} onChange={() => setTemplateId(null)} />
            <span>
              Choose everything myself
              <span className="field-hint">No template; still held to {place}'s {data.words.limits}.</span>
            </span>
          </label>
        </fieldset>
        <Field label="Name">
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <fieldset className="field">
          <legend className="field-label">Who it belongs to</legend>
          {person !== null && (
            <label className="option-row">
              <input type="radio" name={`${id}-owner`} checked={owner === 'personal'} onChange={() => setOwner('personal')} />
              <span>
                You (personal)
                <span className="field-hint">Stops if you leave.</span>
              </span>
            </label>
          )}
          {shared && (
            <label className="option-row">
              <input type="radio" name={`${id}-owner`} checked={owner === 'workspace'} onChange={() => setOwner('workspace')} />
              <span>
                Workspace key
                <span className="field-hint">Keeps working when people leave.</span>
              </span>
            </label>
          )}
        </fieldset>
        {owner === 'workspace' && (
          <Field label="Held by (optional)" hint="Someone who carries this key without signing in, such as a contractor. A label, not an account.">
            <input className="input" value={heldBy} maxLength={80} onChange={(event) => setHeldBy(event.target.value)} placeholder="Frank (frank@contractor.example)" />
          </Field>
        )}
        {models !== null && (
          <ModelChoice models={models.map((model) => model.id)} ceiling={ceiling} value={allowed} onChange={setAllowed} place={place} />
        )}
        <ProviderScopePicker value={allowedProviders} onChange={setAllowedProviders} ceiling={providerCeiling === 'all' ? null : providerCeiling} />
        {/* What most keys never need sits under Advanced; the closed line says what the template or the choices give. */}
        <details className="disclosure create-key-advanced">
          <summary>{advancedSummary(expiry, rpm, setsBudgets ? (budget.trim() === '' ? template?.budget?.limit ?? '' : budget) : template?.budget?.limit ?? '', budgetWindow)}</summary>
        <ExpiryPicker key={`${templateId ?? 'custom'}-${maxDays ?? 'any'}`} onChange={setExpiry} initial={template === null ? API_KEY_DEFAULT_EXPIRY : templateExpiry(template)} maxLifetimeDays={maxDays} allowNever={maxDays === null} />
        <Field label="Requests a minute (optional)" hint="Leave empty for no limit of the key's own.">
          <input className="input input-narrow" inputMode="numeric" value={rpm} onChange={(event) => setRpm(event.target.value.replace(/[^0-9]/g, ''))} />
        </Field>
        {setsBudgets ? (
          <>
            <Field
              label={`Budget ${budgetWindow === 'total' ? 'in total' : `a ${budgetWindow}`} (USD, optional)`}
              hint={`${template?.budget ? `Empty keeps the ${template.name} template's ${templateBudgetText(template.budget) ?? ''}. ` : ''}Requests stop at this amount; running requests finish.`}
            >
              <BudgetAmountInput value={budget} onChange={(event) => setBudget(event.target.value)} placeholder={template?.budget?.limit ?? '500'} />
            </Field>
            {followUp === null && <p className="form-error">A dollar amount such as 50 or 12.50.</p>}
          </>
        ) : (
          budgetLine !== null && <p className="field-hint">{budgetLine}</p>
        )}
        </details>
        <Field label="Note (optional)" hint="What it is for, or where it runs.">
          <input className="input" value={description} onChange={(event) => setDescription(event.target.value)} />
        </Field>
        <p className={notice === null ? 'sr-only' : `um-banner ${notice.tone}`} role="status" aria-live="polite">
          {notice?.text ?? ''}
          {previewFailure !== null && (
            <button type="button" className="btn btn-ghost" onClick={() => setRecheck((count) => count + 1)}>
              Check again
            </button>
          )}
        </p>
        <ErrorMessage error={error} />
      </form>
    </Drawer>
  );
}

/**
 * Which models a key may call, inside the workspace's ceiling: every model it
 * allows (the key follows the workspace if its models change), or a chosen
 * few. Outside a ceiling it includes reviewed models; custom models need an explicit list.
 */
function ModelChoice({ models, ceiling, value, onChange, place }: { models: readonly string[]; ceiling: readonly string[] | 'all'; value: readonly string[] | null; onChange: (value: readonly string[] | null) => void; place: string }) {
  const id = useId();
  const choosable = ceiling === 'all' ? models : ceiling;
  const chosen = value ?? [];
  return (
    <fieldset className="field">
      <legend className="field-label">Models this key can call</legend>
      <label className="option-row">
        <input type="radio" name={`${id}-mode`} checked={value === null} onChange={() => onChange(null)} />
        <span>
          {ceiling === 'all' ? 'All permitted models' : `Every model ${place} allows (${ceiling.length})`}
          <span className="field-hint">{ceiling === 'all' ? 'Includes reviewed models added later, within access limits. Custom models must be selected on this key or included in an inherited model list.' : `If ${place}'s models change, the key follows.`}</span>
        </span>
      </label>
      <label className="option-row">
        <input type="radio" name={`${id}-mode`} checked={value !== null} onChange={() => onChange([...choosable])} />
        <span>Only the models I choose</span>
      </label>
      {value !== null && (
        <div className="checkbox-list" role="group" aria-label="Models">
          {choosable.map((model) => (
            <label key={model}>
              <input type="checkbox" checked={chosen.includes(model)} onChange={(event) => onChange(event.target.checked ? [...chosen, model] : chosen.filter((entry) => entry !== model))} />
              <span className="mono">{model}</span>
            </label>
          ))}
          {chosen.length === 0 && <span className="form-error">Choose at least one model.</span>}
        </div>
      )}
    </fieldset>
  );
}

// ── Why this key? ────────────────────────────────────────────────────────────

/**
 * Who authorized a key and under which rules, with its budget and the
 * audit trail of both one click away: "who changed support-bot's budget?"
 * The audit log is served to install-wide readers only, so a workspace's
 * own admins, viewers and developers read the key and its budget here
 * without the links.
 */
export function ProvenanceDialog({ data, keyView, workspaceId, onClose }: { data: WorkspacesData; keyView: KeyView; workspaceId: string; onClose: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [provenance, setProvenance] = useState<ProvenanceView | null>(null);
  const [budget, setBudget] = useState<{ readonly id: string; readonly window: string; readonly text: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    request(workspacesRequests.provenance(workspaceId, keyView.id), abort.signal).then(
      (json) => setProvenance(parseProvenance(json)),
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    request(controlRequests.spendSubject({ keyId: keyView.id }), abort.signal).then(
      (json) => {
        const own = parseSubjectLimits(json).budgets.find((entry) => entry.scope.kind === 'key');
        if (own !== undefined) setBudget({ id: own.budgetId, window: own.window, text: own.limit === null ? `A ${own.window} budget` : `${formatUsd(own.limit.amount)} ${own.window === 'total' ? 'in total' : `a ${own.window}`}` });
      },
      () => undefined,
    );
    return () => abort.abort();
  }, [request, keyView.id, workspaceId]);
  return (
    <Modal
      title={`Why ${keyView.name} exists`}
      subtitle={data.names.get(workspaceId) ?? undefined}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="stack-tight" aria-live="polite">
        {error && <p className="form-error">{error}</p>}
        {provenance === null && error === '' && <p className="notice">Loading…</p>}
        {provenance !== null && (
          <ul>
            {provenanceLines(provenance, data.words).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        {budget !== null && <p>Budget: {budget.text}.</p>}
        {um.canInstallWide('audit.read') && (
          <p className="row">
            <Link className="doc-link" href={`/events/?resourceId=${encodeURIComponent(keyView.id)}`}>
              The key's history in the audit log
            </Link>
            {budget !== null &&
              keyBudgetAuditLinks(keyView.id, budget, provenance?.template?.id ?? null).map((link) => (
                <Link key={link.href} className="doc-link" href={link.href}>
                  {link.text}
                </Link>
              ))}
          </p>
        )}
      </div>
    </Modal>
  );
}
