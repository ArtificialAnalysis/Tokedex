// Precedence unit for the GLOBAL observability switch: built-in default (ON)
// < config file (`server.observability.enabled`) < `TOKEDEX_*` env
// (`TOKEDEX_OBSERVABILITY`, alias `TOKEDEX_OBSERVABILITY_STORE`). TS is the
// conformance canon — the Rust/Python ports mirror this exact precedence, and the
// same cases are driven from the shared golden at the bottom of this file.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  OBSERVABILITY_ENV_VAR,
  OBSERVABILITY_ENV_VAR_ALIAS,
  observabilityEnvWarning,
  resolveObservabilityEnabled,
} from './index.js';

describe('observability store alias — env override wins, config is the fallback', () => {

  it('env present + falsy → OFF, overriding a config that says on (explicit operator override)', () => {
    assert.equal(resolveObservabilityEnabled({ TOKEDEX_OBSERVABILITY_STORE: '0' }, true).enabled, false);
    assert.equal(resolveObservabilityEnabled({ TOKEDEX_OBSERVABILITY_STORE: 'false' }, true).enabled, false);
    assert.equal(resolveObservabilityEnabled({ TOKEDEX_OBSERVABILITY_STORE: 'nope' }, true).enabled, false);
  });

  it('env unset or empty → the config value decides', () => {
    assert.equal(resolveObservabilityEnabled({}, true).enabled, true);
    assert.equal(resolveObservabilityEnabled({}, false).enabled, false);
    // An empty string is NOT "present" — it falls through to config.
    assert.equal(resolveObservabilityEnabled({ TOKEDEX_OBSERVABILITY_STORE: '' }, true).enabled, true);
    assert.equal(resolveObservabilityEnabled({ TOKEDEX_OBSERVABILITY_STORE: '   ' }, true).enabled, true);
  });

});

describe('resolveObservabilityEnabled — the resolved value AND which layer decided', () => {
  it('a fresh gateway (no env, no config key) is ON by default', () => {
    assert.deepEqual(resolveObservabilityEnabled({}, undefined), { enabled: true, source: 'default' });
  });



  it('the retained alias still works, and the canonical var wins when both are set', () => {
    assert.deepEqual(resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR_ALIAS]: 'off' }, undefined), {
      enabled: false,
      source: 'env',
    });
    assert.deepEqual(
      resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: '1', [OBSERVABILITY_ENV_VAR_ALIAS]: '0' }, undefined),
      { enabled: true, source: 'env' }
    );
    // ...and in the other direction, so it is precedence, not truthiness.
    assert.deepEqual(
      resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: '0', [OBSERVABILITY_ENV_VAR_ALIAS]: '1' }, undefined),
      { enabled: false, source: 'env' }
    );
  });

  it('values are trimmed and case-folded', () => {
    assert.deepEqual(resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: '  TRUE  ' }, undefined), {
      enabled: true,
      source: 'env',
    });
  });

  it('a blank env value is not "present" — it falls through to the next layer', () => {
    assert.deepEqual(resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: '' }, false), {
      enabled: false,
      source: 'config',
    });
    assert.deepEqual(resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: '   ' }, undefined), {
      enabled: true,
      source: 'default',
    });
  });

  it('an unrecognized non-empty value DISABLES (present-decides) and is warned about exactly once', () => {
    assert.deepEqual(resolveObservabilityEnabled({ [OBSERVABILITY_ENV_VAR]: 'treu' }, true), {
      enabled: false,
      source: 'env',
    });
    const warning = observabilityEnvWarning({ [OBSERVABILITY_ENV_VAR]: 'treu' });
    assert.ok(warning !== undefined, 'a typo silently turning recording off must be surfaced');
    assert.match(warning, /TOKEDEX_OBSERVABILITY="treu"/);
    assert.match(warning, /DISABLED/);
  });


});

// ── The shared cross-language golden ───────────────────────────────────────
// The same JSON the Rust and Python ports drive. Proving it consumable here is
// what makes TS the canon rather than merely the first implementation.

// store → observability → src → gateway → packages → typescript → <repo root>
const HERE = dirname(fileURLToPath(import.meta.url));
// Overridable via `TOKEDEX_CONFORMANCE_VECTORS` (the same env seam the Python
// loader honors) so a negative test can point at a mutated COPY in a tempdir
// rather than writing to the real, generator-owned, untracked golden.
const VECTORS_ROOT =
  process.env.TOKEDEX_CONFORMANCE_VECTORS ?? join(HERE, '..', '..', '..', '..', '..', '..', 'conformance', 'vectors');
const VECTOR_PATH = join(VECTORS_ROOT, 'observability', 'default-enablement.json');

interface EnablementVectors {
  readonly envVar: string;
  readonly envVarAlias: string;
  readonly configKey: string;
  readonly truthy: ReadonlyArray<string>;
  readonly falsy: ReadonlyArray<string>;
  readonly cases: ReadonlyArray<{
    readonly name: string;
    readonly env: Readonly<Record<string, string>>;
    readonly configEnabled: boolean | null;
    readonly expected: { readonly enabled: boolean; readonly source: string; readonly warns?: boolean };
  }>;
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as EnablementVectors;

describe('observability/default-enablement.json conformance vectors', () => {
  it('the golden pins the names this implementation uses', () => {
    assert.equal(vectors.envVar, OBSERVABILITY_ENV_VAR);
    assert.equal(vectors.envVarAlias, OBSERVABILITY_ENV_VAR_ALIAS);
    assert.equal(vectors.configKey, 'server.observability.enabled');
    assert.deepEqual([...vectors.truthy], ['1', 'true', 'yes', 'on']);
    assert.deepEqual([...vectors.falsy], ['0', 'false', 'no', 'off']);
    // Required-case-NAMES, deliberately no count (see conformance/VECTORS.md,
    // "Guarding the cases themselves"). These four are the decisions the default-on change
    // made — default-ON, config-beats-default, env-beats-config, and the retained
    // alias — as opposed to the rest of the matrix, which is coverage breadth.
    const names = new Set(vectors.cases.map((c) => c.name));
    for (const required of [
      'fresh-default-no-env-no-config',
      'config-false-opts-out',
      'env-falsy-overrides-config-true',
      'alias-env-falsy-still-works',
    ]) {
      assert.ok(names.has(required), `the golden must keep the ${required} case`);
    }
  });

  for (const testCase of vectors.cases) {
    it(`case ${testCase.name}`, () => {
      // `null` means the config key is ABSENT, not `false`.
      const configEnabled = testCase.configEnabled ?? undefined;
      const resolved = resolveObservabilityEnabled(testCase.env, configEnabled);
      assert.deepEqual(resolved, { enabled: testCase.expected.enabled, source: testCase.expected.source });
      // The warning COUNT is pinned; its text deliberately is not.
      assert.equal(
        observabilityEnvWarning(testCase.env) !== undefined,
        testCase.expected.warns === true,
        'startup-warning expectation'
      );
    });
  }
});
