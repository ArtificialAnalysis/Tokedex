import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';

const frameworkDirectory = dirname(fileURLToPath(import.meta.url));
const sourceDirectory = resolve(frameworkDirectory, '..');
const livePackageDirectory = resolve(sourceDirectory, '..');
const typescriptDirectory = resolve(livePackageDirectory, '../..');

const allowedImports = new Set([
  '@tokedex/provider-configuration',
  'zod',
  'node:fs/promises',
  'node:path',
]);

test('production framework source is fake-only and has no dispatch or ambient configuration path', async () => {
  const filenames = (await readdir(frameworkDirectory, { recursive: true }))
    .map((filename) => filename.split(sep).join('/'))
    .filter((filename) => filename.endsWith('.ts') && !filename.endsWith('.test.ts'))
    .sort();
  assert.deepEqual(filenames, [
    'authorization.ts',
    'call-budget.ts',
    'control-error.ts',
    'controller.ts',
    'deep-freeze.ts',
    'evidence.ts',
    'executor-registry.ts',
    'implementation-closure.ts',
    'plan.ts',
    'route-identity.ts',
    'scenario-contract-registry.ts',
    'scenario-manifest.ts',
    'testing/fake-executor.ts',
    'testing/harness.ts',
    'testing/synthetic-fixture.ts',
    'types.ts',
  ]);
  for (const filename of filenames) {
    const source = await readFile(resolve(frameworkDirectory, filename), 'utf8');
    const imports = [...source.matchAll(/(?:from\s+|import\s*\(|import\s+)(['"])([^'"]+)\1/gu)].map((match) => match[2]!);
    for (const specifier of imports) {
      assert.ok(specifier.startsWith('./') || specifier.startsWith('../') || allowedImports.has(specifier), `${filename}: forbidden import ${specifier}`);
      assert.ok(!specifier.includes('/../'), `${filename}: import escapes framework ${specifier}`);
    }
    assert.doesNotMatch(source, /@tokedex\/(?:openai|anthropic|google|gateway|core|sdk|openai-compatible)/iu, filename);
    assert.doesNotMatch(source, /node:(?:http|https|net|tls|dns|dgram)/u, filename);
    assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/u, filename);
    assert.doesNotMatch(source, /\b(?:process\.env|globalThis\.fetch|new\s+URL|eval\s*\(|require\s*\(|import\s*\()/u, filename);
    assert.doesNotMatch(source, /\b(?:OPENAI|ANTHROPIC|GOOGLE|GEMINI|XAI|LIVE_[A-Z0-9_]+)\b/u, filename);
    if (filename.startsWith('testing/')) {
      // Synthetic fixtures must carry schema-valid origins; only the reserved
      // .invalid domain, which never resolves, is permitted.
      assert.doesNotMatch(source, /https?:\/\/(?![^'"`\s]*\.invalid\b)/u, filename);
    } else {
      assert.doesNotMatch(source, /https?:\/\//u, filename);
    }
  }
});

test('retired pre-SDK paid entrypoints are absent and ordinary tests remain zero-egress', async () => {
  for (const filename of [
    'matrix.ts',
    'live-control.ts',
    'live-control.test.ts',
    'live-conformance.test.ts',
    'dialect-echo.ts',
  ]) {
    await assert.rejects(readFile(resolve(sourceDirectory, filename), 'utf8'), filename);
  }
  const rootPackage = JSON.parse(await readFile(resolve(typescriptDirectory, 'package.json'), 'utf8')) as {
    readonly scripts: Readonly<Record<string, string>>;
  };
  assert.equal(rootPackage.scripts['test:live'], undefined);
  assert.equal(Object.values(rootPackage.scripts).some((script) => script.includes('provider-baseline/')), false);
  const livePackage = JSON.parse(await readFile(resolve(livePackageDirectory, 'package.json'), 'utf8')) as {
    readonly dependencies: Readonly<Record<string, string>>;
    readonly scripts: Readonly<Record<string, string>>;
  };
  assert.deepEqual(livePackage.scripts, { build: 'tsc -b' });
  assert.equal('@tokedex/openai-compatible' in livePackage.dependencies, false);
  for (const filename of ['live-entrypoint.ts', 'run.ts', 'executors.ts']) {
    await assert.rejects(readFile(resolve(sourceDirectory, 'provider-baseline', filename), 'utf8'), { code: 'ENOENT' });
  }
  const ordinaryTestSetup = await readFile(
    resolve(typescriptDirectory, 'packages/gateway/src/test-setup.fixtures.ts'),
    'utf8',
  );
  assert.doesNotMatch(ordinaryTestSetup, /LIVE_CONFORMANCE|LIVE_[A-Z0-9_]+/u);
  assert.match(ordinaryTestSetup, /globalThis\.fetch\s*=/u);
});
