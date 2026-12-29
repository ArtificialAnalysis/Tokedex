// The Set budget drawer on Spend & budgets: cap a person, a key or a model,
// in the workspace the sidebar has chosen or across every workspace, with
// what happens once it is used up, its alerts and who is told of them, and
// what else limits the same requests. The organisation's and a workspace's own budgets are policy: the
// drawer offers them and opens Settings, where every reduction is reviewed.

import Link from 'next/link';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  budgetLevelChoices,
  budgetOn,
  budgetSaveSpec,
  budgetSummary,
  budgetsAbove,
  draftProblem,
  NEW_BUDGET_RECIPIENTS,
  NEW_BUDGET_THRESHOLDS,
  recipientChoices,
  thresholdChoices,
  toldRecipients,
  type BudgetDraft,
  type BudgetLevel,
  type BudgetPlace,
} from '../../../src/user-management/budget-drawer.js';
import { BUDGET_WINDOWS, budgetSetAgainText, controlRequests, formatUsd, parseKey, parseKeyList, parseUser, parseUserList, scopedHref } from '../../../src/user-management/shared.js';
import type { BudgetAlertRecipient, BudgetView, BudgetWindow, KeyView } from '../../../src/user-management/shared-dto.js';
import { budgetLimitText, usdInput } from '../../../src/user-management/workspaces.js';
import type { RequestSpec } from '../../../src/client.js';
import { Drawer, ErrorMessage } from '../common.js';
import { useGateway } from '../gateway.js';
import { MeterFill } from './budget-meter.js';
import { BudgetAmountInput } from './budget-field.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { useCatalogueModels, useRequiredUserManagement } from './features.js';
import { useDraft } from './use-draft.js';
import { useAction } from './use-loaded.js';
import { BUDGET_ANCHOR } from './workspaces/policy.js';

/** What the drawer opens on: a budget to change, a level and target (from a spend row), or nothing chosen. */
export type SetBudgetOpening =
  | { readonly budget: BudgetView; readonly targetName: string }
  | { readonly level?: BudgetLevel; readonly targetId?: string; readonly targetName?: string };

/** One thing the drawer may cap, as its list offers it. */
interface Option {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly mono: boolean;
  /** A key's holder, whose budgets bind it too. */
  readonly holder: Holder | null;
}

/** A key's holder: the person it is personal to. */
interface Holder {
  readonly userId: string;
  readonly name: string;
}

function holderOf(key: Pick<KeyView, 'owner' | 'heldBy'>): Holder | null {
  return key.owner.kind === 'personal' && key.owner.userId !== null ? { userId: key.owner.userId, name: key.heldBy?.label ?? 'its holder' } : null;
}

const WINDOW_CHOICES: readonly (readonly [BudgetWindow, string])[] = [['day', 'a day'], ['week', 'a week'], ['month', 'a month'], ['total', 'in total']];
const NOUN: Readonly<Record<BudgetLevel, string>> = { org: 'organization', workspace: 'workspace', person: 'person', key: 'key', model: 'model' };
const PLURAL: Readonly<Record<BudgetLevel, string>> = { org: 'organizations', workspace: 'workspaces', person: 'people', key: 'keys', model: 'models' };
const REFUSE_HINT: Readonly<Record<'person' | 'key' | 'model', string>> = {
  person: 'Their requests stop until it resets.',
  key: 'Requests with this key stop until it resets.',
  model: 'Calls to this model stop until it resets.',
};

/** Where a policy budget is set: the workspace's Settings (`ALL_WORKSPACES`: the organisation's), opened on its budget. */
function settingsHref(scopeId: string): string {
  return `${scopedHref('/settings/', scopeId)}#${BUDGET_ANCHOR}`;
}

/** What a budget says beside its target and window: the drawer's fields. */
interface BudgetTerms {
  readonly limit: string;
  readonly onLimit: 'refuse' | 'alert';
  readonly thresholds: readonly number[];
  readonly recipients: readonly BudgetAlertRecipient[];
}

const NEW_BUDGET_TERMS: BudgetTerms = { limit: '', onLimit: 'refuse', thresholds: NEW_BUDGET_THRESHOLDS, recipients: NEW_BUDGET_RECIPIENTS };

function budgetTerms(budget: BudgetView): BudgetTerms {
  return { limit: budget.limit === null ? '' : String(Number(budget.limit.amount)), onLimit: budget.onLimit, thresholds: budget.alertThresholds, recipients: budget.alertRecipients };
}

export function SetBudgetDrawer({ place, scopeId, workspaces, budgets, opening, onClose, onSaved }: {
  place: BudgetPlace;
  /** The selector's id for this place, for the Settings links. */
  scopeId: string;
  /** Every workspace, for the organisation's view: each one's budget is set in its own Settings. */
  workspaces: readonly { readonly id: string; readonly name: string }[];
  /** The budgets the reader is shown here: the target's own, and those above it. */
  budgets: readonly BudgetView[];
  opening: SetBudgetOpening;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const id = useId();
  const action = useAction();
  const editing = 'budget' in opening ? opening.budget : null;
  const choices = useMemo(() => budgetLevelChoices(um.me, place), [um.me, place]);
  const openedLevel: BudgetLevel | null = 'budget' in opening ? levelOf(opening.budget) : opening.level ?? (choices.length === 1 ? choices[0]!.level : null);
  const [level, setLevel] = useState<BudgetLevel | null>(openedLevel);
  const [target, setTarget] = useState<{ readonly id: string; readonly name: string } | null>(
    editing !== null ? { id: editing.target.id ?? '', name: opening.targetName ?? '' } : 'targetId' in opening && opening.targetId !== undefined ? { id: opening.targetId, name: opening.targetName ?? opening.targetId } : null,
  );
  const [query, setQuery] = useState('');
  const [window, setWindow] = useState<BudgetWindow>(editing?.window ?? 'month');
  const [removing, setRemoving] = useState(false);
  const choice = choices.find((entry) => entry.level === level) ?? null;
  const drawerLevel = level === 'person' || level === 'key' || level === 'model' ? level : null;

  // The target's budget in the chosen window, when it has one: the drawer then changes it.
  const found = editing ?? (drawerLevel === null || target === null ? null : budgetOn(budgets, drawerLevel, target.id, drawerLevel === 'key' ? null : place.workspaceId, window));
  // Budgets can be read after the drawer opens: the one found then fills what the person has not.
  const terms = useDraft(useMemo(() => found && budgetTerms(found), [found?.id]), { start: editing === null ? NEW_BUDGET_TERMS : budgetTerms(editing) });
  const { limit, onLimit, thresholds, recipients } = terms.value ?? NEW_BUDGET_TERMS;
  /** Another target or window has a budget of its own, whose terms replace those shown; with none, those shown stay. */
  const chooseAnother = () => terms.saved({ limit, onLimit, thresholds, recipients });

  const options = useOptions(drawerLevel, place.workspaceId, choice?.via === 'drawer' && target === null);
  const picked = options?.find((option) => option.id === target?.id) ?? null;
  // A key opened on, or picked (the list is not kept once one is), is read for its holder; undefined while it is.
  const readHolder = useKeyHolder(drawerLevel === 'key' && target !== null && picked === null ? target.id : null);
  const holder = picked?.holder ?? (typeof readHolder === 'object' ? readHolder : null);
  const shown = (options ?? []).filter((option) => query.trim() === '' || `${option.name} ${option.detail}`.toLowerCase().includes(query.trim().toLowerCase()));

  const where = drawerLevel === 'key' || place.workspaceId === null ? null : place.workspaceName;
  const person = drawerLevel === 'person' && target !== null ? { userId: target.id, name: target.name } : drawerLevel === 'key' ? holder : null;
  const tellChoices = drawerLevel === null ? [] : recipientChoices(drawerLevel, where, person, um.me?.id ?? null);
  const told = toldRecipients(recipients, tellChoices, drawerLevel === 'key' && picked === null && (readHolder === 'reading' || readHolder === 'failed'));
  const draft: BudgetDraft | null = drawerLevel === null || target === null ? null : { level: drawerLevel, targetId: target.id, limit, window, onLimit, thresholds, recipients: told };
  const spec = draft === null ? null : budgetSaveSpec(draft, found, drawerLevel === 'key' ? null : place.workspaceId);
  const problem = draft === null ? null : draftProblem(draft);
  const typedLimit = usdInput(limit);
  const toldLabels = tellChoices.filter((choice) => told.includes(choice.recipient)).map((choice) => choice.label);
  const summary = draft === null || target === null ? null : budgetSummary({ level: draft.level, window, onLimit, thresholds, limit: typedLimit, targetName: target.name, workspaceName: where, told: toldLabels });
  const above = draft === null || target === null
    ? []
    : budgetsAbove(budgets, { level: draft.level, id: target.id, name: target.name, workspaceId: place.workspaceId, editing: found?.id ?? null, holder }, (workspaceId) => workspaces.find((entry) => entry.id === workspaceId)?.name ?? place.workspaceName);

  const title = editing !== null || found !== null ? 'Edit budget' : 'Set budget';
  const subtitle = place.workspaceId === null ? 'Organization-wide: it holds in every workspace. A request must fit every budget that applies to it.' : `In ${place.workspaceName}. A request must fit every budget that applies to it.`;

  async function save(): Promise<void> {
    if (spec === null || target === null || typedLimit === null) return;
    const done = await action.run(() => request(spec));
    if (done) onSaved(`${found === null ? 'Budget set for' : 'Budget updated for'} ${target.name}: ${formatUsd(typedLimit)} ${WINDOW_CHOICES.find(([value]) => value === window)?.[1] ?? window}.`);
  }

  return (
    <Drawer
      title={title}
      subtitle={subtitle}
      onClose={onClose}
      footer={
        drawerLevel === null || target === null ? (
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        ) : (
          <span className="row">
            <button type="button" className="btn btn-primary" disabled={spec === null || action.pending} onClick={() => void save()}>
              {found === null ? 'Set budget' : 'Save budget'}
            </button>
            <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={onClose}>
              Cancel
            </button>
            {found !== null && (
              <button type="button" className="btn btn-ghost push-end" disabled={action.pending} onClick={() => setRemoving(true)}>
                Remove budget
              </button>
            )}
          </span>
        )
      }
    >
      {editing === null && (
        <fieldset className="field">
          <legend className="field-label">What to cap</legend>
          {choices.length === 0 ? (
            <p className="notice">Administrators set budgets here.</p>
          ) : (
            <div className="choice-cards" role="radiogroup" aria-label="What to cap">
              {choices.map((entry) => (
                <label key={entry.level} className="choice-card">
                  <input
                    type="radio"
                    name={`${id}-level`}
                    checked={level === entry.level}
                    onChange={() => {
                      chooseAnother();
                      setLevel(entry.level);
                      setTarget(null);
                      setQuery('');
                    }}
                  />
                  <span>
                    <strong>{entry.title}</strong>
                    <span className="field-hint">{entry.description}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
      )}

      {choice?.via === 'settings' && (
        <PolicyHandOff level={choice.level} place={place} scopeId={scopeId} workspaces={workspaces} />
      )}

      {drawerLevel !== null && (
        <fieldset className="field">
          <legend className="field-label">{editing !== null ? 'Budget for' : `Which ${NOUN[drawerLevel]}?`}</legend>
          {target !== null ? (
            <div className="row-between">
              <span>
                <strong className={drawerLevel === 'person' ? '' : 'mono'}>{target.name}</strong>
                {picked !== null && picked.detail !== '' && <span className="field-hint"> · {picked.detail}</span>}
              </span>
              {editing === null && (
                <button type="button" className="link-button" onClick={() => setTarget(null)}>
                  Change
                </button>
              )}
            </div>
          ) : options === null ? (
            <p className="notice">Loading {PLURAL[drawerLevel]}…</p>
          ) : (
            <div className="stack-tight">
              <input className="input" type="search" aria-label={`Search ${PLURAL[drawerLevel]}`} placeholder={`Search ${PLURAL[drawerLevel]}`} value={query} onChange={(event) => setQuery(event.target.value)} />
              {shown.length === 0 ? (
                <p className="notice">No {PLURAL[drawerLevel]} match.</p>
              ) : (
                <ul className="pick-list" aria-label={PLURAL[drawerLevel]}>
                  {shown.map((option) => {
                    const has = budgetOn(budgets, drawerLevel, option.id, drawerLevel === 'key' ? null : place.workspaceId);
                    return (
                      <li key={option.id}>
                        <button type="button" className="pick-option" onClick={() => {
                          chooseAnother();
                          setTarget({ id: option.id, name: option.name });
                        }}>
                          <span className={option.mono ? 'mono row-strong' : 'row-strong'}>{option.name}</span>
                          <span className="field-hint">{[option.detail, has === null ? '' : `Budget ${budgetLimitText(has)}`].filter((part) => part !== '').join(' · ')}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
          {found !== null && editing === null && <p className="notice">{target?.name} already has a budget {WINDOW_CHOICES.find(([value]) => value === window)?.[1]}, so you are editing it.</p>}
        </fieldset>
      )}

      {draft !== null && (
        <>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-limit`}>
              Limit (USD)
            </label>
            <span className="row budget-pair">
              <BudgetAmountInput id={`${id}-limit`} placeholder="e.g. 50" value={limit} aria-invalid={limit.trim() !== '' && typedLimit === null} onChange={(event) => terms.change({ limit: event.target.value })} />
              <select className="input input-narrow" aria-label="Window" value={window} disabled={found !== null && editing !== null} onChange={(event) => {
                chooseAnother();
                setWindow(BUDGET_WINDOWS.find((entry) => entry === event.target.value) ?? 'month');
              }}>
                {WINDOW_CHOICES.map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </select>
            </span>
            {limit.trim() !== '' && typedLimit === null && <span className="form-error">A dollar amount such as 50 or 12.50.</span>}
          </div>

          <fieldset className="field">
            <legend className="field-label">When it is used up</legend>
            <div className="choice-cards" role="radiogroup" aria-label="When it is used up">
              <label className="choice-card">
                <input type="radio" name={`${id}-on-limit`} checked={onLimit === 'refuse'} onChange={() => terms.change({ onLimit: 'refuse' })} />
                <span>
                  <strong>Refuse new requests</strong>
                  <span className="field-hint">{REFUSE_HINT[draft.level]}</span>
                </span>
              </label>
              <label className="choice-card">
                <input type="radio" name={`${id}-on-limit`} checked={onLimit === 'alert'} onChange={() => terms.change({ onLimit: 'alert' })} />
                <span>
                  <strong>Only alert</strong>
                  <span className="field-hint">Requests keep going; the alerts below still go out.</span>
                </span>
              </label>
            </div>
          </fieldset>

          <fieldset className="field">
            <legend className="field-label">Alert at</legend>
            <span className="groupby" role="group" aria-label="Alert at">
              {thresholdChoices(found?.alertThresholds).map((threshold) => (
                <button
                  key={threshold}
                  type="button"
                  className="chip-choice chip"
                  aria-pressed={thresholds.includes(threshold)}
                  onClick={() => terms.change({ thresholds: thresholds.includes(threshold) ? thresholds.filter((entry) => entry !== threshold) : [...thresholds, threshold].sort((left, right) => left - right) })}
                >
                  {threshold}%
                </button>
              ))}
            </span>
          </fieldset>

          <fieldset className="field">
            <legend className="field-label">Who is told</legend>
            <div className="choice-list">
              {tellChoices.map((choice) => (
                <label key={choice.recipient} className="choice">
                  <input
                    type="checkbox"
                    checked={told.includes(choice.recipient)}
                    onChange={() => terms.change({ recipients: told.includes(choice.recipient) ? told.filter((entry) => entry !== choice.recipient) : [...told, choice.recipient] })}
                  />
                  {choice.label}
                </label>
              ))}
            </div>
            <span className="field-hint">They see each alert unread, with the badge. Anyone else who may see this budget finds it under Alerts, already read; alert connections still send it.</span>
          </fieldset>

          {summary !== null && (
            <section className="card card-body stack-tight" aria-label="What this budget does">
              <p className="row-strong">{summary.what}</p>
              <p>{summary.then}</p>
              {found?.progress?.spent != null && <SpentMeter spent={found.progress.spent.amount} limit={typedLimit} onLimit={onLimit} />}
              {above.length > 0 && <p className="field-hint">Every request it counts must also fit: {above.join(' · ')}.</p>}
            </section>
          )}

          {problem !== null && limit.trim() !== '' && <p className="form-error">{problem}</p>}
          <CopyAsCurl spec={spec} />
          <ErrorMessage error={action.error} />
        </>
      )}

      {removing && found !== null && (
        <ConfirmDialog
          title={`Remove the ${budgetLimitText(found)} budget on ${target?.name ?? 'this'}?`}
          body={
            <>
              <p>{above.length > 0 ? `Requests it counts are then held only by: ${above.join(' · ')}.` : 'Nothing then limits what it counts.'} The spend it counted stays. {budgetSetAgainText(found.window)}</p>
              <CopyAsCurl spec={controlRequests.deleteBudget(found.id)} />
            </>
          }
          confirmLabel="Remove budget"
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await um.withStepUp(() => request(controlRequests.deleteBudget(found.id)));
            onSaved(`Budget removed from ${target?.name ?? 'it'}.`);
          }}
        />
      )}
    </Drawer>
  );
}

/** The level a budget is set at, as the drawer offers it. */
function levelOf(budget: Pick<BudgetView, 'target'>): BudgetLevel {
  switch (budget.target.kind) {
    case 'org':
      return 'org';
    case 'workspace':
      return 'workspace';
    case 'user':
      return 'person';
    case 'model':
      return 'model';
    default:
      return 'key';
  }
}

/** How much of the limit being typed is already spent in this window. */
function SpentMeter({ spent, limit, onLimit }: { spent: string; limit: string | null; onLimit: 'refuse' | 'alert' }) {
  const ratio = limit === null ? 0 : Number(spent) / Number(limit);
  const tone = ratio >= 1 ? 'err' : ratio >= 0.8 ? 'warn' : 'ok';
  return (
    <div className="meter" role="meter" aria-label="Spent of this limit" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(ratio * 100))}>
      <span className="meter-text">
        {formatUsd(spent)} spent this window{limit === null ? '' : ` · ${Math.round(ratio * 100)}% of this limit`}
      </span>
      <span className="meter-track">
        <MeterFill percent={ratio * 100} tone={tone} />
      </span>
      {ratio >= 1 && <span className="meter-sub">{onLimit === 'refuse' ? 'Already over this limit: new requests are refused as soon as you save.' : 'Already over this limit: an alert goes out as soon as you save.'}</span>}
    </div>
  );
}

/** The organisation's and a workspace's budgets are policy: set in Settings, where every reduction is reviewed. */
function PolicyHandOff({ level, place, scopeId, workspaces }: { level: BudgetLevel; place: BudgetPlace; scopeId: string; workspaces: readonly { readonly id: string; readonly name: string }[] }) {
  const lead = 'This budget is policy, set in Settings, where every change that lowers what is allowed is reviewed before it applies.';
  if (level === 'workspace' && place.workspaceId === null) {
    return (
      <div className="stack-tight">
        <p className="field-hint">{lead}</p>
        <ul className="pick-list" aria-label="Workspaces">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              <Link className="pick-option" href={settingsHref(workspace.id)}>
                <span className="row-strong">{workspace.name}</span>
                <span className="field-hint">Set its budget in its Settings</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <div className="stack-tight">
      <p className="field-hint">{lead}</p>
      <Link className="btn btn-secondary" href={settingsHref(scopeId)}>
        {level === 'org' ? 'Set the organization’s budget' : `Set ${place.workspaceName}’s budget`}
      </Link>
    </div>
  );
}

/** The most pages the picker reads of people or keys: 200 each, so ten thousand. */
const MAX_PAGES = 50;

/**
 * Every page of a list, read one after another from `page` (each given the
 * cursor the last one ended at), so a target past the first page can still
 * be picked; null while they are read, or when there is nothing to read.
 */
function useEveryPage<T>(page: ((cursor: string | undefined) => RequestSpec) | null, parse: (json: unknown) => { readonly data: readonly T[]; readonly next: string | null }, key: string): readonly T[] | null {
  const { request } = useGateway();
  const [rows, setRows] = useState<readonly T[] | null>(null);
  useEffect(() => {
    setRows(null);
    if (page === null) return;
    const controller = new AbortController();
    void (async () => {
      const all: T[] = [];
      let cursor: string | undefined;
      for (let read = 0; read < MAX_PAGES; read += 1) {
        const parsed = parse(await request(page(cursor), controller.signal));
        all.push(...parsed.data);
        if (parsed.next === null) break;
        cursor = parsed.next;
      }
      if (!controller.signal.aborted) setRows(all);
    })().catch(() => {
      if (!controller.signal.aborted) setRows([]);
    });
    return () => controller.abort();
  }, [key, request]);
  return rows;
}

/**
 * A key's holder, read by its id and named as their account is: `none` for a
 * workspace key, `failed` when the key could not be read (so whether it has a
 * holder is unknown), `reading` while it is read or with no key.
 */
function useKeyHolder(keyId: string | null): Holder | 'none' | 'reading' | 'failed' {
  const { request } = useGateway();
  const [holder, setHolder] = useState<Holder | 'none' | 'reading' | 'failed'>('reading');
  useEffect(() => {
    setHolder('reading');
    if (keyId === null) return;
    const controller = new AbortController();
    void (async (): Promise<Holder | 'none'> => {
      const { owner } = parseKey(await request(controlRequests.key('inference', keyId), controller.signal));
      if (owner.kind !== 'personal' || owner.userId === null) return 'none';
      const name = await request(controlRequests.user(owner.userId), controller.signal).then((json) => parseUser(json).displayName, () => 'The key’s holder');
      return { userId: owner.userId, name };
    })()
      .catch((): 'failed' => 'failed')
      .then((read) => {
        if (!controller.signal.aborted) setHolder(read);
      });
    return () => controller.abort();
  }, [keyId, request]);
  return holder;
}

/** The people, keys or models a level offers here, read once it is chosen; null while they are read. */
function useOptions(level: 'person' | 'key' | 'model' | null, workspaceId: string | null, wanted: boolean): readonly Option[] | null {
  const people = useEveryPage(
    wanted && level === 'person' ? (after) => controlRequests.users({ limit: 200, ...(workspaceId === null ? {} : { workspaceId }), ...(after === undefined ? {} : { after }) }) : null,
    parseUserList,
    `people ${String(wanted && level === 'person')} ${workspaceId ?? ''}`,
  );
  const keys = useEveryPage(
    wanted && level === 'key' && workspaceId !== null ? (cursor) => controlRequests.keys('inference', { workspaceId, limit: 200, ...(cursor === undefined ? {} : { cursor }) }) : null,
    parseKeyList,
    `keys ${String(wanted && level === 'key')} ${workspaceId ?? ''}`,
  );
  const models = useCatalogueModels();
  return useMemo(() => {
    if (level === 'person') {
      return people === null ? null : people.filter((user) => user.status !== 'deprovisioned').map((user) => ({ id: user.id, name: user.displayName, detail: user.email, mono: false, holder: null }));
    }
    if (level === 'key') {
      if (keys === null) return null;
      return keys.filter((key) => key.status !== 'revoked').map((key) => {
        const held = holderOf(key);
        return { id: key.id, name: key.name, detail: held === null ? 'Workspace key' : `Held by ${held.name}`, mono: true, holder: held };
      });
    }
    if (level === 'model') return models === null ? null : models.map((model) => ({ id: model.id, name: model.id, detail: '', mono: true, holder: null }));
    return [];
  }, [level, people, keys, models]);
}
