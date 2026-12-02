// "New workspace": a workspace with its models, monthly budget, key
// lifetime and a first key for its app, from one form in one commit.
// Everyone picks what it is for, each purpose prefilling what it usually
// needs (a Sandbox: cheap models, 7-day keys and $20 a month) without being
// stored as a noun of its own. A Sandbox's cheap models are the ones the
// price list prices low wherever they are served; without one, none is
// ticked and the reader chooses, never every model.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { controlRequests, parseMintedKey, parsePricing } from '../../../../src/user-management/shared.js';
import type { MintedKeyView } from '../../../../src/user-management/shared-dto.js';
import {
  DEFAULT_PURPOSE,
  PURPOSE_PRESETS,
  budgetResetText,
  newWorkspaceBody,
  newWorkspaceProblems,
  parseCreatedWorkspace,
  sandboxModelsStart,
  usdInput,
  workspacesRequests,
  type NewWorkspaceForm,
  type WorkspacePurpose,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field } from '../../common.js';
import { useGateway } from '../../gateway.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { BudgetAmountInput } from '../budget-field.js';
import { useCatalogueModels, useRequiredUserManagement } from '../features.js';
import { useLoaded } from '../use-loaded.js';

export function NewWorkspaceDrawer({ onClose, onCreated }: { onClose: () => void; onCreated: (workspace: WorkspaceView, firstKey: MintedKeyView | null) => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const catalogue = useCatalogueModels();
  const [purpose, setPurpose] = useState<WorkspacePurpose>(DEFAULT_PURPOSE);
  const preset = PURPOSE_PRESETS.find((entry) => entry.purpose === purpose)!;
  const [name, setName] = useState('');
  const [models, setModels] = useState<readonly string[] | null>(null);
  const [monthlyBudget, setMonthlyBudget] = useState('');
  const [maxKeyLifetimeDays, setMaxKeyLifetimeDays] = useState('');
  const [firstKey, setFirstKey] = useState(true);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  // Problems show once Create is pressed, so an untouched form is not a wall of red.
  const [tried, setTried] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  // Whether the reader chose the models themselves since the purpose was picked: a late read must not undo it.
  const edited = useRef(false);
  const ids = useMemo(() => (catalogue ?? []).map((model) => model.id), [catalogue]);

  // A Sandbox's cheap models come from the price list, which is read only for one and only by whoever may read it install-wide.
  const readsPricing = um.canInstallWide('pricing.read');
  const pricing = useLoaded(preset.cheapModels && readsPricing ? controlRequests.pricing() : null, parsePricing);
  const pricingSettled = !readsPricing || pricing.value !== null || pricing.failed;
  const sandbox = useMemo(() => sandboxModelsStart(ids, readsPricing ? pricing.value : null, pricing.failed), [ids, readsPricing, pricing.value, pricing.failed]);

  useEffect(() => {
    edited.current = false;
    setMonthlyBudget(preset.monthlyBudget);
    setMaxKeyLifetimeDays(preset.maxKeyLifetimeDays);
    setFirstKey(preset.firstKey);
  }, [purpose]);

  useEffect(() => {
    if (edited.current) return;
    setModels(preset.cheapModels ? sandbox.models : null);
  }, [purpose, sandbox]);

  const chooseModels = (next: readonly string[] | null) => {
    edited.current = true;
    setModels(next);
  };
  const sandboxNote = preset.cheapModels && pricingSettled && catalogue !== null && models !== null ? sandbox.note : null;

  const form: NewWorkspaceForm = { name, purpose, models, monthlyBudget, maxKeyLifetimeDays };
  const problems = newWorkspaceProblems(form);
  const spec = Object.keys(problems).length === 0 ? workspacesRequests.create(newWorkspaceBody(form)) : null;
  const shown = name.trim() || 'it';
  const budget = usdInput(monthlyBudget);

  async function create() {
    if (pending) return;
    if (spec === null) {
      setTried(true);
      if (problems['name'] !== undefined) nameField.current?.focus();
      return;
    }
    setPending(true);
    setError('');
    try {
      const created = parseCreatedWorkspace(await um.withStepUp(() => request(spec)));
      let minted: MintedKeyView | null = null;
      if (firstKey && created.firstKey !== null) {
        try {
          minted = parseMintedKey(await request(workspacesRequests.mintFirstKey(created.firstKey)));
        } catch (e) {
          // The workspace exists; only its first key failed. Say so where it will be read.
          setError(`${created.workspace.name} was created, but its first key was not: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      onCreated(created.workspace, minted);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Drawer
      title="New workspace"
      subtitle={preset.description}
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={pending} onClick={() => void create()}>
            {pending ? 'Creating…' : 'Create workspace'}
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
          <legend className="field-label">What it is for</legend>
          {PURPOSE_PRESETS.map((entry) => (
            <label className="option-row" key={entry.purpose}>
              <input type="radio" name={`${id}-purpose`} checked={purpose === entry.purpose} onChange={() => setPurpose(entry.purpose)} />
              <span>
                {entry.label}
                <span className="field-hint">{entry.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-name`}>Name</label>
          <input ref={nameField} id={`${id}-name`} className="input" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} placeholder="e.g. Atlas" aria-invalid={tried && problems['name'] !== undefined} aria-describedby={tried && problems['name'] !== undefined ? `${id}-name-error` : undefined} />
          {tried && problems['name'] !== undefined && <span id={`${id}-name-error`} className="form-error">Give the workspace a name.</span>}
        </div>
        <fieldset className="field">
          <legend className="field-label">Models {shown} can call</legend>
          <label className="option-row">
            <input type="radio" name={`${id}-models`} checked={models === null} onChange={() => chooseModels(null)} />
            <span>Every model</span>
          </label>
          <label className="option-row">
            <input type="radio" name={`${id}-models`} checked={models !== null} onChange={() => chooseModels([])} />
            <span>Only the models I choose</span>
          </label>
          {models !== null && (
            <div className="checkbox-list" role="group" aria-label="Models" aria-describedby={sandboxNote === null ? undefined : `${id}-sandbox-note`}>
              {ids.map((model) => (
                <label key={model}>
                  <input type="checkbox" checked={models.includes(model)} onChange={(event) => chooseModels(event.target.checked ? [...models, model] : models.filter((entry) => entry !== model))} />
                  <span className="mono">{model}</span>
                </label>
              ))}
            </div>
          )}
          {sandboxNote !== null && <span id={`${id}-sandbox-note`} className="field-hint">{sandboxNote}</span>}
          {/* The note already asks for a choice; the problem shows beside it once Create is pressed. */}
          {problems['models'] !== undefined && models !== null && (tried || sandboxNote === null) && <span className={tried ? 'form-error' : 'field-hint'}>{problems['models']}</span>}
        </fieldset>
        <Field label="Monthly budget (USD, optional)">
          <BudgetAmountInput value={monthlyBudget} onChange={(event) => setMonthlyBudget(event.target.value)} placeholder="No budget" />
        </Field>
        <span className="field-hint" aria-live="polite">
          {budget === null
            ? 'Without a budget, nothing stops its spend.'
            : `Requests stop at $${budget} this month; running requests finish. ${budgetResetText('month', Date.now())}`}
        </span>
        {problems['monthlyBudget'] !== undefined && <span className="form-error">{problems['monthlyBudget']}</span>}
        <Field label="Longest a key lives (days, optional)">
          <input className="input input-narrow" inputMode="numeric" value={maxKeyLifetimeDays} onChange={(event) => setMaxKeyLifetimeDays(event.target.value)} placeholder="No limit" />
        </Field>
        {problems['maxKeyLifetimeDays'] !== undefined && <span className="form-error">{problems['maxKeyLifetimeDays']}</span>}
        <label className="choice">
          <input type="checkbox" checked={firstKey} onChange={(event) => setFirstKey(event.target.checked)} />
          Create a key for {name.trim() === '' ? 'its' : `${name.trim()}'s`} app
        </label>
        {firstKey && <span className="field-hint">A key that keeps working when people leave, 600 requests a minute, shown once when it is created.</span>}
        <ErrorMessage error={error} />
      </form>
    </Drawer>
  );
}
