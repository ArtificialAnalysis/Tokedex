import { useEffect, useId, useMemo, useState } from 'react';
import {
  customExpiry,
  expiryPresets,
  formatLocal,
  formatUtc,
  type ExpiresInPreset,
  type ExpiryChoice,
} from '../../../src/user-management/shared.js';

/** The longest preset a cap leaves, so a disallowed start never silently becomes a day. */
export function longestAllowed(presets: readonly { readonly id: ExpiresInPreset | 'custom'; readonly disabled?: boolean }[]): ExpiresInPreset | undefined {
  const allowed = presets.filter((preset): preset is { readonly id: ExpiresInPreset; readonly disabled?: boolean } => !preset.disabled && preset.id !== 'custom');
  return allowed[allowed.length - 1]?.id;
}

/**
 * When a new key stops working. Presets from a day to a year, a custom date,
 * or never (with a warning). A policy's maximum lifetime disables what it
 * does not allow. The end is shown in UTC, as the gateway keeps it, and in
 * the reader's own time beside it.
 */
export function ExpiryPicker({
  onChange,
  maxLifetimeDays = null,
  initial,
  label = 'Expires',
  allowNever = true,
}: {
  /** Null while a custom date is not a valid one. */
  onChange: (choice: ExpiryChoice | null) => void;
  maxLifetimeDays?: number | null;
  /** Where it starts; when a lifetime cap disallows it, the longest allowed instead. */
  initial: ExpiresInPreset;
  label?: string;
  allowNever?: boolean;
}) {
  const id = useId();
  const [now] = useState(() => Date.now());
  const presets = useMemo(() => expiryPresets(now, maxLifetimeDays).filter((preset) => allowNever || preset.id !== 'never'), [now, maxLifetimeDays, allowNever]);
  const firstAllowed = presets.find((preset) => preset.id === initial && !preset.disabled)?.id ?? longestAllowed(presets) ?? 'custom';
  const [selected, setSelected] = useState<ExpiresInPreset | 'custom'>(firstAllowed);
  const [custom, setCustom] = useState('');
  const customResult = selected === 'custom' ? customExpiry(custom, now, maxLifetimeDays) : null;
  useEffect(() => {
    if (selected !== 'custom') onChange({ expiresIn: selected });
    else onChange(customResult?.ok === true ? customResult.choice : null);
  }, [selected, custom]);
  const chosen = presets.find((preset) => preset.id === selected);
  const endsAt = selected === 'custom' ? (customResult?.ok === true && 'expiresAt' in customResult.choice ? customResult.choice.expiresAt : null) : chosen?.endsAt ?? null;
  return (
    <fieldset className="field">
      <legend className="field-label">{label}</legend>
      <div className="choice-list" role="radiogroup" aria-label={label}>
        {presets.map((preset) => (
          <label className="choice" key={preset.id}>
            <input type="radio" name={`${id}-expiry`} value={preset.id} checked={selected === preset.id} disabled={preset.disabled} onChange={() => setSelected(preset.id)} />
            {preset.label}
          </label>
        ))}
      </div>
      {selected === 'custom' && (
        <label className="field" htmlFor={`${id}-custom`}>
          <span className="field-label">Custom date and time (your local time)</span>
          <input id={`${id}-custom`} className="input" type="datetime-local" value={custom} onChange={(event) => setCustom(event.target.value)} />
        </label>
      )}
      <span className="field-hint" aria-live="polite">
        {selected === 'never'
          ? chosen?.warning
          : customResult?.ok === false
            ? customResult.message
            : endsAt !== null
              ? `Ends ${formatUtc(endsAt)} (${formatLocal(endsAt)})`
              : ''}
      </span>
      {maxLifetimeDays !== null && <span className="field-hint">Keys here expire within {maxLifetimeDays} days.</span>}
    </fieldset>
  );
}
