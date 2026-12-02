import { codeToHtml } from "shiki";
import { aaRouterCodeTheme } from "./shiki-theme";

/**
 * Server-side syntax highlighting for code rendered outside the MDX pipeline
 * (e.g. the home hero quickstart tabs). Returns a Shiki <pre> HTML string using
 * the same branded always-dark theme as the doc code blocks.
 */
export async function highlightToHtml(code: string, lang: string): Promise<string> {
  return codeToHtml(code.trim(), {
    lang,
    theme: aaRouterCodeTheme,
  });
}
