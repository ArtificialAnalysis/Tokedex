// Policy: what a workspace's keys are held to and who set each part of it.
// A workspace's Settings reads top to bottom as its name, what its keys can
// call (Model access), what it may spend, its own policies, and the switches
// that stop it (pause, archive). Each setting is in one place: whoever may
// change a limit sees what is in force beside its field, with who set it,
// and whoever may not reads every value in one table instead.
// The organisation's own layer is set with All workspaces selected; a
// workspace's page sets only what is the workspace's: its model access and
// budget, which the organisation's guardrail for it holds, and the rules its
// admins tighten under them, with its keys' default budget. The guardrail's
// other limits are the policy file's and the API's. Every save goes through
// the review. A solo install, with no organisation to speak of, sets its one
// workspace's limits here.

import Link from 'next/link';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RequestSpec } from '../../../../src/client.js';
import { controlRequests, parseUserList, scopedHref } from '../../../../src/user-management/shared.js';
import {
  ALL_WORKSPACES,
  budgetBody,
  budgetForm,
  effectiveRows,
  guardrailHoldsLimits,
  inForceAbove,
  keyDefaultAbove,
  membersOf,
  parseOrgPolicy,
  pauseQuestion,
  policyChangeSnapshot,
  pausedBanner,
  policyLayerBody,
  policyLayerForm,
  policyLayerProblems,
  showsIdpBindings,
  usdInput,
  workspaceBudgetField,
  workspaceBudgetNotice,
  workspacesRequests,
  type BudgetCapView,
  type BudgetFieldWords,
  type EffectivePolicyView,
  type InForceField,
  type InForceHint,
  type PolicyLayerForm,
  type PolicyLayerView,
  type ReviewedBody,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { ErrorMessage, Field } from '../../common.js';
import { useGateway } from '../../gateway.js';
import { DocumentationLink } from '../../documentation-link.js';
import { BudgetField } from '../budget-field.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { ProviderScopePicker } from '../provider-scope-picker.js';
import { useCatalogueModels, useRequiredUserManagement } from '../features.js';
import { Modal } from '../modal.js';
import { useAction, useLoaded } from '../use-loaded.js';
import { SourceChip, displayName, type WorkspacesData } from './data.js';
import { POLICY_FILE_ANCHOR } from './automation.js';
import { IdpBindings } from './idp-bindings.js';
import { ReviewFlow, type ReviewedChange } from './review.js';

/**
 * The effective policy, value by value, each with the layer that sets it, for
 * whoever reads it without changing it. Its models are Model access's, beneath.
 */
export function EffectivePolicyTable({ data, effective, place }: { data: WorkspacesData; effective: EffectivePolicyView; place: string }) {
  const rows = effectiveRows(effective, data.words, place).filter((row) => row.field !== 'models');
  return (
    <div className="card">
      <div className="tbl-scroll">
        <table className="tbl held-to" aria-label={`What keys in ${place} are held to`}>
          <thead>
            <tr>
              <th>Setting</th>
              <th>Value</th>
              <th>Set by</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={`${row.field}-${index}`}>
                <td>{row.label}</td>
                <td>{row.value}</td>
                <td>
                  <SourceChip label={row.source} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** What a layer above holds a field to, said under it with the chip of who set it. */
function InForce({ hints, label = 'In force' }: { hints: readonly (InForceHint | null)[] | undefined; label?: string }) {
  if (hints === undefined) return null;
  return (
    <>
      {hints
        .filter((hint): hint is InForceHint => hint !== null)
        .map((hint) => (
          <span key={`${hint.value}-${hint.source}`} className="field-hint">
            {label}: {hint.value} <SourceChip label={hint.source} />
          </span>
        ))}
    </>
  );
}

/**
 * A layer from a form whose models another control owns (Model access): the
 * list as the workspace holds it now, whatever the form opened with, so a card
 * still open beside that control never sends back a list it has since changed.
 */
function withModels(layer: Record<string, unknown> | null, current: PolicyLayerView): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...(layer ?? {}) };
  delete rest['models'];
  delete rest['providers'];
  return { ...rest, ...(current.models === undefined ? {} : { models: [...current.models] }), ...(current.providers === undefined ? {} : { providers: [...current.providers] }) };
}

/**
 * One policy layer's fields. Models are a choice of "no restriction here" or
 * a list, unless another control owns them (`models` null: the layer's list
 * goes back as it is); numbers left empty do not restrict. `inForce` says,
 * under a field, what a layer above holds it to; `keyDefault` is the keys'
 * default budget, set beside the most a key may be given. `budgetCap` false
 * leaves out the most a key may be given, for a layer whose admins set the
 * default themselves, where a cap on it would only repeat it; the layer's cap
 * goes back as it is.
 */
export function PolicyLayerFields({
  form,
  onChange,
  models,
  inForce = {},
  keyDefault,
  budgetCap = true,
}: {
  form: PolicyLayerForm;
  onChange: (form: PolicyLayerForm) => void;
  models: readonly string[] | null;
  inForce?: Readonly<Partial<Record<InForceField, readonly InForceHint[]>>>;
  keyDefault?: ReactNode;
  budgetCap?: boolean;
}) {
  const id = useId();
  const problems = policyLayerProblems(form);
  const set = (change: Partial<PolicyLayerForm>) => onChange({ ...form, ...change });
  const chosen = form.models ?? [];
  return (
    <div className="stack">
      {models !== null && <ProviderScopePicker value={form.providers ?? null} onChange={(providers) => set({ providers })} />}
      {models !== null && (
        <fieldset className="field">
          <legend className="field-label">Models</legend>
          <label className="option-row">
            <input type="radio" name={`${id}-models`} checked={form.models === null} onChange={() => set({ models: null })} />
            <span>No restriction here</span>
          </label>
          <label className="option-row">
            <input type="radio" name={`${id}-models`} checked={form.models !== null} onChange={() => set({ models: [...models] })} />
            <span>Only these models</span>
          </label>
          {form.models !== null && (
            <div className="checkbox-list" role="group" aria-label="Allowed models">
              {models.map((model) => (
                <label key={model}>
                  <input type="checkbox" checked={chosen.includes(model)} onChange={(event) => set({ models: event.target.checked ? [...chosen, model] : chosen.filter((entry) => entry !== model) })} />
                  <span className="mono">{model}</span>
                </label>
              ))}
            </div>
          )}
          {problems['models'] !== undefined && <span className="form-error">{problems['models']}</span>}
        </fieldset>
      )}
      <Field label="Longest a key lives (days)" hint="New keys are shortened to fit; existing keys are listed, and shortened only if you choose.">
        <input className="input input-narrow" inputMode="numeric" placeholder="No limit" value={form.maxKeyLifetimeDays} onChange={(event) => set({ maxKeyLifetimeDays: event.target.value })} />
        <InForce hints={inForce.maxKeyLifetimeDays} />
      </Field>
      {problems['maxKeyLifetimeDays'] !== undefined && <span className="form-error">{problems['maxKeyLifetimeDays']}</span>}
      <Field label="Requests a minute per key" hint="Applies to every key at once, after the review.">
        <input className="input input-narrow" inputMode="numeric" placeholder="No limit" value={form.keyRpmMax} onChange={(event) => set({ keyRpmMax: event.target.value })} />
        <InForce hints={inForce.keyRpmMax} />
      </Field>
      {problems['keyRpmMax'] !== undefined && <span className="form-error">{problems['keyRpmMax']}</span>}
      {keyDefault}
      {budgetCap && (
        <BudgetField
          label="Maximum allowed per-key default"
          hint="Limits the per-key defaults workspace admins can set. This does not set a spending budget by itself."
          amount={form.keyBudgetMaxLimit}
          window={form.keyBudgetMaxWindow}
          onAmount={(value) => set({ keyBudgetMaxLimit: value })}
          onWindow={(value) => set({ keyBudgetMaxWindow: value })}
          extra={<InForce hints={inForce.keyBudgetMax} />}
        />
      )}
    </div>
  );
}

interface LayerEditorProps {
  readonly data: WorkspacesData;
  readonly title: string;
  readonly intro: ReactNode;
  /** The layer the form edits; none for a card that sets only budgets, whose body leaves the layer as it is. */
  readonly layer?: PolicyLayerView;
  /** The layer's own budget, and its field's words for the window the form holds. */
  readonly budget?: { readonly value: BudgetCapView | null; readonly field: (window: string) => BudgetFieldWords };
  readonly keyDefault?: BudgetCapView | null;
  /** What the keys' default budget field says under it, where the default hint is not the whole of it. */
  readonly keyDefaultHint?: string;
  /** Said under the keys' default budget, before its hint: the default and caps other layers hold it to. */
  readonly keyDefaultExtra?: ReactNode;
  /** What the layers above hold the form's fields to, said under each. */
  readonly inForce?: Readonly<Partial<Record<InForceField, readonly InForceHint[]>>>;
  /** False to leave out the most a key may be given (`PolicyLayerFields`). */
  readonly budgetCap?: boolean;
  /** The models the layer's list chooses from; null where another control owns the list. */
  readonly models: readonly string[] | null;
  /** The change's body from the form, and the route it goes to. */
  readonly route: (body: Record<string, unknown>, review: ReviewedBody, dryRun: boolean) => RequestSpec;
  readonly bodyOf: (layer: Record<string, unknown> | null, budget: Record<string, unknown> | null | undefined, keyDefault: Record<string, unknown> | null | undefined) => Record<string, unknown>;
  readonly offerRemediation?: boolean;
  readonly onSaved: () => void;
  readonly extra?: (setExtra: (value: Record<string, unknown>) => void) => ReactNode;
  /** What `extra` holds as the form opens, so putting it back is no change. */
  readonly initialExtra?: Record<string, unknown>;
}

/** Where a Settings page's own budget is set, so a link (Spend's "Set a budget") opens on it: `/settings/?ws=…#budget`. */
export const BUDGET_ANCHOR = 'budget';

/** A layer's form, its budgets beside it, or its budgets alone, saved through the review. */
function LayerEditor(props: LayerEditorProps) {
  const [form, setForm] = useState<PolicyLayerForm>(() => policyLayerForm(props.layer ?? {}));
  const [budget, setBudget] = useState(() => budgetForm(props.budget?.value ?? null));
  const [keyDefault, setKeyDefault] = useState(() => budgetForm(props.keyDefault ?? null));
  const [extra, setExtra] = useState<Record<string, unknown>>(props.initialExtra ?? {});
  const [change, setChange] = useState<ReviewedChange | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const problems = props.layer === undefined ? {} : policyLayerProblems(form);
  const badBudget = (budget.amount.trim() !== '' && usdInput(budget.amount) === null) || (keyDefault.amount.trim() !== '' && usdInput(keyDefault.amount) === null);
  // Each budget goes back in the window its form holds: the one it opened with, unless someone changed it.
  const body = props.bodyOf(
    props.layer === undefined ? null : policyLayerBody(form),
    props.budget === undefined ? undefined : budgetBody(budget),
    props.keyDefault === undefined ? undefined : budgetBody(keyDefault),
  );
  const budgetField = props.budget?.field(budget.window);
  // The keys' default budget, beside the most a key may be given where the card has a layer's fields.
  const keyDefaultField =
    props.keyDefault === undefined ? null : (
      <BudgetField
        label="Default budget per API key"
        hint={props.keyDefaultHint ?? 'Applies to existing and new keys. Template budgets also apply; an administrator can give a key an override for the same period.'}
        amount={keyDefault.amount}
        window={keyDefault.window}
        onAmount={(amount) => setKeyDefault({ ...keyDefault, amount })}
        onWindow={(window) => setKeyDefault({ ...keyDefault, window })}
        extra={props.keyDefaultExtra}
      />
    );
  const full = { ...body, ...extra };
  // What the workspace holds now, as this form would send it: a card that stays open while another saves compares against it.
  const stored = policyChangeSnapshot({
    ...props.bodyOf(
      props.layer === undefined ? null : policyLayerBody(policyLayerForm(props.layer)),
      props.budget === undefined ? undefined : budgetBody(budgetForm(props.budget.value)),
      props.keyDefault === undefined ? undefined : budgetBody(budgetForm(props.keyDefault)),
    ),
    ...(props.initialExtra ?? {}),
  });
  const section = useRef<HTMLElement>(null);
  const holdsBudget = props.budget !== undefined;
  // Read after the page's own reads, so the browser's own jump to the anchor found nothing yet.
  useEffect(() => {
    if (holdsBudget && window.location.hash === `#${BUDGET_ANCHOR}`) section.current?.scrollIntoView({ block: 'start' });
  }, [holdsBudget]);
  const valid = Object.keys(problems).length === 0 && !badBudget;
  // Save waits for a change: the form as the workspace holds it now, or as last saved, has nothing to save.
  const saved = useRef<string | null>(null);
  const current = policyChangeSnapshot(full);
  if (saved.current === null) saved.current = current;
  const dirty = current !== stored && current !== saved.current;
  return (
    <section ref={section} id={holdsBudget ? BUDGET_ANCHOR : undefined} className="card card-body stack" aria-label={props.title}>
      <h4 className="section-title">{props.title}</h4>
      <div className="notice">{props.intro}</div>
      {props.layer !== undefined && (
        <PolicyLayerFields
          form={form}
          onChange={setForm}
          models={props.models}
          {...(props.inForce === undefined ? {} : { inForce: props.inForce })}
          {...(props.budgetCap === undefined ? {} : { budgetCap: props.budgetCap })}
          keyDefault={keyDefaultField}
        />
      )}
      {budgetField !== undefined && (
        <BudgetField label={budgetField.label} hint={budgetField.hint} amount={budget.amount} window={budget.window} windows={budgetField.windows} onAmount={(amount) => setBudget({ ...budget, amount })} onWindow={(window) => setBudget({ ...budget, window })} />
      )}
      {props.layer === undefined && keyDefaultField}
      {props.extra?.((value) => setExtra({ ...extra, ...value }))}
      <span className="row">
        <button type="button" className="btn btn-primary" disabled={!valid || !dirty} onClick={() => setChange({ preview: (review) => props.route(full, review, true), apply: (review) => props.route(full, review, false), ...(props.offerRemediation === true ? { offerRemediation: true } : {}) })}>
          Save
        </button>
        <CopyAsCurl spec={valid ? props.route(full, {}, true) : null} />
        <span className="notice" role="status" aria-live="polite">
          {status}
        </span>
      </span>
      <ErrorMessage error={error} />
      {change !== null && (
        <ReviewFlow
          change={change}
          words={props.data.words}
          onApplied={() => {
            setChange(null);
            saved.current = current;
            setStatus('Saved.');
            props.onSaved();
          }}
          onClose={(problem) => {
            setChange(null);
            if (problem !== undefined) setError(problem);
          }}
        />
      )}
    </section>
  );
}

/**
 * A workspace's Settings, in the order someone reads them: its name, what its
 * keys are held to (for whoever cannot change it), what they can call
 * (`modelAccess`), what it may spend, its own policies, its identity-provider
 * groups, and pausing or archiving it.
 */
export function WorkspacePolicy({ data, workspace, modelAccess, onChanged }: { data: WorkspacesData; workspace: WorkspaceView; modelAccess: ReactNode; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const detail = workspace.detail;
  const place = displayName(workspace, data.flags);
  const soloWords = data.disclosure.soloWords;
  if (detail === null) return <p className="notice">Loading…</p>;
  const now = Date.now();
  const budget = { value: detail.budget, field: (window: string) => workspaceBudgetField(place, detail.budget, window, now) };
  const guardrailRoute = (body: Record<string, unknown>, review: ReviewedBody, dryRun: boolean) => workspacesRequests.guardrail(workspace.id, body, review, dryRun);
  // What the organisation holds this workspace's keys to beyond its models and budget (New workspace's suggested lifetime, a policy file):
  // said at each field, changed with every workspace in view, so whoever may change it is told where.
  const holdsLimits = !soloWords && detail.access.manage && guardrailHoldsLimits(detail.guardrail);
  // Whoever may change the limits reads each where it is changed; the table of every value is for whoever may not.
  const editsLimits = soloWords ? detail.access.manage : detail.access.editRules;
  const reference = (
    <DocumentationLink slug="model-access-and-limits" anchor="limit-key-lifetime-and-rate">
      {data.words.Limits} reference
    </DocumentationLink>
  );
  // Under the keys' default: the organisation's while the workspace sets none, and the most any layer lets it be.
  const keyDefaultExtra = (own: 'guardrail' | 'rules') => (
    <>
      <InForce hints={[keyDefaultAbove(detail, data.words, place)]} />
      <InForce label="At most" hints={inForceAbove(detail.effective, data.words, place, own, 'all').keyBudgetMax} />
    </>
  );
  // A card's form is drawn afresh when what it shows changes, not when another card saves: the models are Model access's.
  const shown = (layer: PolicyLayerView) => policyChangeSnapshot({ ...layer, models: undefined });
  const budgets = JSON.stringify([detail.budget, detail.keyBudgetDefault]);
  return (
    <div className="stack">
      {detail.access.manage && <WorkspaceName key={workspace.name} workspace={workspace} onChanged={onChanged} />}
      {!editsLimits && (
        <section className="stack-tight" aria-label="In force">
          <div className="row">
            <h3 className="section-title">What {place}'s keys are held to</h3>
            {reference}
          </div>
          <EffectivePolicyTable data={data} effective={detail.effective} place={place} />
        </section>
      )}
      {modelAccess}
      {soloWords ? (
        // One person's install has no organisation above the workspace: its one card sets the workspace's limits and budgets together.
        detail.access.manage ? (
          <LayerEditor
            key={`guardrail-${shown(detail.guardrail)}-${budgets}`}
            data={data}
            title={`${place}'s limits`}
            intro={
              <>
                What {place}&apos;s keys may do and spend. Lowering a limit shows you first which keys it affects. {reference}
              </>
            }
            layer={detail.guardrail}
            budget={budget}
            keyDefault={detail.keyBudgetDefault}
            keyDefaultExtra={keyDefaultExtra('guardrail')}
            // With no card for the workspace's own rules, whatever they hold is said here too.
            inForce={inForceAbove(detail.effective, data.words, place, 'guardrail', 'others')}
            budgetCap={false}
            // The Model access card above is the one control for the guardrail's models.
            models={null}
            route={guardrailRoute}
            bodyOf={(layer, budget, keyDefault) => ({ guardrail: withModels(layer, detail.guardrail), budget: budget ?? null, keyBudgetDefault: keyDefault ?? null })}
            offerRemediation
            onSaved={onChanged}
          />
        ) : (
          <section className="card card-body stack-tight" aria-label="Limits">
            <h4 className="section-title">Limits · locked</h4>
            <p className="notice">Ask the gateway's admin to change them.</p>
          </section>
        )
      ) : (
        // The workspace's own budget is the organisation's to set, here where the workspace is; its guardrail's limits are left as they are.
        // Its keys' default is with its policies, unless the reader may not write those.
        detail.access.manage && (
          <LayerEditor
            key={`budget-${budgets}`}
            data={data}
            title="Budget"
            intro={
              <>
                What {place} may spend.{' '}
                <Link className="link-button" href={scopedHref('/spend/', workspace.id)}>
                  Spend &amp; budgets
                </Link>{' '}
                sets budgets on a person, a key or a model.
              </>
            }
            budget={budget}
            {...(detail.access.editRules ? {} : { keyDefault: detail.keyBudgetDefault, keyDefaultExtra: keyDefaultExtra('rules') })}
            models={null}
            route={guardrailRoute}
            bodyOf={(_layer, budget, keyDefault) => ({ budget: budget ?? null, ...(keyDefault === undefined ? {} : { keyBudgetDefault: keyDefault }) })}
            onSaved={onChanged}
          />
        )
      )}
      {/* Whoever may not set the budget reads it, once, where it would be set. */}
      {!detail.access.manage && detail.budget !== null && (
        <section className="card card-body stack-tight" aria-label="Budget">
          <h4 className="section-title">Budget</h4>
          <p className="notice">{workspaceBudgetNotice(place, detail.budget, now)}</p>
        </section>
      )}
      {!soloWords && editsLimits && (
        <LayerEditor
          key={`rules-${shown(detail.rules)}-${JSON.stringify(detail.keyBudgetDefault)}`}
          data={data}
          title={`${place}'s policies`}
          intro={
            <div className="stack-tight">
              <span>
                {place}&apos;s admins tighten what the organization allows here: shorter keys, lower rates, smaller key budgets. They can never loosen it. {reference}
              </span>
              {/* Each limit the organisation holds is said at its field; this says where it changes. */}
              {holdsLimits && (
                <span>
                  The organization&apos;s own limits for {place} change in{' '}
                  <Link className="link-button" href={`${scopedHref('/settings/', ALL_WORKSPACES)}#${POLICY_FILE_ANCHOR}`}>
                    Policy as a file
                  </Link>
                  , with All workspaces selected.
                </span>
              )}
            </div>
          }
          layer={detail.rules}
          keyDefault={detail.keyBudgetDefault}
          keyDefaultExtra={keyDefaultExtra('rules')}
          {...(detail.access.manage ? {} : { keyDefaultHint: 'Applies to existing and new keys. You can set one or lower it; an org Admin raises or removes it.' })}
          inForce={inForceAbove(detail.effective, data.words, place, 'rules')}
          // The workspace's admins set its keys' default themselves: a cap on it here would only repeat it.
          budgetCap={false}
          // Model access, above, is the one control for the workspace's own models: its list goes back as it is now.
          models={null}
          route={(body, review, dryRun) => workspacesRequests.rules(workspace.id, body, review, dryRun)}
          bodyOf={(layer, _budget, keyDefault) => ({ rules: withModels(layer, detail.rules), keyBudgetDefault: keyDefault ?? null })}
          offerRemediation
          onSaved={onChanged}
        />
      )}
      {showsIdpBindings(data.disclosure, detail.idpBindings) && <IdpBindings key={JSON.stringify(detail.idpBindings)} data={data} workspace={workspace} onChanged={onChanged} />}
      {detail.access.manage && <WorkspaceDangerZone data={data} workspace={workspace} onChanged={onChanged} />}
      {/* A solo reader's locked card already says whom to ask. */}
      {!soloWords && !editsLimits && um.principal.kind === 'user' && <p className="notice">Ask an org Admin or a workspace admin to change these.</p>}
    </div>
  );
}

/** The workspace's name, on one line with its Save. */
function WorkspaceName({ workspace, onChanged }: { workspace: WorkspaceView; onChanged: () => void }) {
  const { request } = useGateway();
  const action = useAction();
  const id = useId();
  const [name, setName] = useState(workspace.name);
  const spec = workspacesRequests.update(workspace.id, { name: name.trim() });
  return (
    <section className="card card-body stack-tight" aria-label="Name">
      <label className="field-label" htmlFor={`${id}-name`}>
        Name
      </label>
      <div className="row">
        <input id={`${id}-name`} className="input input-narrow" value={name} onChange={(event) => setName(event.target.value)} />
        <button
          type="button"
          className="btn btn-secondary"
          disabled={action.pending || name.trim() === '' || name.trim() === workspace.name}
          onClick={() => void action.run(() => request(spec)).then((ok) => ok && onChanged())}
        >
          Save
        </button>
        <CopyAsCurl spec={spec} />
      </div>
      <ErrorMessage error={action.error} />
    </section>
  );
}

/**
 * The switches that stop a workspace, together: pause (its keys refused until
 * it is resumed) and archive. The Default workspace pauses like any other, and
 * says why it is never archived instead of offering it.
 */
function WorkspaceDangerZone({ data, workspace, onChanged }: { data: WorkspacesData; workspace: WorkspaceView; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const action = useAction();
  const id = useId();
  const [pausing, setPausing] = useState<'reason' | 'review' | null>(null);
  const [reason, setReason] = useState('');
  const [archiving, setArchiving] = useState(false);
  const [error, setError] = useState('');
  const place = displayName(workspace, data.flags);
  // Who can still see a paused workspace: its viewers, named in the pause question.
  const users = useLoaded(um.can('users.read') ? controlRequests.users({ status: 'active', limit: 200 }) : null, parseUserList);
  const viewers = useMemo(() => membersOf(users.value?.data ?? [], workspace.id, Date.now()).filter((row) => row.role === 'viewer').map((row) => row.user.displayName), [users.value, workspace.id]);
  const paused = pausedBanner(workspace);
  return (
    <section className="danger-zone" aria-label="Pause and archive">
      {workspace.status !== 'archived' && (
        <div className="danger-row" role="group" aria-labelledby={`${id}-pause`}>
          <h4 id={`${id}-pause`}>Pause</h4>
          <div className="row-between">
            <span className="notice">{paused ?? 'Its keys stop working until you resume it. Nothing is deleted.'}</span>
            {paused === null ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setError('');
                  setPausing('reason');
                }}
              >
                Pause {place}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={action.pending}
                onClick={() => {
                  setError('');
                  void action.run(() => request(workspacesRequests.resume(workspace.id))).then((ok) => ok && onChanged());
                }}
              >
                Resume
              </button>
            )}
          </div>
        </div>
      )}
      {workspace.isDefault ? (
        <div className="danger-row" role="group" aria-labelledby={`${id}-archive`}>
          <h4 id={`${id}-archive`}>Archive</h4>
          <span className="notice">{place} can't be archived: every install has it, and keys created without a workspace land here.</span>
        </div>
      ) : (
        <div className="danger-row" role="group" aria-labelledby={`${id}-archive`}>
          <h4 id={`${id}-archive`}>Archive</h4>
          <div className="row-between">
            <span className="notice">
              {workspace.status === 'archived'
                ? `${workspace.name} is archived. Restoring it brings it back, without its people, group bindings or admin keys.`
                : `Removes ${workspace.name} from the open workspaces; it stays listed under Archived, to be restored. Revoke its keys first; people lose access and its admin keys are revoked. Its history and spend stay.`}
            </span>
            {workspace.status === 'archived' ? (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={action.pending}
                onClick={() => {
                  setError('');
                  void action.run(() => request(workspacesRequests.restore(workspace.id))).then((ok) => ok && onChanged());
                }}
              >
                Restore
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setError('');
                  setArchiving(true);
                }}
              >
                Archive…
              </button>
            )}
          </div>
        </div>
      )}
      {/* A refused review and a failed resume or restore each say so, the one never hiding the other. */}
      <ErrorMessage error={error} />
      <ErrorMessage error={action.error} />
      {pausing === 'reason' && <PauseReason place={place} reason={reason} onReason={setReason} onCancel={() => setPausing(null)} onContinue={() => setPausing('review')} />}
      {pausing === 'review' && (
        <ReviewFlow
          change={{
            title: `Pause ${place}?`,
            applyLabel: `Pause ${place}`,
            intro: (review) => pauseQuestion(place, review, viewers).body,
            preview: (review) => workspacesRequests.pause(workspace.id, reason, review, true),
            apply: (review) => workspacesRequests.pause(workspace.id, reason, review, false),
          }}
          words={data.words}
          onApplied={() => {
            setPausing(null);
            onChanged();
          }}
          onClose={(problem) => {
            setPausing(null);
            if (problem !== undefined) setError(problem);
          }}
        />
      )}
      {archiving && (
        <ReviewFlow
          change={{
            title: `Archive ${workspace.name}?`,
            applyLabel: `Archive ${workspace.name}`,
            preview: (review) => workspacesRequests.archive(workspace.id, review, true),
            apply: (review) => workspacesRequests.archive(workspace.id, review, false),
          }}
          words={data.words}
          onApplied={() => {
            setArchiving(false);
            onChanged();
          }}
          onClose={(problem) => {
            setArchiving(false);
            if (problem !== undefined) setError(problem);
          }}
        />
      )}
    </section>
  );
}

/** Why a workspace is paused, asked before the review, since the reason is part of what is reviewed. */
function PauseReason({ place, reason, onReason, onCancel, onContinue }: { place: string; reason: string; onReason: (reason: string) => void; onCancel: () => void; onContinue: () => void }) {
  return (
    <Modal
      title={`Pause ${place}`}
      subtitle="Its keys stop working until you resume it. Nothing is deleted."
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" form="pause-reason" className="btn btn-primary">
            Review the pause
          </button>
        </>
      }
    >
      <form
        id="pause-reason"
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          onContinue();
        }}
      >
        <label className="field" htmlFor="pause-reason-text">
          <span className="field-label">Why (optional)</span>
          <input id="pause-reason-text" className="input" maxLength={200} placeholder="security review" value={reason} onChange={(event) => onReason(event.target.value)} />
          <span className="field-hint">Shown to {place}'s viewers, so they know why.</span>
        </label>
      </form>
    </Modal>
  );
}

/**
 * The organisation's own layer: every workspace's keys are held to it. A solo
 * install reads it as "Key defaults & limits", with no organisation words.
 */
export function OrgPolicy({ data, onChanged }: { data: WorkspacesData; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const catalogue = useCatalogueModels();
  const policy = useLoaded(workspacesRequests.policy(), parseOrgPolicy);
  const models = useMemo(() => (catalogue ?? []).map((model) => model.id), [catalogue]);
  const soloWords = data.disclosure.soloWords;
  const manage = um.can('workspaces.manage');
  if (policy.value === null) return policy.error ? <ErrorMessage error={policy.error} retry={policy.reload} /> : <p className="notice">Loading…</p>;
  const value = policy.value;
  const empty = Object.keys(value.policy).length === 0 && value.budget === null && value.keyBudgetDefault === null;
  return (
    <div className="stack">
      {empty && <p className="notice">No limits yet: every model is allowed and keys can live forever. Most {soloWords ? 'people' : 'teams'} start with a 90-day lifetime.</p>}
      {manage ? (
        <LayerEditor
          key={`org-${value.policyRevision}-${value.budget?.limit ?? ''}-${value.lockIdpBindings}`}
          data={data}
          title={soloWords ? 'Key defaults & limits' : 'Organization policy'}
          intro={soloWords ? 'What every key may do and spend, whichever workspace it is in.' : 'Every workspace\'s keys are held to this. Workspace guardrails and policies may only tighten it.'}
          layer={value.policy}
          budget={{ value: value.budget, field: () => ({ label: soloWords ? 'Budget for everything' : 'Organization budget', hint: 'Requests stop at this amount, whichever key sends them.', windows: true }) }}
          keyDefault={value.keyBudgetDefault}
          models={models}
          route={(body, review, dryRun) => workspacesRequests.putPolicy(body, review, dryRun)}
          bodyOf={(layer, budget, keyDefault) => ({ policy: layer, budget: budget ?? null, keyBudgetDefault: keyDefault ?? null })}
          offerRemediation
          onSaved={() => {
            policy.reload();
            onChanged();
          }}
          initialExtra={soloWords ? undefined : { lockIdpBindings: value.lockIdpBindings }}
          extra={
            soloWords
              ? undefined
              : (setExtra) => (
                  <label className="choice">
                    <input type="checkbox" defaultChecked={value.lockIdpBindings} onChange={(event) => setExtra({ lockIdpBindings: event.target.checked })} />
                    Only the organisation binds identity-provider groups to workspace roles
                  </label>
                )
          }
        />
      ) : (
        <section className="card card-body stack-tight">
          <h4 className="section-title">{soloWords ? 'Key defaults & limits' : 'Organization policy'}</h4>
          <PolicySummary layer={value.policy} />
          <p className="notice">Read-only. Ask an org Admin to change it.</p>
        </section>
      )}
    </div>
  );
}

function PolicySummary({ layer }: { layer: PolicyLayerView }) {
  const parts = [
    layer.models === undefined ? 'every model' : `only ${layer.models.join(', ')}`,
    layer.maxKeyLifetimeDays === undefined ? 'keys may live forever' : `keys live at most ${layer.maxKeyLifetimeDays} days`,
    layer.keyRpmMax === undefined ? null : `at most ${layer.keyRpmMax} requests a minute per key`,
  ].filter((part): part is string => part !== null);
  return <p>{parts.join(' · ')}</p>;
}
