import { useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocusTrap } from '../common.js';
import { Icon } from '../nav-icon.js';

/**
 * A centred dialog for a decision: confirm, reveal, rotate, step-up. It uses
 * the drawer's focus trap, so it nests over a drawer (the drawer goes inert)
 * and hands focus back when it closes.
 */
export function Modal({
  title,
  subtitle,
  children,
  footer,
  onClose,
  wide = false,
  closeLabel = 'Close dialog',
  role = 'dialog',
  initialFocus,
}: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Escape, the backdrop and the close button all come here; a caller may refuse. */
  onClose: () => void;
  wide?: boolean;
  closeLabel?: string;
  role?: 'dialog' | 'alertdialog';
  /** Selector for the control to focus when this dialog opens. */
  initialFocus?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useDialogFocusTrap(ref, onClose, initialFocus);
  if (typeof document === 'undefined') return null;
  const root = document.getElementById('app-root') ?? document.body;
  return createPortal(
    <div className="modal-layer">
      <div className="drawer-backdrop" onClick={onClose} />
      <div ref={ref} className={`modal ${wide ? 'modal-wide' : ''}`} role={role} aria-modal="true" aria-labelledby={`${id}-title`}>
        <header className="modal-head">
          <div>
            <h3 id={`${id}-title`}>{title}</h3>
            {subtitle !== undefined && <p>{subtitle}</p>}
          </div>
          <button type="button" className="btn btn-ghost drawer-close" aria-label={closeLabel} onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer !== undefined && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>,
    root,
  );
}
