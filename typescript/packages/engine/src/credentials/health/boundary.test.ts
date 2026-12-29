import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The lint-enforced module boundary ("the teeth"). `credentials/health/` may
// import from `@tokedex/core` (types, + subpaths) and ITSELF (`./…`), and
// nothing else. A module *can* physically reach a gateway internal; this guard
// turns "package-clean" from a promise into a checked contract, so extraction
// later stays a free `git mv`.
//
// This is a STRUCTURAL guard (green when the module is clean) — its teeth are
// the planted-violation cases below, which prove the
// detector catches every escape form rather than passing vacuously.
//
// Stays a SOURCE-SCAN, NOT dependency-cruiser: a dep-cruiser config would couple
// to the gateway and undercut the free-`git mv` goal. The TS-compiler-API AST
// version is the documented extraction-day upgrade, not a P1 blocker.

const HEALTH_DIR = fileURLToPath(new URL('./', import.meta.url));

// Extract the module specifier from every import FORM: static `import … from`,
// re-export `export … from`, bare side-effect `import '…'`, dynamic
// `import('…')`, and `require('…')`. Missing any arm is a hole an escape could
// slip through — each has a teeth-test below.
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const arms = [
    /(?:import|export)\s+(?:type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/g, // static import / re-export
    /import\s+['"]([^'"]+)['"]/g, // bare side-effect import
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic import()
    /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // require()
  ];
  for (const arm of arms) for (const m of source.matchAll(arm)) if (m[1] !== undefined) specs.push(m[1]);
  return specs;
}

// The ONE allow-rule: `@tokedex/core` (+ subpaths) or a same-module relative
// (`./…`). A `../…` escapes the module → forbidden. A bare package → forbidden.
function isAllowed(spec: string): boolean {
  if (spec === '@tokedex/core' || spec.startsWith('@tokedex/core/')) return true;
  if (spec.startsWith('./')) return true;
  return false;
}

// RECURSIVE walk so a future `credentials/health/` subdirectory is also fenced.
function moduleSourceFiles(dir: string = HEALTH_DIR): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...moduleSourceFiles(full));
    else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts')) out.push(full);
  }
  return out.sort();
}

describe('router module boundary (lint-fence)', () => {
  it('every router source file (recursively) imports ONLY @tokedex/core + itself', () => {
    const violations: string[] = [];
    for (const file of moduleSourceFiles()) {
      const rel = file.slice(HEALTH_DIR.length);
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!isAllowed(spec)) violations.push(`${rel} → ${spec}`);
      }
    }
    assert.deepEqual(violations, [], `credentials/health/ must not import outside @tokedex/core + itself:\n${violations.join('\n')}`);
  });

  it('proves teeth: FLAGS planted static / bare gateway-internal + third-party imports', () => {
    const planted = [
      `import { GatewayError } from '../../contracts/errors.js';`, // static escape
      `import '../config/load.js';`, // bare side-effect escape
      `import { Hono } from 'hono';`, // bare third-party
      `import type { HealthSnapshot } from './types.js';`, // legal
      `import type { Route } from '@tokedex/core';`, // legal
    ].join('\n');
    const flagged = importSpecifiers(planted).filter((s) => !isAllowed(s));
    assert.deepEqual(flagged.sort(), ['../../contracts/errors.js', '../config/load.js', 'hono']);
  });

  it('proves teeth: FLAGS a planted DYNAMIC import() escape', () => {
    const planted = `const m = await import('../config/load.js'); const ok = await import('./types.js');`;
    const flagged = importSpecifiers(planted).filter((s) => !isAllowed(s));
    assert.deepEqual(flagged, ['../config/load.js']);
  });

  it('proves teeth: FLAGS a planted require() escape', () => {
    const planted = `const x = require('../../contracts/errors.js'); const y = require('node:fs');`;
    const flagged = importSpecifiers(planted).filter((s) => !isAllowed(s));
    assert.deepEqual(flagged.sort(), ['../../contracts/errors.js', 'node:fs']);
  });

  it('the allow-rule accepts core subpaths and same-dir relatives, rejects escapes', () => {
    assert.equal(isAllowed('@tokedex/core'), true);
    assert.equal(isAllowed('@tokedex/core/provider-utils'), true);
    assert.equal(isAllowed('./types.js'), true);
    assert.equal(isAllowed('../config/routing-config.js'), false);
    assert.equal(isAllowed('../../core/src/router.js'), false);
    assert.equal(isAllowed('hono'), false);
  });
});
