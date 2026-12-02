/**
 * Storage key + syncable language set for the site-wide language preference.
 * Lives in its own runtime-neutral module (no "use client") so BOTH the client
 * store (`lang-store.ts`) and the server-rendered no-flash inline script
 * (`language-script.tsx`) import ONE source of truth — the key and the allowed
 * values can never drift between them. (Importing from the "use client" store
 * into a server component would yield a client-reference proxy, not the value.)
 *
 * Also shared by the MD pipeline (`code-tabs-md.ts`) so fence langs marked
 * syncable match the store.
 */
export const LANG_STORAGE_KEY = "aa-lang-pref";

/** Site-wide syncable implementation languages (data-lang ids). */
export const SYNCABLE_LANGS = ["ts", "rust", "py"] as const;

export type SyncableLang = (typeof SYNCABLE_LANGS)[number];

/** Fresh visitor / SSR default → TypeScript. */
export const DEFAULT_LANG: SyncableLang = "ts";

/** True when `value` is a site-wide syncable language id. */
export function isSyncableLang(value: string | null | undefined): value is SyncableLang {
  return value === "ts" || value === "rust" || value === "py";
}

/**
 * Coerce a stored / DOM language string to a known Lang. Unknown or missing
 * values fall back to TypeScript so a corrupt localStorage entry never leaves
 * the UI on an unhandled data-lang.
 */
export function parseLang(value: string | null | undefined): SyncableLang {
  if (value === "rust" || value === "py") return value;
  return DEFAULT_LANG;
}
