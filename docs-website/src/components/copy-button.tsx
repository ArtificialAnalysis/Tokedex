"use client";

import { useCallback, useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * Minimal, reusable clipboard button. Reuses the dark `.code-copy` chrome (mono,
 * uppercase, dim → white on hover) so it drops into any dark code panel. Extracted
 * as a standalone island rather than lifting the copy logic out of CodeTabs /
 * CopyMarkdownButton (both shared, both more than a copy button).
 */
export function CopyButton({
  text,
  className = "",
  label = "Copy",
  copiedLabel = "Copied",
  ariaLabel,
}: {
  text: string;
  className?: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }, [text]);

  return (
    <button
      type="button"
      className={`code-copy ${className}`.trim()}
      onClick={copy}
      aria-label={ariaLabel ?? (copied ? copiedLabel : "Copy to clipboard")}
    >
      {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      <span aria-live="polite">{copied ? copiedLabel : label}</span>
    </button>
  );
}
