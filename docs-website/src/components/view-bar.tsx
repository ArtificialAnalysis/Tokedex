"use client";

import { useId, useRef, type KeyboardEvent } from "react";
import { setLanguage, useLanguage, type Lang } from "@/lib/lang-store";
import { effectiveChoice, setChoice, useChoice } from "@/lib/view-store";
import { LANG_LABELS, VIEW_LANGS, VIEW_SWITCHES, type PageLists, type ViewSwitch } from "@/lib/views.mjs";

type Option = { id: string; label: string };

/**
 * A single-choice switch: a radio group with a roving tab stop, arrow keys
 * (and Home/End) moving and selecting. The checked look comes from CSS keyed on
 * html[data-lang] / html[data-<key>] (globals.css), so it is right before
 * hydration; aria-checked follows the stores once React runs.
 */
function Switch({
  label,
  attr,
  options,
  value,
  onChoose,
}: {
  label: string;
  attr: `data-view-${string}`;
  options: Option[];
  value: string | undefined;
  onChoose: (id: string) => void;
}) {
  const labelId = useId();
  const ref = useRef<HTMLDivElement>(null);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const index = options.findIndex((o) => o.id === value);
    const last = options.length - 1;
    const next =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? index >= last ? 0 : index + 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? index <= 0 ? last : index - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : null;
    if (next === null) return;
    e.preventDefault();
    onChoose(options[next].id);
    ref.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  }

  return (
    <div className="view-switch">
      <span className="view-switch-label" id={labelId}>
        {label}
      </span>
      <div className="view-switch-options" role="radiogroup" aria-labelledby={labelId} ref={ref} onKeyDown={onKeyDown}>
        {options.map((o) => {
          const checked = o.id === value;
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              className="view-option"
              {...{ [attr]: o.id }}
              onClick={() => onChoose(o.id)}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const LANG_OPTIONS: Option[] = VIEW_LANGS.map((id) => ({ id, label: LANG_LABELS[id as keyof typeof LANG_LABELS] }));

/** One page switch from VIEW_SWITCHES, on the ids the page lists. */
function PageSwitch({ sw, ids }: { sw: ViewSwitch; ids: string[] }) {
  const choice = effectiveChoice(useChoice(sw.key), ids);
  return (
    <Switch
      label={sw.bar}
      attr={`data-view-${sw.key}`}
      options={ids.map((id) => ({ id, label: sw.labels[id] }))}
      value={choice}
      onChoose={(id) => setChoice(sw.key, id)}
    />
  );
}

/**
 * The page's view switches: language when the page has language-dependent
 * content (`pageViews`), then each switch the page lists ids for. The language
 * is the site-wide preference the code tabs share; each other switch is its own
 * preference, and a page that does not offer the stored one shows its first.
 */
export function ViewBar({ lang, lists }: { lang: boolean; lists: Required<PageLists> }) {
  const language = useLanguage();
  return (
    <div className="view-bar" role="group" aria-label="Page view">
      {lang && (
        <Switch
          label="Language"
          attr="data-view-lang"
          options={LANG_OPTIONS}
          value={language}
          onChoose={(id) => setLanguage(id as Lang)}
        />
      )}
      {VIEW_SWITCHES.map((sw) => {
        const ids = lists[sw.list as keyof PageLists];
        return ids.length > 0 ? <PageSwitch key={sw.key} sw={sw} ids={ids} /> : null;
      })}
    </div>
  );
}
