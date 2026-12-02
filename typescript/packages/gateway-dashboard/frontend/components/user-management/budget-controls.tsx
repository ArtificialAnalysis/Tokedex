// What a key's and a person's drawers share for their own budgets: changing
// one budget's limit in place, and adding a budget in a window the target has
// none in. Each drawer keeps its own summary line and wording.

import { useId, useState, type ReactNode } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import { addBudgetWindow, budgetAdjective, controlRequests, type BudgetTargetDraft } from '../../../src/user-management/shared.js';
import type { BudgetView, BudgetWindow } from '../../../src/user-management/shared-dto.js';
import { usdInput } from '../../../src/user-management/workspaces.js';
import { BudgetAmountInput, BudgetField } from './budget-field.js';
import { CopyAsCurl } from './copy-as-curl.js';

/**
 * Change, the budget's other actions, and Remove; Change opens a form for a
 * new limit in their place, which Save, Cancel or Escape closes.
 */
export function BudgetLimitControls({ budget, current, pending, write, note, actions, onRemove }: {
  budget: BudgetView;
  /** The limit now, as the gateway gave it. */
  current: string;
  pending: boolean;
  write: (spec: RequestSpec) => Promise<boolean>;
  /** What a new limit would mean, shown under it; null for nothing to say. */
  note?: (next: string) => string | null;
  /** Actions between Change and Remove. */
  actions?: ReactNode;
  onRemove: () => void;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState('');
  const next = usdInput(typed);
  const saveable = !pending && next !== null && Number(next) !== Number(current);
  const said = next === null || note === undefined ? null : note(next);
  if (!editing) {
    return (
      <span className="row">
        <button
          type="button"
          className="link-button"
          disabled={pending}
          onClick={() => {
            setTyped(String(Number(current)));
            setEditing(true);
          }}
        >
          Change
        </button>
        {actions}
        <button type="button" className="link-button" disabled={pending} onClick={onRemove}>
          Remove
        </button>
      </span>
    );
  }
  return (
    <form
      className="field"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saveable || next === null) return;
        void write(controlRequests.updateBudget(budget.id, next)).then((done) => done && setEditing(false));
      }}
    >
      <label className="field-label" htmlFor={`${id}-limit`}>
        New {budgetAdjective(budget.window)} limit (USD)
      </label>
      <BudgetAmountInput
        id={`${id}-limit`}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          // Escape here cancels the edit rather than closing the drawer.
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          setEditing(false);
        }}
      />
      {typed.trim() !== '' && next === null && <span className="form-error">A dollar amount such as 50 or 12.50.</span>}
      {said !== null && <span className="field-hint">{said}</span>}
      <span className="row">
        <button type="submit" className="btn btn-secondary" disabled={!saveable}>
          Save
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => setEditing(false)}>
          Cancel
        </button>
        <CopyAsCurl spec={next === null ? null : controlRequests.updateBudget(budget.id, next)} />
      </span>
    </form>
  );
}

/** A budget for `target` in a window it has none in; nothing once every window has one. */
export function AddBudgetForm({ target, free, pending, write, hint }: {
  target: BudgetTargetDraft;
  free: readonly BudgetWindow[];
  pending: boolean;
  write: (spec: RequestSpec) => Promise<boolean>;
  /** What a budget in this window does, under the field. */
  hint: (window: BudgetWindow) => string;
}) {
  const [chosen, setChosen] = useState<BudgetWindow | null>(null);
  const [amount, setAmount] = useState('');
  const window = addBudgetWindow(free, chosen);
  if (window === null) return null;
  const limit = usdInput(amount);
  const spec = limit === null ? null : controlRequests.createBudget(target, window, limit);
  return (
    <form
      className="stack-tight"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || spec === null) return;
        void write(spec).then((done) => done && setAmount(''));
      }}
    >
      <BudgetField
        label="Add a budget"
        hint={hint(window)}
        amount={amount}
        window={window}
        windows={free}
        onAmount={setAmount}
        onWindow={(value) => setChosen(free.find((entry) => entry === value) ?? null)}
      />
      <span className="row">
        <button type="submit" className="btn btn-secondary" disabled={pending || spec === null}>
          Save
        </button>
        <CopyAsCurl spec={spec} />
      </span>
    </form>
  );
}
