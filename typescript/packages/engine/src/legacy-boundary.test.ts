import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  ENGINE_SRC,
  LEGACY_ENGINE_MODULES,
  fenceVerdict,
  legacyImports,
  sourceFiles,
  type AllowedImport,
} from './legacy-boundary.fixtures.js';

// The compiled catalogue, continuation and the SDK's single-response checks.
// They must not import the retired serving engine.
const COMPILED_ENGINE = /\/(?:catalogue\/compiled-[^/]+|continuation\/.+|execution\/.+)\.ts$/u;

// Compiled engine code needs no legacy module today, so nothing is allowed.
const ALLOWED: readonly AllowedImport[] = [];

const check = (file: string, source?: string) =>
  legacyImports({ file, ...(source === undefined ? {} : { source }), table: LEGACY_ENGINE_MODULES, tableRoot: ENGINE_SRC });

describe('compiled engine code stays off the legacy engine', () => {
  it('imports no retired serving module, and the allowlist only shrinks', () => {
    const files = sourceFiles(ENGINE_SRC, (path) => COMPILED_ENGINE.test(path));
    assert.ok(files.length >= 15, `found only ${files.length} compiled engine files`);
    const results = files.map((file) => check(file));
    assert.deepEqual(results.flatMap((result) => result.untraced), [], 'every imported name must trace to its declaring module');
    assert.deepEqual(fenceVerdict(results.flatMap((result) => result.violations), ALLOWED), { unexpected: [], stale: [] });
  });

  it('catches a legacy module imported directly, through a kept barrel, by name, or dynamically', () => {
    const file = join(ENGINE_SRC, 'catalogue/compiled-probe.ts');
    const planted = [
      "import { resolveGroupName } from '../resolve/registry.js';",
      "import { select } from '../router/select.js';",
      "import type { HealthTracker } from '../router/index.js';",
      "import type { EngineOptions, CompiledEngineOptions } from '../engine.js';",
      "const plan = await import('../dialects/plan.js');",
      "import '../policy/index.js';",
      "import { fidelityReportHeader } from '../dialects/fidelity.js';",
    ].join('\n');
    assert.deepEqual(check(file, planted).violations.map((violation) => `${violation.name} from ${violation.module}`), [
      'resolveGroupName from packages/engine/src/resolve/registry.ts',
      'select from packages/engine/src/router/select.ts',
      'EngineOptions from packages/engine/src/engine.ts',
      '* from packages/engine/src/policy/index.ts',
      '* from packages/engine/src/dialects/plan.ts',
    ]);
  });

  it('catches a legacy symbol a kept module exports again under its own binding', () => {
    const root = mkdtempSync(join(tmpdir(), 'legacy-boundary-'));
    try {
      mkdirSync(join(root, 'legacy'));
      writeFileSync(join(root, 'legacy/thing.ts'), 'export const legacyThing = 1;\nexport type LegacyType = number;\nexport default function legacyDefault() {}\n');
      writeFileSync(join(root, 'mixed.ts'), 'export const LegacyName = 1;\nexport const KeptName = 2;\n');
      writeFileSync(join(root, 'mid.ts'), "export { legacyThing, default } from './legacy/thing.js';\n");
      writeFileSync(join(root, 'barrel.ts'), [
        "import * as ns from './legacy/thing.js';",
        "import def, { legacyThing, type LegacyType } from './legacy/thing.js';",
        'export { ns, def };',
        'export const rebound = legacyThing;',
        'export const annotated: number = legacyThing;',
        'export type ReboundType = LegacyType;',
        "import midDefault, { legacyThing as viaMid } from './mid.js';",
        'export const twoHop = viaMid;',
        'export const twoHopDefault = midDefault;',
        "export { legacyThing as named } from './legacy/thing.js';",
        "import * as mixedNs from './mixed.js';",
        "export { mixedNs };",
        "export { KeptName } from './mixed.js';",
        'export const kept = 1;',
      ].join('\n'));
      const { violations, untraced } = legacyImports({
        file: join(root, 'user.ts'),
        source: "import { ns, def, rebound, annotated, type ReboundType, twoHop, twoHopDefault, named, mixedNs, KeptName, kept } from './barrel.js';",
        table: [{ path: 'legacy/', row: 'planted' }, { path: 'mixed.ts', names: ['LegacyName'], row: 'planted' }],
        tableRoot: root,
      });
      assert.deepEqual(untraced, []);
      assert.deepEqual(violations.map((violation) => violation.name), ['ns', 'def', 'rebound', 'annotated', 'ReboundType', 'twoHop', 'twoHopDefault', 'named', 'mixedNs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails an allowlist entry that nothing needs any more', () => {
    const stale = { file: 'packages/engine/src/catalogue/compiled-groups.ts', module: 'packages/engine/src/resolve/registry.ts', name: 'resolveGroupName', until: 'test' };
    assert.deepEqual(fenceVerdict([], [stale]).stale, [
      'packages/engine/src/catalogue/compiled-groups.ts imports resolveGroupName from packages/engine/src/resolve/registry.ts: nothing needs this entry any more, delete it',
    ]);
  });
});
