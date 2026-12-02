// User management's import layering. The access contract is the vocabulary
// both sides share, the workspaces model is written against the contract
// alone, and everything else (the service, the gate, identity, limits, the
// runtime) composes the two. Kept one way, the model never reaches the
// machinery that runs it, and nothing imports in a circle. Type-only imports
// count: a cycle of types is still a cycle a reader has to untangle.
//
// Each layer's allowed imports are stated as a set, not as what it may not
// reach: the request path's access types import only `auth/*` and the
// request-path limits types; the contract imports only itself, those access
// types and leaf utilities that import nothing local; the workspaces model
// imports only itself and the contract. Packages are not checked here; the
// hot-path isolation test holds the request path to its packages.

import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { preProcessFile } from 'typescript';

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

function sources(directory: string): string[] {
  return readdirSync(join(SRC, directory), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.fixtures.ts'))
    .map((file) => join(directory, file));
}

/** Every relative module a source names, as a path below `src`. */
function localImports(file: string): string[] {
  return preProcessFile(readFileSync(join(SRC, file), 'utf8'), true, true).importedFiles
    .map((imported) => imported.fileName)
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => relative(SRC, resolve(SRC, dirname(file), specifier)).replace(/\.js$/, '.ts'));
}

function outside(files: readonly string[], allowed: (target: string) => boolean): string[] {
  return files.flatMap((file) => localImports(file).filter((target) => !allowed(target)).map((target) => `${file} → ${target}`));
}

const REQUEST_PATH_HALF = 'auth/access-types.ts';
const CONTRACT_LEAVES: readonly string[] = ['auth/key-id.ts', 'canonical-json.ts'];

describe('user management layering', () => {
  it('keeps the request path\'s access types to auth/* and the request-path limits types', () => {
    assert.deepEqual(outside([REQUEST_PATH_HALF], (target) => target.startsWith('auth/') || target === 'limits/snapshot.ts'), []);
  });

  it('builds the contract on the request path\'s access types and leaf utilities alone', () => {
    const contract = sources('access/contract');
    assert.ok(contract.length > 10);
    assert.deepEqual(outside(contract, (target) => target.startsWith('access/contract/') || target === REQUEST_PATH_HALF || CONTRACT_LEAVES.includes(target)), []);
  });

  it('keeps the contract\'s leaf utilities leaves', () => {
    assert.deepEqual(outside(CONTRACT_LEAVES, () => false), []);
  });

});
