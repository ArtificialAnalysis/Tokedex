"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy, ExternalLink, FileText, Sparkles } from "lucide-react";
import { CANONICAL_URL } from "@/lib/nav";

/**
 * Split "Copy page" control on the light editorial canvas (DESIGN.md §5.13):
 * the main button copies the page's raw Markdown ("Copy page" → "Copied ✓"); the
 * caret opens a menu — Copy page as Markdown · View raw .md · (divider) · Open in
 * Claude · Open in ChatGPT. The AI links carry a prompt referencing the page's
 * absolute .md URL. Ghost treatment (sans, quiet by color, ink + hairline on
 * hover); fully keyboard-accessible (menu button pattern).
 */
export function CopyMarkdownButton({
  markdown,
  path,
  title,
}: {
  markdown: string;
  /** Route href of this page (e.g. "/gateway", "/concepts/x", "/"). */
  path: string;
  title: string;
}) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const rawPath = path === "/" ? "/index.md" : `${path}.md`;
  const rawUrl = `${CANONICAL_URL}${rawPath}`;
  const prompt = `Read ${rawUrl} — the Markdown for the "${title}" page of the Tokedex docs — and help me with it.`;
  const claudeUrl = `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;
  const chatgptUrl = `https://chatgpt.com/?q=${encodeURIComponent(prompt)}`;

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }, [markdown]);

  const close = useCallback((refocus = false) => {
    setOpen(false);
    if (refocus) caretRef.current?.focus();
  }, []);

  // Close on outside pointer + Escape; focus the first item when the menu opens.
  useEffect(() => {
    if (!open) return;
    function onPointer(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  // Roving focus within the menu.
  function onMenuKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = 0;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowDown") next = i < 0 ? 0 : (i + 1) % items.length;
    else next = i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
    items[next].focus();
  }

  function onCaretKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setOpen(true);
    }
  }

  return (
    <div className="copy-md-split" ref={rootRef}>
      <button
        type="button"
        className={`copy-md copy-md-main ${copied ? "is-copied" : ""}`}
        onClick={copy}
        aria-label="Copy this page as Markdown"
      >
        {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
        <span aria-live="polite">{copied ? "Copied" : "Copy page"}</span>
      </button>
      <button
        type="button"
        className="copy-md copy-md-caret"
        ref={caretRef}
        aria-label="Page actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onCaretKeyDown}
      >
        <ChevronDown size={14} aria-hidden />
      </button>

      {open ? (
        <div className="copy-md-menu" role="menu" aria-label="Page actions" ref={menuRef} onKeyDown={onMenuKeyDown}>
          <button
            type="button"
            role="menuitem"
            className="copy-md-item"
            onClick={() => {
              copy();
              close(true);
            }}
          >
            <Copy size={14} aria-hidden />
            Copy page as Markdown
          </button>
          <a
            role="menuitem"
            className="copy-md-item"
            href={rawPath}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => close()}
          >
            <FileText size={14} aria-hidden />
            View raw .md
          </a>
          <div className="copy-md-divider" role="separator" />
          <a
            role="menuitem"
            className="copy-md-item"
            href={claudeUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => close()}
          >
            <Sparkles size={14} aria-hidden />
            Open in Claude
            <ExternalLink size={12} className="copy-md-ext" aria-hidden />
          </a>
          <a
            role="menuitem"
            className="copy-md-item"
            href={chatgptUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => close()}
          >
            <Sparkles size={14} aria-hidden />
            Open in ChatGPT
            <ExternalLink size={12} className="copy-md-ext" aria-hidden />
          </a>
        </div>
      ) : null}
    </div>
  );
}
