import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { buildDashboard, compileDashboardReferences } from './build.mjs';
import nextConfig from '../frontend/next.config.mjs';

test('dashboard startup builds keep the locked dependencies without offering an upgrade', () => {
  assert.equal(nextConfig.experimental.agentUpgrade, false);
  assert.notEqual(nextConfig.typescript?.ignoreBuildErrors, true);
});

function fixture(t) {
  const repository = mkdtempSync(join(tmpdir(), 'dashboard-build-'));
  t.onTestFinished(() => rmSync(repository, { recursive: true, force: true }));
  const root = join(repository, 'typescript/packages/gateway-dashboard');
  const put = (path, bytes = 'fixture') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  };
  for (const path of ['src/index.ts', 'frontend/pages/index.tsx', 'scripts/build.mjs', 'package.json', 'tsconfig.json',
    '../ports/src/observability-dto.ts', '../../package.json', '../../pnpm-lock.yaml', '../../tsconfig.base.json',
    '../../../docs-website/src/lib/views.mjs', '../../../docs-website/src/lib/example-models.mjs',
    '../../../docs-website/src/data/example-models.json', '../../../docs/fixture.md']) put(path);
  let builds = 0;
  const build = () => {
    builds++;
    put('dist/index.js', 'export const fixture = true;');
    put('dist/assets/index.html', '<html>fixture</html>');
    put('dist/assets/manifest.json', '["index.html"]');
    put('frontend/generated/documentation.json', '[]');
    put('frontend/public/docs-search.json', '[]');
  };
  return { root, put, build, builds: () => builds,
    options: { root, documentationSources: ['docs/fixture.md'], build } };
}

test('an unchanged export reuses its complete content proof without invoking the build', (t) => {
  const value = fixture(t);
  assert.equal(buildDashboard(value.options), true);
  assert.equal(buildDashboard(value.options), false);
  assert.equal(value.builds(), 1);
  // Intermediate Next output is not served or needed to reuse a finished export.
  value.put('frontend/.next/cache/ignored', 'cache');
  value.put('frontend/out/ignored', 'intermediate');
  assert.equal(buildDashboard(value.options), false);
});



test('public build environment changes cannot reuse a previous export', (t) => {
  const value = fixture(t);
  const variable = 'NEXT_PUBLIC_DASHBOARD_BUILD_FIXTURE';
  const previous = process.env[variable];
  onTestFinished(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });
  process.env[variable] = 'first';
  buildDashboard(value.options);
  process.env[variable] = 'second';
  assert.equal(buildDashboard(value.options), true);
  assert.equal(value.builds(), 2);
});

test('an edit to the observability DTOs the pages read from @tokedex/ports cannot reuse a previous export', (t) => {
  const value = fixture(t);
  buildDashboard(value.options);
  value.put('../ports/src/observability-dto.ts', 'edited contract');
  assert.equal(buildDashboard(value.options), true);
  assert.equal(value.builds(), 2);
});


test('a failed build or concurrent source edit leaves no proof to reuse', (t) => {
  const value = fixture(t);
  buildDashboard(value.options);
  value.put('src/index.ts', 'new input');
  assert.throws(() => buildDashboard({ ...value.options, build: () => { throw new Error('failed export'); } }), /failed export/);
  assert.throws(() => readFileSync(join(value.root, 'dist/.dashboard-build.json')), { code: 'ENOENT' });
  assert.throws(() => buildDashboard({ ...value.options, build: () => {
    value.build();
    value.put('src/index.ts', 'edited during build');
  } }), /inputs changed during the build/);
  assert.throws(() => readFileSync(join(value.root, 'dist/.dashboard-build.json')), { code: 'ENOENT' });
  assert.equal(buildDashboard(value.options), true);
});

test('a marker without matching complete output bytes never authorizes reuse', (t) => {
  const value = fixture(t);
  value.put('dist/.dashboard-build.json', '{}');
  assert.equal(buildDashboard(value.options), true);
  value.put('dist/assets/manifest.json', '["index.html", "missing.js"]');
  assert.throws(() => buildDashboard({ ...value.options, build: () => {} }), /did not produce a complete export/);
});

test('CLI preparation repairs damaged DTO output before importing its documentation manifest', (t) => {
  const value = fixture(t);
  const commands = [];
  const compile = (args) => commands.push(args);
  compileDashboardReferences(value.root, compile);
  assert.deepEqual(commands.pop(), ['-b', '--force']);
  buildDashboard(value.options);
  compileDashboardReferences(value.root, compile);
  assert.deepEqual(commands.pop(), ['-b']);
  value.put('dist/index.js', 'invalid generated JavaScript');
  compileDashboardReferences(value.root, compile);
  assert.deepEqual(commands.pop(), ['-b', '--force']);
});
