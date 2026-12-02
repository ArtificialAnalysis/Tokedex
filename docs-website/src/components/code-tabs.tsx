"use client";

import { useId, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useLanguage, setLanguage, isSyncableLang, type Lang } from "@/lib/lang-store";

export type CodeTab = {
  label: string; // display label ("TypeScript" | "Rust" | "Python" | "cURL")
  lang: string; // normalized id driving data-lang ("ts" | "rust" | "py" | "curl" | …)
  syncable?: boolean; // ts/rust/py participate in the site-wide preference
  html: string; // build-time Shiki <pre> HTML
  raw: string; // source text for the copy button
};

function isSyncable(tab: CodeTab): tab is CodeTab & { lang: Lang } {
  return tab.syncable === true && isSyncableLang(tab.lang);
}

/**
 * Synced multi-language code tabs. Selecting a syncable language (TS / Rust /
 * Python) updates the site-wide preference and every other tab group that
 * offers it; the choice persists across pages/reloads. Auxiliary tabs
 * (cURL/Shell/JSON) are a per-group local override — they switch only this
 * group and are not persisted globally.
 *
 * Panel + active-tab visibility is driven by CSS keyed on html[data-lang] (set
 * pre-paint by the inline LanguageScript) so the correct language paints on the
 * first frame with no flash. aria-selected / roving tabindex are React-driven
 * so AT and keyboard navigation stay correct after hydration. See
 * docs-website/DESIGN.md §5.5 for the shared preference and fallback rules.
 */
export function CodeTabs({ tabs }: { tabs: CodeTab[] }) {
  const pref = useLanguage();
  const [localOverride, setLocalOverride] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const tablistRef = useRef<HTMLDivElement>(null);
  const uid = useId();

  if (!tabs?.length) return null;

  const defaultTab = tabs[0]; // canonical (TS-first by convention)
  const prefTab = tabs.find((t) => isSyncable(t) && t.lang === pref);
  const overrideTab = localOverride ? tabs.find((t) => t.lang === localOverride) : undefined;
  // resolved tab drives a11y state + the copy source (CSS drives the visuals)
  const active = overrideTab ?? prefTab ?? defaultTab;

  function choose(tab: CodeTab) {
    if (isSyncable(tab)) {
      setLocalOverride(null); // a syncable click clears any per-group override…
      setLanguage(tab.lang); // …and updates the site-wide preference
    } else {
      setLocalOverride(tab.lang); // auxiliary click = local override (not persisted)
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const idx = tabs.findIndex((t) => t.lang === active.lang);
    const nextIdx = e.key === "ArrowRight" ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
    choose(tabs[nextIdx]);
    tablistRef.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[nextIdx]?.focus();
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(active.raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div className="code-block code-tabs" data-local-lang={localOverride ?? undefined}>
      <div className="code-bar">
        <div
          className="tabs-row"
          role="tablist"
          aria-label="Select language — applies to all examples"
          title="Select language — applies to all examples"
          ref={tablistRef}
          onKeyDown={onKeyDown}
        >
          {tabs.map((t, i) => {
            const isActive = t.lang === active.lang;
            return (
              <button
                key={`${t.lang}-${i}`}
                type="button"
                role="tab"
                id={`${uid}-tab-${i}`}
                aria-controls={`${uid}-panel-${i}`}
                data-lang={t.lang}
                data-default={i === 0 ? "" : undefined}
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className={`tab ${isActive ? "is-active" : ""}`}
                onClick={() => choose(t)}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="code-copy"
          onClick={copy}
          aria-label={copied ? "Copied" : "Copy code to clipboard"}
        >
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      {tabs.map((t, i) => (
        <div
          key={`${t.lang}-${i}`}
          className={`tab-panel ${overrideTab && overrideTab.lang === t.lang ? "is-local-visible" : ""}`}
          role="tabpanel"
          id={`${uid}-panel-${i}`}
          aria-labelledby={`${uid}-tab-${i}`}
          data-lang={t.lang}
          data-default={i === 0 ? "" : undefined}
          dangerouslySetInnerHTML={{ __html: t.html }}
        />
      ))}
    </div>
  );
}
