import { readFileSync } from "node:fs";
import path from "node:path";
import { CONTENT_DIR } from "./content";
import { expandExampleModels, readExampleModels } from "./example-models.mjs";

/**
 * Code samples for the home page, read from the guides at build time. The
 * guides' samples are compiled against the SDKs in CI, so the home page shows
 * code that is known to build and cannot drift from the page it links to.
 */

type Fence = { lang: string; info: string; body: string };

function fences(markdown: string): Fence[] {
  const blocks: Fence[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\S+)[ \t]*(.*)$/.exec(lines[i]);
    if (!open) continue;
    const body: string[] = [];
    for (i++; i < lines.length && lines[i] !== "```"; i++) body.push(lines[i]);
    blocks.push({ lang: open[1], info: open[2], body: body.join("\n") });
  }
  return blocks;
}

/** The fenced blocks of one guide, in page order. */
function guide(file: string): Fence[] {
  return fences(expandExampleModels(readFileSync(path.join(CONTENT_DIR, file), "utf8"), readExampleModels(process.cwd()), file));
}

/**
 * One sample from a guide: the block in `lang` whose fence carries `tab=<tab>`,
 * or, without a tab, the first block in `lang` at or after the block `after`
 * names. A missing sample fails the build, so a renamed tab is caught there.
 */
export function sample(file: string, lang: string, where: { tab: string } | { after?: { lang: string; tab: string } } = {}): string {
  const blocks = guide(file);
  const tabOf = (block: Fence) => /(?:^|\s)tab=(\S+)/.exec(block.info)?.[1];
  let found: Fence | undefined;
  if ("tab" in where) {
    found = blocks.find((block) => block.lang === lang && tabOf(block) === where.tab);
  } else {
    const after = where.after;
    const start = after ? blocks.findIndex((block) => block.lang === after.lang && tabOf(block) === after.tab) : 0;
    if (start < 0) throw new Error(`${file}: no ${after?.lang} sample with tab=${after?.tab}`);
    found = blocks.slice(start).find((block) => block.lang === lang && tabOf(block) === undefined);
  }
  if (!found) throw new Error(`${file}: no ${lang} sample for ${JSON.stringify(where)}`);
  return found.body;
}
