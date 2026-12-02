import { useId, useRef, useState, type ReactNode } from 'react';
import { Modal } from './modal.js';

/**
 * A decision that cannot be undone. With `typeToConfirm`, the action stays
 * disabled until the exact phrase is typed, so a mis-click never revokes or
 * offboards anything. `onConfirm` may throw: its message is shown, and the
 * dialog stays open for another try.
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  typeToConfirm,
  danger = true,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  typeToConfirm?: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const id = useId();
  const matches = typeToConfirm === undefined || typed === typeToConfirm;
  async function confirm() {
    if (busy.current || !matches) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <Modal
      title={title}
      role="alertdialog"
      onClose={() => {
        if (!pending) onClose();
      }}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={pending}>
            Cancel
          </button>
          <button type="button" className={danger ? 'btn btn-danger' : 'btn btn-primary'} disabled={!matches || pending} onClick={() => void confirm()}>
            {pending ? 'Working…' : confirmLabel}
          </button>
        </>
      }
    >
      <div className="notice">{body}</div>
      {typeToConfirm !== undefined && (
        <label className="field" htmlFor={`${id}-confirm`}>
          <span className="field-label">
            Type <strong className="mono">{typeToConfirm}</strong> to confirm
          </span>
          <input
            id={`${id}-confirm`}
            className="input mono"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void confirm();
              }
            }}
          />
        </label>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
