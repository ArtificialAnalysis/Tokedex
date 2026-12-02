// Each language's credential-envelope tests load the shared vectors and run
// every case, so a vector edit is checked in all three. What a green build
// would not show is a language that stops loading a vector: its other tests
// still pass. This holds every vector in conformance/vectors/credential-envelope
// to a test that names it, in a string literal, in each language that must
// consume it. Comments are stripped first, so neither a comment that names the
// vector nor a commented-out loader counts: neither loads anything.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const VECTORS = join(ROOT, 'conformance/vectors/credential-envelope');
const SELF = fileURLToPath(import.meta.url);

/** Where each language keeps the tests that consume the vectors, and their source extension. */
const TEST_ROOTS = {
  typescript: { root: 'typescript/packages/credential-envelope/src', extension: '.ts' },
  python: { root: 'python/tests/credential_envelope', extension: '.py' },
  rust: { root: 'rust/crates/tokedex-credential-envelope/tests', extension: '.rs' },
} as const;
type Language = keyof typeof TEST_ROOTS;
const LANGUAGES = Object.keys(TEST_ROOTS) as Language[];

/**
 * Who must consume each vector; any other vector, every language.
 * TypeScript produces `sealed-envelope.json`, so only the ports read it back.
 */
const CONSUMERS: Readonly<Record<string, readonly Language[]>> = {
  'sealed-envelope.json': ['python', 'rust'],
};

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** Case arrays anywhere in a vector, by dotted path: `{cases: [...]}` and `{aad: {positive: [...]}}` alike. */
function caseCounts(node: unknown, prefix = ''): Record<string, number> {
  if (Array.isArray(node)) return node.length > 0 && typeof node[0] === 'object' && node[0] !== null ? { [prefix]: node.length } : {};
  if (node === null || typeof node !== 'object') return {};
  return Object.assign({}, ...Object.entries(node).map(([key, child]) => caseCounts(child, prefix ? `${prefix}.${key}` : key))) as Record<string, number>;
}

/**
 * Each language's string literals (group 1) and comments, in the order a scan
 * meets them, so a quote inside a comment opens no literal and a comment marker
 * inside a literal opens no comment. Python's triple-quoted strings are its
 * docstrings, so they count as comments. Rust's raw strings and char literals
 * are matched whole, so the quotes inside them open no literal.
 */
const LEXICONS: Readonly<Record<Language, RegExp>> = {
  typescript: /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
  python: /"""[\s\S]*?"""|'''[\s\S]*?'''|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|#[^\n]*/gu,
  rust: /((?<!\w)b?r(#*)"[\s\S]*?"\2|"(?:[^"\\]|\\.)*"|'(?:[^'\\\n]|\\.)')|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
};

/** A source with its comments removed and its string literals kept. */
function withoutComments(language: Language, text: string): string {
  return text.replace(LEXICONS[language], (_match, literal: string | undefined) => literal ?? ' ');
}

/** The vector named in a string literal, alone or as the last segment of a path. */
function literalNaming(name: string): RegExp {
  return new RegExp(`['"](?:[^'"\\n]*/)?${name.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}['"]`, 'u');
}

/** Every test source under a language's root, except this file, without its comments. */
function sources(language: Language): string[] {
  const { root, extension } = TEST_ROOTS[language];
  return files(join(ROOT, root))
    .filter((path) => path.endsWith(extension) && path !== SELF)
    .map((path) => withoutComments(language, readFileSync(path, 'utf8')));
}

const vectors = readdirSync(VECTORS).filter((name) => name.endsWith('.json')).sort();

describe('credential-envelope vectors', () => {
  it('exist and hold cases', () => {
    assert.ok(vectors.length > 0, `no vectors under ${VECTORS}`);
    for (const name of vectors) {
      const counts = Object.values(caseCounts(JSON.parse(readFileSync(join(VECTORS, name), 'utf8'))));
      assert.ok(counts.reduce((sum, count) => sum + count, 0) > 0, `${name} holds no cases`);
    }
  });

  it('have a test root in every language', () => {
    for (const language of LANGUAGES) assert.ok(existsSync(join(ROOT, TEST_ROOTS[language].root)), `${TEST_ROOTS[language].root} is gone`);
  });

  it.each(vectors)('%s is loaded by a test in every language that must read it', (name) => {
    const naming = literalNaming(name);
    const missing = (CONSUMERS[name] ?? LANGUAGES).filter((language) => !sources(language).some((text) => naming.test(text)));
    assert.deepEqual(missing, [], `${name} is not loaded by a test under ${missing.map((language) => TEST_ROOTS[language].root).join(', ')}`);
  });
});
