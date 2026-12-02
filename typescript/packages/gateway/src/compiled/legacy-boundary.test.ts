import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_SRC,
  LEGACY_ENGINE_MODULES,
  fenceVerdict,
  legacyImports,
  sourceFiles,
  type AllowedImport,
  type LegacyModule,
} from '../../../engine/src/legacy-boundary.fixtures.js';

const COMPILED = dirname(fileURLToPath(import.meta.url));
const ENGINE_PACKAGE = { '@tokedex/engine': join(ENGINE_SRC, 'index.ts') };

// Retired gateway modules that must not return to the compiled request path.
const LEGACY_GATEWAY_MODULES: readonly LegacyModule[] = [
  { path: 'app.ts', row: 'gateway/src/app.ts (createGatewayApp)' },
  { path: 'runtime/node.ts', row: 'runtime/node.ts (startNodeServer)' },
  { path: 'resolve/', row: 'resolve/activate.ts' },
  { path: 'presets/', row: 'presets/expand.ts, presets/registry.ts' },
  { path: 'catalogue/from-config.ts', row: 'catalogue/from-config.ts' },
  { path: 'matrix/', row: 'matrix/coverage.ts, matrix/harness.ts' },
  { path: 'auth/assert-model-allowed.ts', row: 'auth/assert-model-allowed.ts' },
  { path: 'config/define-config.ts', row: 'config/define-config.ts (validateConfig)' },
];


const ALLOWED_ENGINE: readonly AllowedImport[] = [];

const compiledFiles = () => sourceFiles(COMPILED);

describe('compiled gateway code stays off the legacy gateway', () => {

  it('catches legacy gateway imports while allowing shared authentication', () => {
    const root = mkdtempSync(join(tmpdir(), 'gateway-fence-'));
    try {
      mkdirSync(join(root, 'auth'));
      writeFileSync(join(root, 'app.ts'), 'export const createGatewayApp = 1;');
      writeFileSync(join(root, 'auth/assert-model-allowed.ts'), 'export const assertModelAllowed = 1;');
      writeFileSync(join(root, 'auth/index.ts'), 'export const authenticate = 1;');
      const planted = [
        "import { createGatewayApp } from './app.js';",
        "import { assertModelAllowed } from './auth/assert-model-allowed.js';",
        "import { authenticate } from './auth/index.js';",
      ].join('\n');
      const result = legacyImports({ file: join(root, 'probe.ts'), source: planted, table: LEGACY_GATEWAY_MODULES, tableRoot: root });
      assert.deepEqual(result.untraced, []);
      assert.deepEqual(result.violations.map((violation) => violation.name), ['createGatewayApp', 'assertModelAllowed']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('compiled gateway code names no legacy engine symbol', () => {
  it('src/compiled/** imports no retired engine symbol and the allowlist stays empty', () => {
    const results = compiledFiles().map((file) => legacyImports({ file, table: LEGACY_ENGINE_MODULES, tableRoot: ENGINE_SRC, packages: ENGINE_PACKAGE }));
    assert.deepEqual(results.flatMap((result) => result.untraced), [], 'every imported engine name must trace to its declaring module');
    assert.deepEqual(fenceVerdict(results.flatMap((result) => result.violations), ALLOWED_ENGINE), { unexpected: [], stale: [] });
  });

  it('catches the legacy Engine types and a legacy symbol re-exported by the engine barrel', () => {
    const root = mkdtempSync(join(tmpdir(), 'engine-fence-'));
    try {
      writeFileSync(join(root, 'engine.ts'), 'export interface Engine {}\nexport interface CompiledEngine {}');
      writeFileSync(join(root, 'index.ts'), "export type { Engine, CompiledEngine } from './engine.js';");
      const planted = "import type { Engine, CompiledEngine } from '@tokedex/engine';";
      const result = legacyImports({ file: join(root, 'probe.ts'), source: planted,
        table: [{ path: 'engine.ts', names: ['Engine'], row: 'retired facade' }], tableRoot: root,
        packages: { '@tokedex/engine': join(root, 'index.ts') } });
      assert.deepEqual(result.untraced, []);
      assert.deepEqual(result.violations.map((violation) => violation.name), ['Engine']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
