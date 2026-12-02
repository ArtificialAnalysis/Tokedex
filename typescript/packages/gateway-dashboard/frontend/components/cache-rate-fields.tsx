/** @jsxRuntime automatic @jsxImportSource react */
// The prompt-cache rates a price may carry beside input and output: a cache
// read, a cache write, and an hour-long cache write. Each is optional; one
// left blank is charged at the rate the price falls back to. Every form that
// sets a price shows the same three, uncontrolled (by name, read from the form
// on submit) or controlled (by value, for a form that checks as you type).
import type { CacheRate } from '../../src/user-management/shared.js';
import { Field } from './common.js';

const RATES: readonly { readonly rate: CacheRate; readonly label: string; readonly hint: string }[] = [
  { rate: 'cachedInput', label: 'Cache read', hint: 'Cached input: input read from the provider\'s prompt cache. Blank charges it at the input rate.' },
  { rate: 'cacheWrite', label: 'Cache write', hint: 'Input written to the prompt cache, where the provider charges more for it. Blank charges it at the input rate.' },
  { rate: 'cacheWriteLong', label: 'Cache write, 1 hour', hint: 'A cache write kept for an hour, where the provider prices it apart. Blank charges it at the cache write rate.' },
];

/** The form field name a rate is read from in an uncontrolled form. */
export function cacheRateFieldName(rate: CacheRate): string {
  return `price-${rate}`;
}

export function CacheRateFields({ unit, defaults, values, onChange, invalid }: {
  /** What follows each label, as the form's own rate labels say it: "($ per 1M tokens)" or "USD per million tokens". */
  unit: string;
  /** An uncontrolled form's starting values. */
  defaults?: Partial<Record<CacheRate, string>> | undefined;
  /** A controlled form's values, with `onChange`. */
  values?: Readonly<Record<CacheRate, string>>;
  onChange?: (rate: CacheRate, value: string) => void;
  invalid?: (rate: CacheRate) => boolean;
}) {
  return (
    <fieldset className="field">
      <legend className="field-label">Prompt caching (optional)</legend>
      {RATES.map(({ rate, label, hint }) => (
        <Field key={rate} label={`${label} ${unit}`} hint={hint}>
          {values === undefined ? (
            <input className="input" name={cacheRateFieldName(rate)} inputMode="decimal" defaultValue={defaults?.[rate]} />
          ) : (
            <input className="input" inputMode="decimal" value={values[rate]} onChange={(event) => onChange?.(rate, event.target.value)} aria-invalid={invalid?.(rate) === true} />
          )}
        </Field>
      ))}
    </fieldset>
  );
}
