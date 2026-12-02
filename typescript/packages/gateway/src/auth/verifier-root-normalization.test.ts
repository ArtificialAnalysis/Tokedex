// ── THE CROSS-LANGUAGE VERIFIER-ROOT NORMALISATION VECTOR — CANON ────────────
//
// The CASE TABLE lives in the shared vector, not in this file.
//
// THE DATA NOW LIVES IN ONE PLACE, READ BY ALL THREE:
//   conformance/vectors/verifier-root/normalization.json
//   ← this file
//   ← rust/crates/tokedex-gateway/tests/verifier_root_normalization_vector.rs
//   ← python/tests/gateway/auth/test_verifier_root_normalization_vector.py
//
// WHY THAT MATTERS MORE THAN IT LOOKS. This vector exists because three
// languages each did their own root normalisation and nothing forced them to
// agree. Until the shared vector, the case table PINNING that agreement was itself three
// hand-written tables — the same defect one level up, in the guard rather than
// the code, and strictly worse in one respect: the original divergence was
// forced into visibility by a digest mismatch, whereas three test files whose
// coverage drifts apart produce no mismatch at all. Nothing goes red. Adding a
// codepoint here would not have made Rust or Python follow.
//
// AND IT HAD ALREADY HAPPENED. Before the migration, the three tables were
// diffed: all 22 case labels matched, but the root-FILE-carrying-a-NUL case was
// pinned in Rust and Python and ABSENT HERE, in canon. Written in one sitting,
// by one person, deliberately kept in the same order — and still divergent
// within hours. Every case now runs through both surfaces in all three
// languages, so that class of gap is structurally unavailable rather than
// merely currently-absent.
//
// WHAT THIS FILE STILL OWNS: the prose. The reasoning below stays with the
// language; only the case table moved.
//
// ── WHY U+0085 AND U+FEFF ARE NEGATIVES ON PURPOSE ──────────────────────────
//
// Before this rule all three languages trimmed the configured root, with three
// different primitives whose character sets are NOT the same. Measured, per
// codepoint:
//
//     codepoint      TS `.trim()`   Rust `str::trim`   Python `.strip()`
//     U+0085 NEL     kept           STRIPPED           STRIPPED
//     U+FEFF BOM     STRIPPED       kept               kept
//
// A root file saved by a Windows editor carries a BOM. Under the old code TS
// stripped it and the ports did not, so the same configured value produced two
// different HMAC keys and a token minted on the TS gateway was rejected by a
// Rust one. Nothing anywhere tested the trim, in any language, so the drift was
// invisible.
//
// Making all three trim the same exotic set would have left the next reader
// unable to tell intent from artefact, and would only move the disagreement to
// the next codepoint nobody enumerated. A REJECTED root cannot mean two things.
//
// THE SPEC IS CANON HERE, NOT THE INCUMBENT `.trim()`. TypeScript is conformance
// canon for this repo, but its behaviour on these two codepoints was an artefact
// of the ECMAScript WhiteSpace/LineTerminator production — nobody chose it, and
// it is not defensible as an intentional rule for credential material.
//
// CODEPOINTS ARE BUILT NUMERICALLY, from integers in the JSON, never pasted and
// never spelled as backslash escapes. A raw U+FEFF in source is indistinguishable
// from nothing in every editor and every diff, so a future whitespace cleanup
// would silently delete the thing under test. (Escapes are not sufficient
// either.)

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import {
  normalizeVerifierRoot,
  resetVerifierRootForTests,
  verifierRoot,
  VERIFIER_ROOT_DIR_ENV,
  VERIFIER_ROOT_ENV,
  VERIFIER_ROOT_FILE,
} from './verifier-root.js';
import { computeVerifier } from './credential-verifier.js';

// Repo root: auth → src → gateway → packages → typescript → <repo>.
const VECTOR_URL = new URL(
  '../../../../../conformance/vectors/verifier-root/normalization.json',
  import.meta.url
);

interface PaddingCase {
  readonly name: string;
  readonly prefix: readonly number[];
  readonly suffix: readonly number[];
  readonly interiorIndex?: number;
  readonly interior?: readonly number[];
}
interface RejectedCase extends PaddingCase {
  readonly offendingCodepoint: number;
  readonly position: number;
  readonly envPathUnsupported?: readonly string[];
  readonly envPathUnsupportedReason?: string;
}
interface Vector {
  readonly note: string;
  readonly root: string;
  readonly token: string;
  readonly stored: string;
  readonly trimmedCodepoints: readonly number[];
  readonly accepted: readonly PaddingCase[];
  readonly rejected: readonly RejectedCase[];
  readonly malformedOverrides: readonly { readonly name: string; readonly value: string }[];
}

// Read synchronously at module load: the case list drives `it()` generation, so
// it has to exist before `describe` bodies run.
const vector = JSON.parse(readFileSync(fileURLToPath(VECTOR_URL), 'utf8')) as Vector;

const chars = (codepoints: readonly number[]): string =>
  codepoints.map((codepoint) => String.fromCodePoint(codepoint)).join('');

/** Build the raw configured value a case describes. */
function raw(testCase: PaddingCase, root: string): string {
  const body =
    testCase.interiorIndex === undefined
      ? root
      : root.slice(0, testCase.interiorIndex) +
        chars(testCase.interior ?? []) +
        root.slice(testCase.interiorIndex);
  return chars(testCase.prefix) + body + chars(testCase.suffix);
}

/** A throwaway root directory holding `body` as the root file. */
function rootDirContaining(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'verifier-root-normalization-'));
  writeFileSync(join(dir, VERIFIER_ROOT_FILE), body);
  return dir;
}

describe('verifier-root normalisation vector: accepted padding', () => {
  for (const testCase of vector.accepted) {
    it(`normalises, resolves and digests identically: ${testCase.name}`, () => {
      const configured = raw(testCase, vector.root);

      assert.equal(normalizeVerifierRoot(configured, 'vector'), vector.root);
      assert.equal(verifierRoot({ [VERIFIER_ROOT_ENV]: configured }), vector.root);

      // THE DIGEST-PRESERVATION CLAIM, CHECKED RATHER THAN ARGUED.
      //
      // Changing normalisation changes what string the HMAC is keyed on, and a
      // changed key means every stored verifier stops matching. `stored` is not
      // a value produced for this vector — it is the literal the virtual-key
      // vector already pinned for the UNPADDED root, before this rule. If any accepted
      // padding altered the resolved root by one bit, this fails against a value
      // this file did not author.
      assert.equal(
        computeVerifier(vector.token, { [VERIFIER_ROOT_ENV]: configured }),
        vector.stored
      );

      // THE SAME CASE THROUGH THE ROOT FILE. The file path trims too, with the
      // same primitive, so it carried the same divergence and gets the same
      // case — not a smaller version of it.
      const dir = rootDirContaining(configured);
      resetVerifierRootForTests();
      try {
        assert.equal(verifierRoot({ [VERIFIER_ROOT_DIR_ENV]: dir }), vector.root);
      } finally {
        resetVerifierRootForTests();
      }
    });
  }
});

describe('verifier-root normalisation vector: rejected material', () => {
  for (const testCase of vector.rejected) {
    it(`rejects on every surface: ${testCase.name}`, () => {
      const configured = raw(testCase, vector.root);
      const expected = new RegExp(
        `U\\+${testCase.offendingCodepoint.toString(16).toUpperCase().padStart(4, '0')}`
      );

      assert.throws(() => normalizeVerifierRoot(configured, 'vector'), expected);

      // `envPathUnsupported` is declared in the SHARED vector, not skipped
      // quietly in one language's file — so an exemption is a thing every port
      // can see and agree about. Today only Rust claims one (its `set_var`
      // cannot carry a NUL); TypeScript threads an ordinary map, so it runs.
      if (!(testCase.envPathUnsupported ?? []).includes('typescript')) {
        assert.throws(() => verifierRoot({ [VERIFIER_ROOT_ENV]: configured }), expected);
      }

      // The root FILE — a byte stream, so it carries everything the env can and
      // a NUL besides. THIS IS THE CASE CANON WAS MISSING BEFORE THE SHARED VECTOR.
      const dir = rootDirContaining(configured);
      resetVerifierRootForTests();
      try {
        assert.throws(() => verifierRoot({ [VERIFIER_ROOT_DIR_ENV]: dir }), expected);
        // A refused root is never overwritten: the existing verifiers were
        // computed under whatever is in there.
        assert.equal(readFileSync(join(dir, VERIFIER_ROOT_FILE), 'utf8'), configured);
      } finally {
        resetVerifierRootForTests();
      }
    });
  }


  it('never echoes the root material in the rejection message', () => {
    // The root is key material. A configuration error that prints it turns a
    // log line into a disclosure.
    for (const testCase of vector.rejected) {
      const error = captureError(() =>
        verifierRoot({ [VERIFIER_ROOT_ENV]: raw(testCase, vector.root) })
      ).message;
      assert.equal(error.includes(vector.root), false, testCase.name);
      assert.equal(error.includes('a'.repeat(16)), false, testCase.name);
    }
  });
});

// ── THE ENV OVERRIDE GETS THE FILE ROOT'S FORMAT CHECK ───────────────────────
//
// Recorded as a decision, not left silent. `TOKEDEX_VERIFIER_ROOT` supplies
// the same thing `verifier-root.key` supplies — the HMAC key every stored
// verifier is computed under — so it gets the same 64-lowercase-hex check. See
// the rationale on `assertHexRoot` in `verifier-root.ts`. This is a BREAKING
// change for an install that set the variable to an arbitrary string; it is free
// only because nothing is deployed.
describe('verifier-root normalisation vector: env override format check', () => {
  for (const testCase of vector.malformedOverrides) {
    it(`refuses a non-64-lowercase-hex override: ${testCase.name}`, () => {
      const error = captureError(() => verifierRoot({ [VERIFIER_ROOT_ENV]: testCase.value }));
      assert.match(error.message, /does not contain a 256-bit hex key/);
      assert.equal(error.message.includes(testCase.value), false, 'must not echo the value');
    });
  }

  it('still treats an all-whitespace override as absent, not as malformed', () => {
    // Falling through to the file root is the pre-rule behaviour and stays: an
    // empty-ish env var is "not configured here", which is different from
    // "configured wrongly". Proven by the file root actually being created.
    const dir = mkdtempSync(join(tmpdir(), 'verifier-root-normalization-empty-'));
    resetVerifierRootForTests();
    try {
      const resolved = verifierRoot({
        [VERIFIER_ROOT_ENV]: chars(vector.trimmedCodepoints),
        [VERIFIER_ROOT_DIR_ENV]: dir,
      });
      assert.match(resolved, /^[0-9a-f]{64}$/);
      assert.equal(readFileSync(join(dir, VERIFIER_ROOT_FILE), 'utf8'), resolved);
    } finally {
      resetVerifierRootForTests();
    }
  });
});

describe('verifier-root normalisation vector: the vector itself', () => {
  // Guard the guard. Every assertion above is a loop over the JSON, so an empty
  // or truncated vector file would make this whole suite pass while testing
  // nothing — the vacuous-green failure this repo has already had twice.
  //
  // MINIMUMS, NOT EXACT COUNTS, AND THAT IS DELIBERATE. An exact count would
  // mean adding one case to the shared JSON breaks three test files until all
  // three are edited — which is most of the coupling the shared vector exists to remove. A
  // floor still catches the failure this guards (an empty or truncated vector
  // silently collecting zero cases) while letting a one-file edit propagate to
  // all three suites, which is the whole point.
  it('carries the full case table, not a truncated one', () => {
    assert.ok(vector.accepted.length >= 6, `accepted: ${vector.accepted.length}`);
    assert.ok(vector.rejected.length >= 10, `rejected: ${vector.rejected.length}`);
    assert.ok(vector.malformedOverrides.length >= 6);
    assert.deepEqual([...vector.trimmedCodepoints], [9, 10, 13, 32]);
    assert.match(vector.root, /^[0-9a-f]{64}$/);
    assert.match(vector.stored, /^hmac1:v1:[0-9a-f]{64}$/);
  });

  it('still pins U+0085 and U+FEFF as NEGATIVES — the two that actually diverged', () => {
    // Named explicitly rather than left to the count: these two are the reason
    // the vector exists, and a future edit that reclassified either as accepted
    // would otherwise keep every other assertion green.
    const rejectedCodepoints = new Set(vector.rejected.map((c) => c.offendingCodepoint));
    assert.equal(rejectedCodepoints.has(0x85), true, 'U+0085 NEL must be a negative');
    assert.equal(rejectedCodepoints.has(0xfeff), true, 'U+FEFF BOM must be a negative');
    const acceptedCodepoints = new Set(
      vector.accepted.flatMap((c) => [...c.prefix, ...c.suffix, ...(c.interior ?? [])])
    );
    assert.equal(acceptedCodepoints.has(0x85), false);
    assert.equal(acceptedCodepoints.has(0xfeff), false);
  });
});

function captureError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a throw, got none');
}
