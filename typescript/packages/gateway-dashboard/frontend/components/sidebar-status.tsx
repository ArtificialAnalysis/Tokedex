/** @jsxRuntime automatic @jsxImportSource react */

export const SESSION_STATUS = {
  'signed-in': { label: 'Signed in', tone: 'ok' },
  'signing-out': { label: 'Signing out…', tone: 'pending' },
  expired: { label: 'Session expired', tone: 'warn' },
  rejected: { label: 'Key rejected', tone: 'warn' },
} as const;

export type SessionStatus = keyof typeof SESSION_STATUS;

export function SidebarStatus({ state, textId }: { state: SessionStatus; textId?: string }) {
  const { label, tone } = SESSION_STATUS[state];
  return (
    <div className="sb-status" role="status" aria-label="Session status" title={label}>
      <span className={`sb-status-dot ${tone}`} aria-hidden="true" />
      <span id={textId} className="sb-status-text">{label}</span>
    </div>
  );
}
