"use client";

import { useSyncExternalStore } from "react";
import {
  DEFAULT_LANG,
  LANG_STORAGE_KEY,
  SYNCABLE_LANGS,
  parseLang,
  type SyncableLang,
} from "./lang-constants";

export { LANG_STORAGE_KEY, SYNCABLE_LANGS, parseLang, isSyncableLang } from "./lang-constants";
export type { SyncableLang };

/**
 * Site-wide implementation-language preference (TS / Rust / Python) shared by
 * every CodeTabs group. A tiny module-level external store read through
 * useSyncExternalStore — no new dependency, SSR-correct, and the smallest
 * generalization of what CodeTabs already did (localStorage + a broadcast).
 *
 * Single source of truth at runtime = `document.documentElement.dataset.lang`
 * (the `data-lang` attribute the no-flash inline script sets before paint).
 * localStorage is just the persistence layer; the CSS, React state, and DOM
 * never disagree because they all read/write that one attribute.
 */

export type Lang = SyncableLang;

export const SYNCABLE: readonly Lang[] = SYNCABLE_LANGS;
const DEFAULT: Lang = DEFAULT_LANG;

function read(): Lang {
  if (typeof document === "undefined") return DEFAULT;
  return parseLang(document.documentElement.dataset.lang);
}

/** Client snapshot: read the DOM attribute the inline script set pre-paint. */
function getSnapshot(): Lang {
  return read();
}

/** SSR snapshot: always the default → matches the server-rendered HTML. */
function getServerSnapshot(): Lang {
  return DEFAULT;
}

const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

/** Set the site-wide language: drives the no-flash CSS, persists, broadcasts. */
export function setLanguage(lang: Lang) {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.lang = lang;
  }
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    /* storage unavailable — DOM attribute still drives the UI this session */
  }
  emit();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== LANG_STORAGE_KEY) return;
    // another tab changed the pref — mirror it onto our DOM attribute, then notify
    if (typeof document !== "undefined") {
      document.documentElement.dataset.lang = parseLang(e.newValue);
    }
    fn();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

/** Subscribe a component to the site-wide language preference. */
export function useLanguage(): Lang {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
