// Every secret path is ABSOLUTE or REFUSES, under every shape $HOME can take
// (a defect that once SHIPPED on origin/main).
//
// WHY A MATRIX AND NOT A CASE. The Rust sibling of this bug had a pin asserting
// `is_absolute()` — the right property — that ran only under an absolute $HOME.
// It passed while the property stayed violable under conditions it never set. An
// assertion that is never REACHED looks exactly like coverage, because the words
// in it are the words you would want to see. So: a pin asserting a property must
// enumerate the conditions under which that property could fail.
//
// WHY ALL THREE PATHS. `defaultStorePath()` is the root of three secret-path
// resolutions — the store (master key, provider keys, virtual keys), the
// fingerprint key (`<dir>/events`), and the VERIFIER ROOT (`<dir>/auth`, the key
// that authenticates every virtual key). Both of the latter two carefully guard
// their OWN env overrides against empty and then inherit this one unguarded:
// local correctness does not compose when a shared dependency is wrong.

import { strict as assert } from 'node:assert';
import { isAbsolute } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { defaultStorePath } from './store.js';
import { defaultFingerprintKeyDir } from '../fingerprint-key.js';
import { defaultVerifierRootDir } from '../auth/verifier-root.js';

// The shapes $HOME actually takes. `empty` is what template substitution
// produces from a missing variable (`docker run -e HOME=`, k8s `value: ""`,
// systemd `Environment="HOME="`); `relative` is `ENV HOME=app` without the
// leading slash. Node treats UNSET as safe (passwd fallback), which is precisely
// why the empty case survived review.
const HOME_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ['absolute', '/tmp/aa-home'],
  ['empty', ''],
  ['relative', 'relhome'],
  ['dot', '.'],
];

const ORIGINAL = process.env.HOME;
// SAVE AND RESTORE, not delete. The suite preload pins
// `TOKEDEX_VERIFIER_ROOT_DIR` to an uncreatable path so no test can fall back
// to the real state directory; deleting it here would remove that trap for every
// suite that runs after this file in the same process. The cases still clear it
// while they run, because the override masks the resolution under test.
const ORIGINAL_VERIFIER_ROOT_DIR = process.env.TOKEDEX_VERIFIER_ROOT_DIR;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL;
  delete process.env.TOKEDEX_CONTROL_JOURNAL_DIR;
  if (ORIGINAL_VERIFIER_ROOT_DIR === undefined) delete process.env.TOKEDEX_VERIFIER_ROOT_DIR;
  else process.env.TOKEDEX_VERIFIER_ROOT_DIR = ORIGINAL_VERIFIER_ROOT_DIR;
});

describe('secret paths: absolute or refuse, for every $HOME shape', () => {
  for (const [label, home] of HOME_SHAPES) {
    it(`resolves absolutely or throws when HOME is ${label}`, () => {
      process.env.HOME = home;
      // The dir overrides would mask the resolution under test.
      delete process.env.TOKEDEX_CONTROL_JOURNAL_DIR;
      delete process.env.TOKEDEX_VERIFIER_ROOT_DIR;

      for (const [name, resolve] of [
        ['store', () => defaultStorePath()],
        ['fingerprint key dir', () => defaultFingerprintKeyDir(process.env)],
        ['verifier root dir', () => defaultVerifierRootDir(process.env)],
      ] as ReadonlyArray<readonly [string, () => string]>) {
        let resolved: string;
        try {
          resolved = resolve();
        } catch {
          continue; // refusing is the other acceptable answer
        }
        assert.ok(
          isAbsolute(resolved),
          `HOME=${label}: ${name} resolved to a RELATIVE secret path (${resolved}) — ` +
            `a \`cd\` would change where credentials are read from and written to`
        );
      }
    });
  }

  // Non-vacuity: the matrix must actually reach the refusing branch, or it could
  // pass by never resolving anything at all.
  it('really refuses, rather than passing because nothing resolved', () => {
    process.env.HOME = 'relhome';
    assert.throws(() => defaultStorePath(), /not absolute/, 'a relative $HOME must be refused');
    process.env.HOME = '';
    assert.throws(() => defaultStorePath(), /empty/, 'an empty $HOME must be refused');
  });
});
