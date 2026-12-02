/** @jsxRuntime automatic @jsxImportSource react */
import { useId, useMemo, useState } from 'react';
import type { CatalogueModelView } from '../../../src/user-management/shared-dto.js';

/**
 * Which models a key may call: no additional restriction, or a list someone
 * chooses. Custom models still need an explicit key or inherited policy list.
 * A ceiling (a policy's allow-list) disables the unrestricted choice and what
 * it does not allow; a model no longer in the catalogue stays removable.
 */
export function ModelScopePicker({
  models,
  value,
  onChange,
  ceiling = null,
  label = 'Models this key can call',
}: {
  models: readonly CatalogueModelView[] | null;
  /** Null: no additional key restriction; custom models still need an explicit policy list. */
  value: readonly string[] | null;
  onChange: (value: readonly string[] | null) => void;
  ceiling?: readonly string[] | null;
  label?: string;
}) {
  const id = useId();
  const [search, setSearch] = useState('');
  const known = useMemo(() => new Set((models ?? []).map((model) => model.id)), [models]);
  const visible = (models ?? []).filter((model) => model.id.toLowerCase().includes(search.trim().toLowerCase()));
  const selected = value ?? [];
  const unavailable = selected.filter((model) => models !== null && !known.has(model));
  const allowed = (model: string) => ceiling === null || ceiling.includes(model);
  const toggle = (model: string, on: boolean) => onChange(on ? [...selected, model] : selected.filter((entry) => entry !== model));
  return (
    <fieldset className="field">
      <legend className="field-label">{label}</legend>
      <label className="option-row">
        <input type="radio" name={`${id}-mode`} checked={value === null} disabled={ceiling !== null} onChange={() => onChange(null)} />
        <span>
          All permitted models
          <span className="field-hint">Includes reviewed models added later, within access limits. Custom models must be selected on this key or included in an inherited model list.</span>
        </span>
      </label>
      <label className="option-row">
        <input type="radio" name={`${id}-mode`} checked={value !== null} onChange={() => onChange(selected)} />
        <span>
          Only the models I choose
          <span className="field-hint">The key is refused for anything else.</span>
        </span>
      </label>
      {value !== null && (
        <>
          <input className="input" type="search" placeholder="Filter models" aria-label="Filter models" value={search} onChange={(event) => setSearch(event.target.value)} />
          {models === null ? (
            <p className="notice">Loading models…</p>
          ) : models.length === 0 ? (
            <p className="notice">This gateway has no models yet.</p>
          ) : (
            <div className="checkbox-list" role="group" aria-label={label}>
              {visible.map((model) => (
                <label key={model.id} title={allowed(model.id) ? undefined : 'Not allowed here'}>
                  <input type="checkbox" checked={selected.includes(model.id)} disabled={!allowed(model.id)} onChange={(event) => toggle(model.id, event.target.checked)} />
                  <span className="mono">{model.id}</span>
                </label>
              ))}
              {visible.length === 0 && <span className="notice">No model matches.</span>}
            </div>
          )}
          {unavailable.length > 0 && (
            <div className="row" aria-label="Models no longer in this gateway">
              {unavailable.map((model) => (
                <span className="chip chip-neutral" key={model}>
                  <span className="unavailable">{model}</span> unavailable
                  <button type="button" className="link-button" aria-label={`Remove ${model}`} onClick={() => toggle(model, false)}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <span className="field-hint" aria-live="polite">
            {selected.length === 0 ? 'Choose at least one model.' : `${selected.length} model${selected.length === 1 ? '' : 's'} chosen.`}
          </span>
        </>
      )}
    </fieldset>
  );
}
