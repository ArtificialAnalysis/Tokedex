/**
 * Remove internal `tab=<group>` and `check=<mode>` code-fence markers from
 * Markdown so the copied ("Copy page") and raw-served (`/<path>.md`) content shows
 * CLEAN fences (```ts) instead of leaking them (```ts tab=chat). Only the
 * info-string of an *opening* code fence is touched; code content and prose are
 * left intact. Matches remarkTabMeta's tokens (`tab=[\w.-]+`, `check=[\w.-]+`).
 *
 * Plain ESM (allowJs) so it's the single source of truth for both runtimes:
 * the Next/TS app (copy button) and the node build script (raw emit).
 *
 * @param {string} markdown
 * @returns {string}
 */
export function stripTabMeta(markdown) {
  const lines = markdown.split("\n");
  let fence = null; // {char, len} while inside a fenced code block
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const [, indent, ticks, rest] = m;
    if (fence) {
      // a closing fence: same marker char, length >= opening, no extra info
      if (ticks[0] === fence.char && ticks.length >= fence.len && rest.trim() === "") {
        fence = null;
      }
      continue; // never touch lines inside a code block
    }
    // opening fence — strip the internal tokens from its info-string
    const cleaned = rest.replace(/(?:^|\s)(?:tab|check)=[\w.-]+/g, "").replace(/\s+$/, "");
    lines[i] = `${indent}${ticks}${cleaned}`;
    fence = { char: ticks[0], len: ticks.length };
  }
  return lines.join("\n");
}
