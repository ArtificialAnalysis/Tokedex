// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Copy text to the clipboard. The async Clipboard API needs a secure context
 * (https or loopback); elsewhere a hidden textarea and `execCommand` do it.
 * The textarea is removed at once, so a secret never stays in the page, and
 * the focus and the selection it took go back where they were.
 */
export async function copyText(text: string, secret = false): Promise<boolean> {
  try {
    if (navigator.clipboard !== undefined && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    if (secret) return false;
    // Fall through to the selection copy.
  }
  const focused = document.activeElement as HTMLElement | null;
  const selection = document.getSelection();
  const { anchorNode = null, anchorOffset = 0, focusNode = null, focusOffset = 0 } = selection ?? {};
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.className = 'sr-only';
  document.body.appendChild(area);
  let copied = false;
  try {
    area.select();
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    area.remove();
    if (anchorNode && focusNode) selection?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    // Last: a text field puts back its own selection when it takes the focus.
    focused?.focus({ preventScroll: true });
  }
  return copied;
}

/** A Copy button that says so, in words a screen reader hears too. */
export function CopyButton({
  text,
  secret = false,
  label = 'Copy',
  className = 'btn btn-secondary',
  onCopied,
  onCopyFailed,
  successMessage = 'Copied',
  describedBy,
  failureAction,
}: {
  text: string;
  secret?: boolean;
  label?: ReactNode;
  className?: string;
  onCopied?: () => void;
  onCopyFailed?: () => void;
  successMessage?: string;
  describedBy?: string;
  /** An explicit recovery action; copying a secret must never reveal it automatically. */
  failureAction?: ReactNode;
}) {
  const [status, setStatus] = useState<'' | 'copied' | 'failed'>('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <span className="copy-control">
      <button
        type="button"
        className={className}
        aria-describedby={describedBy}
        onClick={() => {
          void copyText(text, secret).then((copied) => {
            setStatus(copied ? 'copied' : 'failed');
            if (copied) onCopied?.();
            else onCopyFailed?.();
            if (timer.current) clearTimeout(timer.current);
            timer.current = copied ? setTimeout(() => setStatus(''), 2500) : null;
          });
        }}
      >
        {label}
      </button>
      <span className={`copy-status${status === 'copied' ? ' copy-status-success' : status === 'failed' ? ' copy-status-error' : ''}`} role="status" aria-live="polite">
        {status === 'copied' ? successMessage : status === 'failed' ? <>Couldn’t copy. {failureAction}</> : ''}
      </span>
    </span>
  );
}
