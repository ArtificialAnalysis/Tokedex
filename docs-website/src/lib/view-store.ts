"use client";

import { useSyncExternalStore } from "react";
import { VIEW_SWITCHES } from "./views.mjs";

/**
 * The reader's choice for each page switch in VIEW_SWITCHES (API, client,
 * interface, platform), kept like the language one in `lang-store.ts`: the
 * `html[data-<key>]` attribute (set before paint by `ViewScript`) is the
 * runtime source of truth and localStorage (the switch's `storageKey`)
 * persists it. A page that does not offer the stored choice shows its first
 * listed id; see `effectiveChoice`.
 */

const switchOf = (key: string) => VIEW_SWITCHES.find((sw) => sw.key === key);

/** The id when it is one of the switch's known ids, otherwise null. */
export function parseChoice(key: string, value: string | null | undefined): string | null {
  return value && switchOf(key)?.ids.includes(value) ? value : null;
}

/** The id a page shows: the preference when the page offers it, otherwise its first. */
export function effectiveChoice(preference: string | null, ids: readonly string[]): string | undefined {
  return preference && ids.includes(preference) ? preference : ids[0];
}

const listeners = new Set<() => void>();

/** Set a switch's preference: drives the CSS, persists, notifies subscribers. */
export function setChoice(key: string, id: string) {
  const sw = switchOf(key);
  if (!sw || !parseChoice(key, id)) return;
  document.documentElement.setAttribute(`data-${key}`, id);
  try {
    localStorage.setItem(sw.storageKey, id);
  } catch {
    /* storage unavailable — the attribute still drives this session */
  }
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    const sw = VIEW_SWITCHES.find((s) => s.storageKey === e.key);
    if (!sw) return;
    const id = parseChoice(sw.key, e.newValue);
    if (id) document.documentElement.setAttribute(`data-${sw.key}`, id);
    else document.documentElement.removeAttribute(`data-${sw.key}`);
    fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

/** SSR snapshot: no preference, so each page's first id — matches the server HTML. */
const getServerSnapshot = () => null;

/** A switch's stored preference, or null when there is none. */
export function useChoice(key: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => (typeof document === "undefined" ? null : parseChoice(key, document.documentElement.getAttribute(`data-${key}`))),
    getServerSnapshot,
  );
}

/** Every switch's stored preference in one string, for effects that rerun when any changes. */
export function useChoicesKey(): string {
  return useSyncExternalStore(
    subscribe,
    () => VIEW_SWITCHES.map((sw) => `${sw.key}=${document.documentElement.getAttribute(`data-${sw.key}`) ?? ""}`).join(" "),
    () => "",
  );
}
