/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect } from 'react';
import { MAX_COMPILED_TOGGLE_CHANGES } from '../../src/client.js';

export type ModelToggleSavePhase = 'dirty' | 'saving' | 'refreshing' | 'save-error' | 'refresh-error';

/** Protect normal in-app navigation and document exit while edits are still unsaved. */
export function useModelToggleNavigationGuard(unsaved: boolean): void {
  useEffect(() => {
    if (!unsaved) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const navigate = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
      const destination = new URL(link.href, window.location.href);
      // Full-document exits have beforeunload; hash-only links stay on this page.
      if (destination.origin !== window.location.origin || (destination.pathname === window.location.pathname && destination.search === window.location.search)) return;
      if (!window.confirm('Discard unsaved model changes and leave this page?')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', navigate, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', navigate, true);
    };
  }, [unsaved]);
}

export function ModelToggleSaveBar({ count, phase, error, changes = [], onSave, onDiscard, onRefresh }: {
  count: number;
  phase: ModelToggleSavePhase;
  error: string;
  changes?: readonly string[];
  onSave: () => void;
  onDiscard: () => void;
  onRefresh: () => void;
}) {
  const pending = phase === 'saving' || phase === 'refreshing';
  const saved = phase === 'refreshing' || phase === 'refresh-error';
  const tooMany = count > MAX_COMPILED_TOGGLE_CHANGES;
  return (
    <aside className="models-save-bar" aria-label="Model changes" aria-busy={pending}>
      <div className="models-save-summary">
        <div role="status">
          <strong>{saved ? 'Changes saved' : 'Unsaved changes'}</strong>
          <span>{phase === 'saving' ? 'Saving…' : phase === 'refreshing' ? 'Refreshing…' : saved ? 'Refresh to load the saved settings.' : `${count} ${count === 1 ? 'row' : 'rows'} changed. Save or discard before refreshing or making other edits.`}</span>
        </div>
        {!saved && changes.length > 0 && (
          <details className="models-change-details">
            <summary>Review changed models and API formats</summary>
            <ul>{changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
          </details>
        )}
        {(error || tooMany) && <p className="models-save-error" role="alert">{error || `Save up to ${MAX_COMPILED_TOGGLE_CHANGES} rows at a time. Undo some changes before saving.`}</p>}
      </div>
      <div className="models-save-actions">
        {phase === 'refresh-error' ? (
          <button className="btn btn-primary" onClick={onRefresh}>Refresh</button>
        ) : (
          <>
            {!saved && <button className="btn btn-secondary" disabled={pending} onClick={onDiscard}>Discard changes</button>}
            <button className="btn btn-primary" disabled={pending || tooMany} onClick={onSave}>{phase === 'saving' ? 'Saving…' : phase === 'refreshing' ? 'Refreshing…' : 'Save changes'}</button>
          </>
        )}
      </div>
    </aside>
  );
}
