// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useRef, useState } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import {
  BINDING_BUDGET_LABEL,
  batchSize,
  batchSummary,
  bindingBudgetText,
  escapedGroupName,
  flaggedGroupName,
  parseStagedChangeList,
  parseStagedChangePreview,
  rechecksReview,
  reviewSections,
  roleName,
  stagedBatchView,
  stagedChangeRequests,
  type BatchView,
  type BindingRow,
  type StagedChangePreview,
  type StagedChangeSummary,
  type WorkspaceSection,
} from '../../../src/user-management/workspaces.js';
import { HttpError, needsStepUp, useGateway } from '../gateway.js';
import { cliSignInCodeComplete, minutesAgo } from './cli-sign-in.js';
import { useRequiredUserManagement } from './features.js';
import type { PendingStepUpStorage } from './step-up.js';

// ── Approving across a confirmation ─────────────────────────────────────────

export const PENDING_APPROVAL_KEY = 'tokedex-staged-approval';
/** Longer than a staged change waits, so a stale note is dropped rather than read. */
const PENDING_APPROVAL_MS = 15 * 60_000;

/** The change a person was approving when "Confirm it's you" sent them to their identity provider. */
interface PendingApproval {
  readonly stagedId: string;
  readonly userCode: string;
  readonly principalId: string | null;
  readonly savedAt: number;
}

function tabStorage(): PendingStepUpStorage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

function clearApproval(storage: PendingStepUpStorage | undefined): void {
  try {
    storage?.removeItem(PENDING_APPROVAL_KEY);
  } catch {
    /* Nothing more to do. */
  }
}

/** The change noted before the confirmation, once: forgotten whatever it holds, and dropped when another account signed in or it is old. */
export function takeApproval(storage: PendingStepUpStorage | undefined, principalId: string | null, now: number): Pick<PendingApproval, 'stagedId' | 'userCode'> | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(PENDING_APPROVAL_KEY) ?? null;
  } catch {
    raw = null;
  }
  clearApproval(storage);
  if (raw === null) return null;
  try {
    const { stagedId, userCode, principalId: savedFor, savedAt } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof stagedId !== 'string' || typeof userCode !== 'string' || typeof savedAt !== 'number') return null;
    if (savedFor !== principalId || now - savedAt > PENDING_APPROVAL_MS || savedAt > now) return null;
    return { stagedId, userCode };
  } catch {
    return null;
  }
}

export interface ApprovalDeps {
  readonly request: (spec: RequestSpec) => Promise<unknown>;
  /** "Confirm it's you", with no retry of its own (`confirmIdentity`). */
  readonly confirm: () => Promise<void>;
  readonly storage: PendingStepUpStorage | undefined;
  readonly principalId: string | null;
  readonly now: () => number;
}

/**
 * One click on Approve. When the gateway asks the person to confirm it's
 * them, the change is noted for the trip to an identity provider and the
 * confirmation asked; then it answers `confirmed` and sends nothing more, so
 * the page reloads the preview and waits for another click.
 */
export async function approveStaged(deps: ApprovalDeps, change: { readonly stagedId: string; readonly userCode: string; readonly reviewDigest: string }): Promise<'applied' | 'confirmed'> {
  try {
    await deps.request(stagedChangeRequests.approve(change.stagedId, change.userCode, change.reviewDigest));
    return 'applied';
  } catch (error) {
    if (!needsStepUp(error)) throw error;
  }
  const pending: PendingApproval = { stagedId: change.stagedId, userCode: change.userCode, principalId: deps.principalId, savedAt: deps.now() };
  try {
    deps.storage?.setItem(PENDING_APPROVAL_KEY, JSON.stringify(pending));
  } catch {
    /* Back from the provider, the person types the code again. */
  }
  try {
    await deps.confirm();
  } finally {
    clearApproval(deps.storage);
  }
  return 'confirmed';
}

/** Back from an identity provider's confirmation: the change being approved, previewed again, and never approved here. */
export async function resumeApproval(deps: ApprovalDeps): Promise<{ readonly userCode: string; readonly preview: StagedChangePreview } | null> {
  const pending = takeApproval(deps.storage, deps.principalId, deps.now());
  if (pending === null) return null;
  return { userCode: pending.userCode, preview: parseStagedChangePreview(await deps.request(stagedChangeRequests.preview(pending.stagedId, pending.userCode))) };
}

// ── What the page shows ─────────────────────────────────────────────────────

function minutesLeft(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  return minutes === 0 ? 'in under a minute' : minutes === 1 ? 'in a minute' : `in ${minutes} minutes`;
}

/** The person's waiting changes, never their codes. */
export function StagedChangeList({ changes, now, busy, onReview, onDeny }: {
  readonly changes: readonly StagedChangeSummary[];
  readonly now: number;
  readonly busy: boolean;
  readonly onReview: (change: StagedChangeSummary) => void;
  readonly onDeny: (change: StagedChangeSummary) => void;
}) {
  if (changes.length === 0) return <p className="notice">No change is waiting for you. Changes your access tokens stage appear here for 10 minutes.</p>;
  return <ul className="stack approve-list">
    {changes.map((change) => <li key={change.id} className="card card-body stack-tight">
      <strong>{batchSize({ changes: change.editCount, workspaces: change.workspaces.length })}</strong>
      <span>{change.workspaces.map((workspace) => workspace.name).join(', ')}</span>
      <span className="field-hint">Staged by the access token {change.tokenName ?? change.tokenId}, {minutesAgo(change.stagedAt, now)}{change.startedFrom === null ? '' : `, from ${change.startedFrom}`}. It expires {minutesLeft(change.expiresAt, now)}.</span>
      {change.sameNetwork === false && <p className="notice">This change came from a different network from this browser&apos;s. That is expected over SSH or a VPN. If you did not stage it, deny it.</p>}
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onReview(change)}>Review</button>
        <button type="button" className="btn" disabled={busy} onClick={() => onDeny(change)}>Deny</button>
      </div>
    </li>)}
  </ul>;
}

function Chips({ row, providerName }: { readonly row: BindingRow; readonly providerName: (providerId: string) => string }) {
  return <>
    {row.after?.pushed === false && <span className="chip chip-warn">{providerName(row.providerId)} has pushed no group {escapedGroupName(row.group)} over SCIM: this binding gives nobody anything</span>}
    {flaggedGroupName(row.group) && <span className="chip chip-warn">Name outside ASCII</span>}
  </>;
}

function rowText(row: BindingRow): string {
  if (row.kind === 'changed') {
    const [before, after] = [row.before!, row.after!];
    const role = before.role === after.role ? roleName(after.role) : `${roleName(before.role)} → ${roleName(after.role)}`;
    const [budgetBefore, budgetAfter] = [bindingBudgetText(before), bindingBudgetText(after)];
    return `${role}; ${budgetBefore === budgetAfter ? budgetAfter : `${budgetBefore} → ${budgetAfter}`}`;
  }
  const binding = row.after ?? row.before!;
  return `${row.kind === 'removed' ? 'was ' : ''}${roleName(binding.role)}, ${bindingBudgetText(binding)}`;
}

/** The group's key, after the name its provider pushed for it when that differs. */
function GroupName({ row }: { readonly row: BindingRow }) {
  const name = (row.after ?? row.before)?.groupName;
  const key = escapedGroupName(row.group);
  return name === undefined || name === row.group ? <strong className="mono">{key}</strong> : <><strong>{escapedGroupName(name)}</strong> (<span className="mono">{key}</span>)</>;
}

function Rows({ rows, providerName }: { readonly rows: readonly BindingRow[]; readonly providerName: (providerId: string) => string }) {
  return <ul className="approve-rows">
    {rows.map((row) => <li key={`${row.providerId}/${row.group}`}>
      <GroupName row={row} /> ({providerName(row.providerId)}): {rowText(row)}
      <Chips row={row} providerName={providerName} />
    </li>)}
  </ul>;
}

const ROW_TITLES = { added: 'Added', changed: 'Changed', removed: 'Removed', unknown: 'Groups after this change' } as const;

function Section({ section, providerName }: { readonly section: WorkspaceSection; readonly providerName: (providerId: string) => string }) {
  const unchanged = section.rows.filter((row) => row.kind === 'unchanged');
  const { added, changed, removed } = section.counts;
  return <details className="disclosure" id={`approve-${section.workspaceId}`} open>
    <summary>{section.name}{section.slug === null ? '' : ` (${section.slug})`}: {added} added, {changed} changed, {removed} removed</summary>
    <div className="stack-tight">
      {section.lastBindingRemoved && <p className="um-banner err" role="alert">This removes the last group in {section.name}. After it, no group brings anyone into {section.name} at sign-in.</p>}
      {(['added', 'changed', 'removed', 'unknown'] as const).map((kind) => {
        const rows = section.rows.filter((row) => row.kind === kind);
        return rows.length === 0 ? null : <section key={kind} className="stack-tight" aria-label={`${ROW_TITLES[kind]} in ${section.name}`}>
          <h3 className="section-title">{ROW_TITLES[kind]} ({rows.length})</h3>
          <Rows rows={rows} providerName={providerName} />
        </section>;
      })}
      {unchanged.length > 0 && <details className="disclosure">
        <summary>{unchanged.length} unchanged</summary>
        <Rows rows={unchanged} providerName={providerName} />
      </details>}
    </div>
  </details>;
}

/** What approving would do: a summary, the warnings, the gateway's review, then every workspace's edits. */
export function StagedChangePreviewView({ preview, view, providerName, now, busy, confirmed, onApprove, onDeny, onBack }: {
  readonly preview: StagedChangePreview;
  readonly view: BatchView;
  readonly providerName: (providerId: string) => string;
  readonly now: number;
  readonly busy: boolean;
  /** The person confirmed it's them since this preview was loaded: approving takes one more click. */
  readonly confirmed: boolean;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
  readonly onBack: () => void;
}) {
  const review = preview.review === null ? null : reviewSections(preview.review, { limits: 'policy' });
  // The gateway's review of the whole batch, past what the sections below show.
  const reviewLines = review === null ? [] : [{ title: 'Keys that lose access', lines: review.losing }, { title: 'Limits that go down', lines: review.lowered }, { title: 'Providers turned off', lines: review.providers }];
  const blocked = preview.refusal !== null || preview.review === null;
  return <div className="stack">
    <dl className="cli-sign-in-facts">
      <dt>Staged by</dt><dd>The access token {preview.tokenName ?? preview.tokenId}, {minutesAgo(preview.stagedAt, now)}</dd>
      <dt>Expires</dt><dd>{minutesLeft(preview.expiresAt, now)}</dd>
    </dl>
    <p><strong>{batchSummary(view.counts)}</strong></p>
    {preview.refusal !== null && <p className="form-error" role="alert">{preview.refusal.message}</p>}
    {view.warnings.length > 0 && <section className="um-banner warn stack-tight" aria-label="Check these first">
      <h2 className="section-title">Check these first</h2>
      <ul>{view.warnings.map((warning, index) => <li key={`${warning.kind}${index}`}><a href={`#approve-${warning.workspaceId}`}>{warning.text}</a></li>)}</ul>
    </section>}
    {reviewLines.map(({ title, lines }) => lines.length === 0 ? null : <section key={title} className="stack-tight" aria-label={title}>
      <h2 className="section-title">{title}</h2>
      <ul>{lines.map((line, index) => <li key={index}>{line.text}</li>)}</ul>
    </section>)}
    <p className="field-hint">{BINDING_BUDGET_LABEL}</p>
    {view.sections.map((section) => <Section key={section.workspaceId} section={section} providerName={providerName} />)}
    {confirmed && <p className="form-ok" role="status">You confirmed it&apos;s you. Read the change again, then approve it.</p>}
    <div className="row">
      <button type="button" className="btn btn-primary" onClick={onApprove} disabled={busy || blocked}>{busy ? 'Working…' : `Approve ${batchSize(view.counts)}`}</button>
      <button type="button" className="btn" onClick={onDeny} disabled={busy}>Deny</button>
      <button type="button" className="btn btn-ghost" onClick={onBack} disabled={busy}>Back</button>
    </div>
  </div>;
}

// ── The page ────────────────────────────────────────────────────────────────

/**
 * Where `tdx` sends the person to approve a change their access token
 * staged: they pick it from their own waiting changes, type the code their
 * terminal shows, read what it does, and approve or deny it. Approving always
 * asks them to confirm it's them, after which they read it again and click
 * once more.
 */
export function StagedChangeApproval({ theme }: { theme: string }) {
  const { request } = useGateway();
  const um = useRequiredUserManagement();
  const person = um.principal.kind === 'user';
  const [changes, setChanges] = useState<readonly StagedChangeSummary[] | null>(null);
  const [chosen, setChosen] = useState<StagedChangeSummary | null>(null);
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<{ readonly userCode: string; readonly preview: StagedChangePreview } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [outcome, setOutcome] = useState<'applied' | 'denied' | null>(null);
  const started = useRef(false);
  const deps: ApprovalDeps = { request: (spec) => request(spec), confirm: um.confirmIdentity, storage: tabStorage(), principalId: um.principal.id, now: Date.now };
  const failure = (error: unknown, fallback: string) => error instanceof HttpError && error.message !== '' ? error.message : error instanceof Error && error.message !== '' ? error.message : fallback;
  const providerName = (providerId: string) => um.config.methods.find((method): method is Extract<typeof method, { type: 'oidc' }> => method.type === 'oidc' && method.id === providerId)?.displayName ?? providerId;

  async function run(work: () => Promise<void>, fallback: string) {
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch (error) {
      setMessage(failure(error, fallback));
    } finally {
      setBusy(false);
    }
  }

  const loadList = () => run(async () => setChanges(parseStagedChangeList(await request(stagedChangeRequests.list()))), 'Your waiting changes could not be read. Reload the page to try again.');

  useEffect(() => {
    if (started.current || !person) return;
    started.current = true;
    void run(async () => {
      const resumed = await resumeApproval(deps);
      if (resumed === null) {
        setChanges(parseStagedChangeList(await request(stagedChangeRequests.list())));
        return;
      }
      setPreview(resumed);
      setConfirmed(true);
    }, 'The change you were approving could not be read again. It may have expired. Stage it again from your terminal.');
  }, [person]);

  const reload = async (userCode: string, id: string) => setPreview({ userCode, preview: parseStagedChangePreview(await request(stagedChangeRequests.preview(id, userCode))) });

  const lookup = () => run(async () => {
    if (chosen === null) return;
    await reload(code, chosen.id);
    setConfirmed(false);
  }, 'That code is not waiting for approval. Check the code, or stage the change again from your terminal.');

  const approve = () => run(async () => {
    if (preview === null || preview.preview.review === null) return;
    const { userCode, preview: shown } = preview;
    try {
      const result = await approveStaged(deps, { stagedId: shown.id, userCode, reviewDigest: shown.review!.digest });
      if (result === 'applied') {
        setOutcome('applied');
        return;
      }
      await reload(userCode, shown.id);
      setConfirmed(true);
    } catch (error) {
      if (error instanceof HttpError && (rechecksReview(error.code) || error.code === 'staged_change_stale')) {
        setConfirmed(false);
        await reload(userCode, shown.id).catch(() => setPreview(null));
        throw new Error(error.code === 'staged_change_stale' ? error.message : 'Something changed since you read this change. Read it again, then approve it.');
      }
      throw error;
    }
  }, 'The approval was not confirmed. Check your terminal before you try again.');

  const deny = (id: string) => run(async () => {
    await request(stagedChangeRequests.deny(id));
    setOutcome('denied');
  }, 'The change was not denied. Reload the page and try again.');

  const back = () => {
    setPreview(null);
    setChosen(null);
    setCode('');
    setConfirmed(false);
    void loadList();
  };

  const view = preview === null ? null : stagedBatchView(preview.preview, providerName);
  return <main id="app-root" className={`login-page theme-${theme}`}>
    <section className="login-card approve-card" aria-labelledby="approve-title" aria-busy={busy}>
      <h1 id="approve-title">Approve a change</h1>
      <p className="notice">Only type a code your own terminal shows you. Anyone who gives you a code is asking you to change access for them.</p>
      {!person && <p className="form-error" role="alert">Sign in as yourself to approve a change: admin keys and the master key cannot. Sign out, then sign in with your password or identity provider.</p>}
      {outcome === 'applied' && <p className="form-ok" role="status">Approved and applied. Your terminal shows that it is done.</p>}
      {outcome === 'denied' && <div className="stack-tight" role="status">
        <p className="form-ok">Denied. Nothing changed, and your terminal has been told.</p>
        <p>If you did not ask for this change, <a href="/account/?tab=tokens">revoke the token that asked</a>.</p>
      </div>}
      {outcome === null && person && preview === null && chosen === null && changes !== null && <StagedChangeList changes={changes} now={Date.now()} busy={busy} onReview={(change) => setChosen(change)} onDeny={(change) => void deny(change.id)} />}
      {outcome === null && person && preview === null && chosen !== null && <form className="stack" onSubmit={(event) => { event.preventDefault(); void lookup(); }}>
        <p>{batchSize({ changes: chosen.editCount, workspaces: chosen.workspaces.length })}: {chosen.workspaces.map((workspace) => workspace.name).join(', ')}</p>
        <div className="field">
          <label className="field-label" htmlFor="approve-code">Code from your terminal</label>
          <input id="approve-code" className="input mono" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="XXXX-XXXX"
            autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus disabled={busy} />
          <span className="field-hint">Eight letters, as your terminal printed them.</span>
        </div>
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={busy || !cliSignInCodeComplete(code)}>{busy ? 'Checking…' : 'Continue'}</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={back}>Back</button>
        </div>
      </form>}
      {outcome === null && person && preview !== null && view !== null && <StagedChangePreviewView preview={preview.preview} view={view} providerName={providerName} now={Date.now()} busy={busy} confirmed={confirmed}
        onApprove={() => void approve()} onDeny={() => void deny(preview.preview.id)} onBack={back} />}
      <p className="form-error" role={message ? 'alert' : undefined}>{message}</p>
    </section>
  </main>;
}
