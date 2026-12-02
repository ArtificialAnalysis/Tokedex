import { useEffect, useId, useState } from 'react';
import { controlRequests } from '../../../src/user-management/shared.js';
import { parseWorkspaceFlags, providerScopeText, workspaceDisclosure } from '../../../src/user-management/workspaces.js';
import { useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';

/** An additional provider restriction; All always remains bounded by inherited policy. */
export function ProviderScopePicker({ value, onChange, ceiling = null }: {
  value: readonly string[] | null;
  onChange: (value: readonly string[] | null) => void;
  ceiling?: readonly string[] | null;
}) {
  const id = useId();
  const { request } = useGateway();
  const um = useRequiredUserManagement();
  const disclosure = workspaceDisclosure(parseWorkspaceFlags(um.features?.workspaces), um.tier);
  const [providers, setProviders] = useState<readonly { id: string; displayName: string }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    request(controlRequests.catalogueProviders(), abort.signal).then((raw: unknown) => {
      if (raw === null || typeof raw !== 'object' || !('data' in raw) || !Array.isArray(raw.data)) throw new Error('Provider catalogue is unavailable.');
      const entries = raw.data.map((entry: unknown) => {
        if (entry === null || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'string' || !('displayName' in entry) || typeof entry.displayName !== 'string') throw new Error('Provider catalogue is unavailable.');
        return { id: entry.id, displayName: entry.displayName };
      });
      if (!abort.signal.aborted) setProviders(entries);
    }).catch((failure: unknown) => {
      if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : 'Provider catalogue is unavailable.');
    });
    return () => abort.abort();
  }, [request]);
  const selected = value ?? [];
  const choices = [...(providers ?? []), ...selected.filter((provider) => !providers?.some((entry) => entry.id === provider)).map((provider) => ({ id: provider, displayName: `${provider} (unavailable)` }))];
  return (
    <fieldset className="field">
      <legend className="field-label">Provider access</legend>
      <label className="option-row">
        <input type="radio" name={`${id}-providers`} checked={value === null} onChange={() => onChange(null)} />
        <span>All providers<span className="field-hint">{providerScopeText(disclosure)}</span></span>
      </label>
      <label className="option-row">
        <input type="radio" name={`${id}-providers`} checked={value !== null} onChange={() => onChange([])} />
        <span>Selected providers</span>
      </label>
      {value !== null && <>
        {error !== '' ? <p className="notice">{error}</p> : providers === null ? <p className="notice">Loading providers…</p> : null}
        <div className="checkbox-list" role="group" aria-label="Selected providers">
          {choices.map((provider) => <label key={provider.id}>
            <input type="checkbox" checked={selected.includes(provider.id)} disabled={!selected.includes(provider.id) && (providers === null || (ceiling !== null && !ceiling.includes(provider.id)))} onChange={(event) => onChange(event.target.checked ? [...selected, provider.id] : selected.filter((entry) => entry !== provider.id))} />
            {provider.displayName} <span className="mono">{provider.id}</span>
          </label>)}
        </div>
        {selected.length === 0 && <span className="field-hint">Choose at least one provider.</span>}
      </>}
    </fieldset>
  );
}
