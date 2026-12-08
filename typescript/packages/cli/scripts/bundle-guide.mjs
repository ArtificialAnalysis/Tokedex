import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { stripTabMeta } from '../../../../docs-website/src/lib/strip-tab-meta.mjs';
import { CANONICAL_URL, NAV, SITE_NAME, SITE_DESCRIPTION } from '../../../../docs-website/src/lib/nav-data.mjs';
import { isPublishedMarkdown } from '../../../../docs-website/src/lib/publication.mjs';
import { expandExampleModels, readExampleModels } from '../../../../docs-website/src/lib/example-models.mjs';

const source = expandExampleModels(await readFile(new URL('../../../../docs-website/content/for-agents.md', import.meta.url), 'utf8'),
  readExampleModels(fileURLToPath(new URL('../../../../docs-website/', import.meta.url))), 'docs-website/content/for-agents.md');
// A terminal has no site to resolve a link against, and no site-only block renders
// there: links become absolute, and the language-support table its data's address.
const content = stripTabMeta(source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, ''))
  .replace(/\]\(\//gu, `](${CANONICAL_URL}/`)
  .replace(/^```support-matrix\n[\s\S]*?^```\n/gmu, `Per-language support: ${CANONICAL_URL}/language-support.json\n`)
  .trim() + '\n';
if (/\]\(\/|^```support-matrix/mu.test(content)) throw new Error('The agent guide keeps a site-relative link or a site-only block');
function section(title) {
  const start = content.indexOf(`## ${title}\n`);
  if (start < 0) throw new Error(`Missing agent guide section: ${title}`);
  const end = content.indexOf('\n## ', start + 1);
  return content.slice(start, end < 0 ? undefined : end).trim() + '\n';
}

// The compact machine index is built from the site's public navigation, not a
// copied URL inventory. It needs neither the docs toolchain nor a docs build.
const llms = [`# ${SITE_NAME}`, '', `> ${SITE_DESCRIPTION}`, ''];
for (const group of NAV) {
  const rows = group.items.filter((item) => isPublishedMarkdown(`${item.href.slice(1)}.md`))
    .map((item) => `- [${item.title}](${CANONICAL_URL}${item.href === '/' ? '/index' : item.href}.md)`);
  if (rows.length) llms.push(`## ${group.label ?? 'Docs'}`, '', ...rows, '');
}
const guides = {
  'for-agents': { url: `${CANONICAL_URL}/for-agents`, content },
  sdk: { url: `${CANONICAL_URL}/for-agents`, content: section('Quickstart — SDK') },
  gateway: { url: `${CANONICAL_URL}/for-agents`, content: section('Quickstart — gateway') },
  llms: { url: `${CANONICAL_URL}/llms.txt`, content: llms.join('\n').trim() + '\n' },
};
const inputs = ['docs-website/content/for-agents.md', 'docs-website/src/lib/strip-tab-meta.mjs', 'docs-website/src/lib/nav-data.mjs', 'docs-website/src/lib/cli-reference-nav.mjs',
  'docs-website/src/lib/publication.mjs', 'docs-website/src/lib/example-models.mjs', 'docs-website/src/data/example-models.json',
  'typescript/packages/cli/scripts/bundle-guide.mjs'];
const sources = Object.fromEntries(await Promise.all(inputs.map(async (path) => [path,
  createHash('sha256').update(await readFile(new URL(`../../../../${path}`, import.meta.url))).digest('hex')])));
const snapshot = `${JSON.stringify({ schemaVersion: 'tokedex.cli-guide.v1', provenance: { sources }, guides }, null, 2)}\n`;
const directory = new URL('../generated/', import.meta.url);
const destination = new URL('guide.json', directory);
if (process.argv.includes('--check')) {
  if (await readFile(destination, 'utf8') !== snapshot) throw new Error('Bundled guide is stale. Run pnpm --filter @tokedex/cli guide:generate in the full repository.');
  console.log('Bundled public guide is current.');
} else {
  await mkdir(directory, { recursive: true });
  await writeFile(destination, snapshot);
}
