import type { ReactNode } from 'react';

/**
 * An empty list that says what to do next. With `quickstart`, it also shows
 * the thirty-second path from nothing to a first model call, so an empty
 * page is never a dead end.
 */
export function EmptyState({ title, children, action, quickstart = false }: { title: string; children?: ReactNode; action?: ReactNode; quickstart?: boolean }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <div className="empty">
      <h4>{title}</h4>
      {children !== undefined && <p>{children}</p>}
      {action !== undefined && <div className="empty-actions">{action}</div>}
      {quickstart && (
        <div className="quickstart">
          <strong className="notice">From here to a first call in thirty seconds</strong>
          <ol>
            <li>Create a key, and copy it when it is shown.</li>
            <li>
              In a terminal: <code>export TOKEDEX_API_KEY=…</code> with the key you copied.
            </li>
            <li>
              Call a model: <code>{`curl ${origin}/v1/chat/completions -H "Authorization: Bearer $TOKEDEX_API_KEY" -H "Content-Type: application/json" -d '{"model": "…", "messages": [{"role": "user", "content": "Hello"}]}'`}</code>
            </li>
          </ol>
        </div>
      )}
    </div>
  );
}
