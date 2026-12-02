/**
 * Runs before hydration (in <head>) to set html[data-lang] from the persisted
 * language preference — so CodeTabs paints the correct language panel on the
 * first frame (no flash), even when the saved pref is Rust or Python. Mirrors
 * ThemeScript.
 *
 * SSR renders with the default (TypeScript); this flips the attribute to the
 * persisted value before the browser paints, and the bounded data-lang CSS in
 * globals.css does the rest.
 *
 * Allowed values stay in lockstep with `SYNCABLE_LANGS` / `parseLang` in
 * lang-constants.ts (ts | rust | py). Keep the inlined ternary equivalent.
 */
import { DEFAULT_LANG, LANG_STORAGE_KEY } from "@/lib/lang-constants";

export function LanguageScript() {
  // interpolate the shared key + default so this literal can't drift from the store
  const key = JSON.stringify(LANG_STORAGE_KEY);
  const fallback = JSON.stringify(DEFAULT_LANG);
  const js =
    `(function(){try{var l=localStorage.getItem(${key});` +
    `document.documentElement.dataset.lang=(l==="rust"||l==="py")?l:${fallback};}` +
    `catch(e){document.documentElement.dataset.lang=${fallback};}})();`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
