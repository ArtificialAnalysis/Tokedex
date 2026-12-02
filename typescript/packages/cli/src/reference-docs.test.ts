import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { publicSchema, sharedHelpText } from './schema.js';
import { NAV_MODULE, REFERENCE_DIRECTORY, slugify } from '../scripts/reference-markdown.js';

test('the generated command reference has a page per top-level command and states shared text once', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-reference-docs-'));
  const cli = join(fixture, 'typescript/packages/cli');
  try {
    mkdirSync(join(cli, 'scripts'), { recursive: true });
    cpSync(new URL('../package.json', import.meta.url), join(cli, 'package.json'));
    for (const script of ['reference.ts', 'reference-markdown.ts']) cpSync(new URL(`../scripts/${script}`, import.meta.url), join(cli, 'scripts', script));
    cpSync(new URL('../dist', import.meta.url), join(cli, 'src'), { recursive: true });
    const generate = (...args: string[]) => spawnSync(process.execPath,
      ['--import', createRequire(import.meta.url).resolve('tsx'), join(cli, 'scripts/reference.ts'), ...args],
      { encoding: 'utf8', env: { PATH: process.env.PATH } });
    const generated = generate();
    assert.equal(generated.status, 0, generated.stderr);

    const site = join(fixture, 'docs-website');
    const directory = join(site, 'content/cli/reference');
    const groups = publicSchema.root.children.map((child) => child.name).sort();
    assert.deepEqual(readdirSync(directory).sort(), [...groups.map((group) => `${group}.md`), 'index.md'].sort());
    const { CLI_REFERENCE_PAGES } = await import(pathToFileURL(join(site, 'src/lib/cli-reference-nav.mjs')).href) as
      { CLI_REFERENCE_PAGES: { title: string; href: string }[] };
    assert.deepEqual(CLI_REFERENCE_PAGES.map((page) => page.href), groups.map((group) => `/cli/reference/${group}`));
    const pages = new Map(groups.map((group) => [group, readFileSync(join(directory, `${group}.md`), 'utf8')]));
    for (const page of CLI_REFERENCE_PAGES) {
      assert.ok(pages.get(page.href.split('/').at(-1)!)!.startsWith(`---\ntitle: ${JSON.stringify(page.title)}\n`), page.title);
    }

    // Flags, environment and exit codes are the same for every command, so only the index lists them.
    const index = readFileSync(join(directory, 'index.md'), 'utf8');
    for (const heading of ['## Global flags', '## Environment variables', '## Exit codes']) {
      assert.ok(index.includes(`\n${heading}\n`), heading);
      for (const [group, page] of pages) assert.ok(!page.includes(`\n${heading}\n`), `${group}: ${heading}`);
    }

    // Each shared paragraph is explained once on the index, and command pages only link to it.
    const shared = Object.values(sharedHelpText);
    for (const [group, page] of pages) for (const text of shared) assert.ok(!page.includes(text), `${group} repeats a shared paragraph`);
    const sharedSection = index.slice(index.indexOf('\n## Shared behaviour\n'));
    const noteAnchors = [...sharedSection.matchAll(/^### (.+)$/gmu)].map((match) => slugify(match[1]!));
    assert.equal(noteAnchors.length, shared.length);
    const indexAnchors = new Set([...noteAnchors, 'global-flags', 'environment-variables']);
    for (const [group, page] of pages) {
      for (const link of page.matchAll(/\]\(\/cli\/reference#([^)]+)\)/gu)) assert.ok(indexAnchors.has(link[1]!), `${group}: #${link[1]}`);
    }

    const all: [string, string][] = [['index', index], ...pages];
    for (const [group, page] of all) {
      // Markdown drops an unescaped <placeholder> as HTML, and an unescaped pipe splits a table cell.
      const body = page.slice(page.indexOf('\n---\n') + 5);
      const prose = body.replace(/^```[\s\S]*?^```$/gmu, '').replace(/`[^`\n]*`/gu, '');
      assert.doesNotMatch(prose, /(?<!\\)</u, group);
      for (const table of body.split('\n\n').filter((block) => block.startsWith('| '))) {
        const [header, , ...rows] = table.trimEnd().split('\n');
        const cells = (row: string) => row.split(/(?<!\\)\|/u).length;
        for (const row of rows) assert.equal(cells(row), cells(header!), `${group}: ${row}`);
      }
      // A command's own --help example adds nothing to the reference that documents it.
      for (const section of body.split(/^#{1,2} /mu).slice(1)) {
        const title = section.slice(0, section.indexOf('\n'));
        assert.ok(!section.includes(`\n${title} --help\n`) && !section.includes(`\n${title} --help --json\n`), `${group}: ${title}`);
      }
    }

    // The check refuses a page the schema no longer has, and generation removes it.
    assert.equal(generate('--check').status, 0);
    writeFileSync(join(directory, 'retired-group.md'), '# Retired\n');
    const stale = generate('--check');
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /retired-group\.md/u);
    assert.equal(generate().status, 0);
    assert.ok(!readdirSync(directory).includes('retired-group.md'));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

// The committed reference under docs-website is the generator's output, byte for
// byte. `vitest run -u` (or `pnpm --filter @tokedex/cli docs:generate`) rewrites
// it and removes pages the schema no longer has. The bundled guide hashes the
// navigation module, so regenerate it too when the navigation changes.
test('the committed command reference and its navigation are what the generator writes', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-reference-snapshot-'));
  const cli = join(fixture, 'typescript/packages/cli');
  try {
    mkdirSync(join(cli, 'scripts'), { recursive: true });
    cpSync(new URL('../package.json', import.meta.url), join(cli, 'package.json'));
    for (const script of ['reference.ts', 'reference-markdown.ts']) cpSync(new URL(`../scripts/${script}`, import.meta.url), join(cli, 'scripts', script));
    cpSync(new URL('../dist', import.meta.url), join(cli, 'src'), { recursive: true });
    const generated = spawnSync(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), join(cli, 'scripts/reference.ts')],
      { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(generated.status, 0, generated.stderr);

    const site = fileURLToPath(new URL('../../../../docs-website/', import.meta.url));
    const pages = readdirSync(join(fixture, 'docs-website', REFERENCE_DIRECTORY)).sort();
    for (const path of [...pages.map((page) => `${REFERENCE_DIRECTORY}/${page}`), NAV_MODULE]) {
      await expect(readFileSync(join(fixture, 'docs-website', path), 'utf8')).toMatchFileSnapshot(join(site, path));
    }
    const stale = readdirSync(join(site, REFERENCE_DIRECTORY)).filter((file) => file.endsWith('.md') && !pages.includes(file));
    if (expect.getState().snapshotState.snapshotUpdateState === 'all') {
      for (const file of stale) rmSync(join(site, REFERENCE_DIRECTORY, file));
    } else {
      assert.deepEqual(stale, [], 'pages for commands the schema no longer has; vitest run -u removes them');
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
