// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// A budget's amount and window, as a policy layer and a key's drawer ask for
// one.

import { useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { usdInput } from '../../../src/user-management/workspaces.js';

const WINDOWS: readonly (readonly [string, string])[] = [
  ['day', 'a day'],
  ['week', 'a week'],
  ['month', 'a month'],
  ['total', 'in total'],
];

/** A dollar amount with a persistent currency prefix, separate from its editable value. */
export function BudgetAmountInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'inputMode'>) {
  return (
    <span className="budget-amount">
      <span className="budget-currency" aria-hidden="true">$</span>
      <input {...props} className="input" inputMode="decimal" />
    </span>
  );
}

/**
 * A budget field: an amount and its window, empty meaning none. `windows`
 * offers all four (the default), none, or only those listed, in this order;
 * `extra` is said under the amount, before the hint.
 */
export function BudgetField({ label, hint, amount, window, onAmount, onWindow, windows = true, extra }: { label: string; hint?: string; amount: string; window: string; onAmount: (value: string) => void; onWindow: (value: string) => void; windows?: boolean | readonly string[]; extra?: ReactNode }) {
  const id = useId();
  const offered = windows === true ? WINDOWS : windows === false ? [] : WINDOWS.filter(([value]) => windows.includes(value));
  return (
    <div className="field">
      <label className="field-label" htmlFor={`${id}-amount`}>
        {label} (USD)
      </label>
      <span className="row budget-pair">
        <BudgetAmountInput id={`${id}-amount`} placeholder="No budget" value={amount} onChange={(event) => onAmount(event.target.value)} />
        {offered.length > 0 && (
          <select className="input input-narrow" aria-label={`${label}: window`} value={window} onChange={(event) => onWindow(event.target.value)}>
            {offered.map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        )}
      </span>
      {extra}
      {hint !== undefined && <span className="field-hint">{hint}</span>}
      {amount.trim() !== '' && usdInput(amount) === null && <span className="form-error">A dollar amount such as 50 or 12.50.</span>}
    </div>
  );
}
