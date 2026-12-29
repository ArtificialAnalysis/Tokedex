import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { preProcessFile } from 'typescript';
import { CONTROLLER_HOSTS } from './controller-hosts.fixtures.js';
import { createControlPlaneApp } from './router.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import { createMutationCoordinator } from './mutation-coordinator.js';
import { masterGatedRoot } from './master-gated.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';

// HOT-PATH ISOLATION GATE (roadmap §Hot-path isolation gate). Two proofs:
//  (1) STATIC — the inference/data-plane module graph (rooted at compiled/app.ts) never
//      imports the control journal / mutation coordinator / events API / offline
//      audit. So no request-path code can even reach the journal.
//  (2) RUNTIME — a BLOCKED (degraded) journal, which makes control MUTATIONS
//      fail closed, leaves inference (`/v1/models`) byte-identical. All journal
//      waits are confined to control mutations, never the request path.

const SRC = dirname(dirname(fileURLToPath(import.meta.url))); // .../gateway/src
// User Management code (`access/`) is control-side: the request path may know
// access keys only through `auth/*`, and reads a prebuilt snapshot rather
// than a store.
const FORBIDDEN = ['control-plane/journal', 'mutation-coordinator', 'events-api', 'offline-audit', 'runtime/backends', '/access/'];
// Bare specifiers the request path must never import: the state adapters and
// their drivers reach the gateway only through the composition root, so an
// embedded gateway (and the published embed API) loads no database client;
// the OpenID Connect client is sign-in's alone, never a request's; and the
// mail library is spend alerts', loaded on their first email.
const FORBIDDEN_SPECIFIERS = ['@tokedex/adapter-postgres', '@tokedex/adapter-redis', 'kysely', 'pg', 'ioredis', 'node:sqlite', 'oauth4webapi', 'nodemailer'];

// Every module a source names: `import … from`, side-effect `import '…'`,
// type-only, `export … from` and dynamic `import('…')`. The TypeScript
// preprocessor reads them, so a comment or a string is never taken for an edge.
function moduleSpecifiers(source: string): string[] {
  return preProcessFile(source, true, true).importedFiles.map((file) => file.fileName);
}

// Follow relative imports transitively from a root file. Each reached module
// maps to the module that first imported it, so a finding can name its chain.
function reachableFrom(rootPath: string): Map<string, string | undefined> {
  const parents = new Map<string, string | undefined>();
  const stack: Array<{ readonly spec: string; readonly parent: string | undefined }> = [{ spec: rootPath, parent: undefined }];
  while (stack.length > 0) {
    const { spec, parent } = stack.pop()!;
    const resolved = resolveModule(spec);
    if (resolved === undefined || parents.has(resolved)) continue;
    parents.set(resolved, parent);
    for (const specifier of moduleSpecifiers(readFileSync(resolved, 'utf8'))) {
      if (specifier.startsWith('.')) stack.push({ spec: resolve(dirname(resolved), specifier), parent: resolved });
    }
  }
  return parents;
}

function importChain(parents: ReadonlyMap<string, string | undefined>, file: string, base: string): string {
  const links: string[] = [];
  for (let current: string | undefined = file; current !== undefined; current = parents.get(current)) {
    links.unshift(relative(base, current));
  }
  return links.join(' → ');
}

// Reached modules whose path names a forbidden control-plane module. Matched
// against the path below `base` (with a leading slash, so `/access/` means a
// directory), never the checkout's absolute location.
function forbiddenModules(rootPath: string, base: string): string[] {
  const parents = reachableFrom(rootPath);
  return [...parents.keys()].flatMap((file) => FORBIDDEN
    .filter((forbidden) => `/${relative(base, file)}`.includes(forbidden))
    .map((forbidden) => `${forbidden}: ${importChain(parents, file, base)}`));
}

// Reached modules that import a forbidden state adapter or database driver.
function forbiddenSpecifiers(rootPath: string, base: string): string[] {
  const parents = reachableFrom(rootPath);
  return [...parents.keys()].flatMap((file) => moduleSpecifiers(readFileSync(file, 'utf8'))
    .filter((specifier) => FORBIDDEN_SPECIFIERS.some((forbidden) => specifier === forbidden || specifier.startsWith(`${forbidden}/`)))
    .map((specifier) => `${specifier}: ${importChain(parents, file, base)}`));
}

// What a root names from the control plane itself: the root file and every
// module in the folder that shares its name, which holds its parts.
function controlPlaneImports(rootPath: string, base: string): string[] {
  const parts = rootPath.replace(/\.ts$/u, '');
  const files = readdirSync(parts, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  assert.ok(files.length > 0, `${relative(base, parts)}/ holds the parts of ${relative(base, rootPath)}`);
  return [rootPath, ...files.map((file) => join(parts, file))].flatMap((file) => moduleSpecifiers(readFileSync(file, 'utf8'))
    .filter((specifier) => specifier.includes('control-plane'))
    .map((specifier) => `${relative(base, file)} imports ${specifier}`));
}

// `.js` specifiers map to the `.ts` source in this ESM/tsx setup.
function resolveModule(spec: string): string | undefined {
  const candidates = [spec, spec.replace(/\.js$/, '.ts'), `${spec}.ts`, join(spec, 'index.ts')];
  for (const c of candidates) {
    try {
      readFileSync(c, 'utf8');
      return c;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

describe('hot-path isolation: the import scanner', () => {
  it('follows side-effect, re-exported and dynamic imports, and ignores comments', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'aa-hotpath-scanner-'));
    try {
      const write = (path: string, source: string): void => {
        mkdirSync(dirname(join(fixture, path)), { recursive: true });
        writeFileSync(join(fixture, path), source);
      };
      // The side-effect import comes first: a scan that reads only `… from`
      // edges runs past it to the next `from` and never sees it.
      write('entry.ts', [
        "// import './commented.js';",
        "import './side-effect.js';",
        "import { value } from './plain.js';",
        "export { other } from './reexported.js';",
        "export const lazy = () => import('./dynamic.js');",
        'export const x = value;',
      ].join('\n'));
      write('side-effect.ts', "import './control-plane/journal/active.js';\nimport 'pg';\n");
      write('control-plane/journal/active.ts', 'export {};\n');
      // The request path's own access types are allowed; the control-side
      // contract beside them is not.
      write('plain.ts', "import type { T } from './auth/access-types.js';\nexport const plain = 1;\n");
      write('auth/access-types.ts', "import type { U } from '../access/contract/index.js';\nimport 'node:sqlite';\nexport type T = U;\n");
      write('access/contract/index.ts', 'export type U = 1;\n');
      for (const leaf of ['reexported', 'dynamic', 'commented']) write(`${leaf}.ts`, `export const ${leaf === 'reexported' ? 'other' : leaf} = 1;\n`);

      const entry = join(fixture, 'entry.ts');
      const reached = [...reachableFrom(entry).keys()].map((file) => relative(fixture, file)).sort();
      assert.deepEqual(reached, [
        'access/contract/index.ts', 'auth/access-types.ts', 'control-plane/journal/active.ts', 'dynamic.ts', 'entry.ts', 'plain.ts', 'reexported.ts', 'side-effect.ts',
      ]);
      assert.deepEqual(forbiddenModules(entry, fixture).sort(), [
        '/access/: entry.ts → plain.ts → auth/access-types.ts → access/contract/index.ts',
        'control-plane/journal: entry.ts → side-effect.ts → control-plane/journal/active.ts',
      ]);
      assert.deepEqual(forbiddenSpecifiers(entry, fixture).sort(), [
        'node:sqlite: entry.ts → plain.ts → auth/access-types.ts',
        'pg: entry.ts → side-effect.ts',
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

describe('hot-path isolation: the control-plane import check', () => {
  it('reads the root and every module in the folder that holds its parts', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'aa-hotpath-parts-'));
    try {
      mkdirSync(join(fixture, 'app', 'nested'), { recursive: true });
      writeFileSync(join(fixture, 'app.ts'), "import './app/runtime.js';\n");
      writeFileSync(join(fixture, 'app', 'runtime.ts'), 'export {};\n');
      assert.deepEqual(controlPlaneImports(join(fixture, 'app.ts'), fixture), []);

      writeFileSync(join(fixture, 'app.ts'), "import '../control-plane/router.js';\n");
      writeFileSync(join(fixture, 'app', 'runtime.ts'), "import { x } from '../../control-plane/router.js';\n");
      writeFileSync(join(fixture, 'app', 'nested', 'part.ts'), "export * from '../../control-plane/router.js';\n");
      assert.deepEqual(controlPlaneImports(join(fixture, 'app.ts'), fixture).sort(), [
        'app.ts imports ../control-plane/router.js',
        'app/nested/part.ts imports ../../control-plane/router.js',
        'app/runtime.ts imports ../../control-plane/router.js',
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

// The sole HTTP data plane.
for (const root of ['compiled/app.ts']) {
  describe(`hot-path isolation: static dependency proof (${root})`, () => {
    it(`the data-plane module graph (${root}) never imports the control journal/coordinator/events API`, () => {
      assert.ok(reachableFrom(join(SRC, root)).size > 5, 'sanity: the scan actually followed the import graph');
      assert.deepEqual(forbiddenModules(join(SRC, root), SRC), [], 'data-plane graph reaches a forbidden module');
    });

    it(`${root} imports no control-plane module at all`, () => {
      assert.deepEqual(controlPlaneImports(join(SRC, root), SRC), [], `${root} and its parts must stay control-plane-free`);
    });

    it('the data-plane module graph names no state adapter or database driver', () => {
      assert.deepEqual(forbiddenSpecifiers(join(SRC, root), SRC), [], 'data-plane graph imports a state adapter or driver');
    });

    // The limits gate, ledger and meter are composed by the runtime and handed
    // in; the request path knows only the gate's port and the snapshot's
    // limits half, so it can never reach the control-side budget code.
    it('reaches only the request-path half of limits', () => {
      const reached = [...reachableFrom(join(SRC, root)).keys()].map((file) => relative(SRC, file)).filter((file) => file.startsWith('limits/')).sort();
      assert.deepEqual(reached, ['limits/port.ts', 'limits/snapshot.ts']);
    });
  });
}

// The request path's access types and token grammar are held to the same fence
// on their own, so wiring them into the gateway can never pull the control-side
// contract, the workspaces model or a store driver onto the request path.
// `auth/access-token.ts` re-exports the dashboard's grammar through a package
// specifier this scan does not follow; that module sits outside
// `user-management/` and its own test holds it import-free.
for (const root of ['auth/access-types.ts', 'auth/access-token.ts']) {
  describe(`hot-path isolation: static dependency proof (${root})`, () => {
    it('reaches no forbidden module, state adapter or database driver', () => {
      const rootPath = join(SRC, root);
      assert.deepEqual(forbiddenModules(rootPath, SRC), []);
      assert.deepEqual(forbiddenSpecifiers(rootPath, SRC), []);
    });
  });
}

// ONE env for the whole harness: the controller builds the data plane
// from it and the control plane resolves its verifier root under it, so both
// planes agree on one root by construction.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });

function base(): StoreState {
  return {
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master-secret', BASE_ENV)} },
  };
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-hotpath-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Blank out `/v1/models`'s wall-clock `created` stamps so two responses can be
 * compared byte-for-byte on everything else. Deliberately a narrow, explicit
 * substitution rather than a deep object compare: a field that a degraded
 * journal COULD affect must still fail this assertion.
 */
function withoutCreated(body: string): string {
  return body.replace(/"created":\d+/g, '"created":<normalized>');
}

for (const host of CONTROLLER_HOSTS) {
  describe(`hot-path isolation: a blocked journal never alters inference (${host.name} controller)`, () => {
    it('/v1/models is byte-identical with a healthy vs. a degraded journal (and mutations then fail closed)', async () => {
      const modelsReq = { headers: { Authorization: 'Bearer master-secret' } };
      const dataPlane = { now: () => 1_700_000_000_000 };

      // Healthy journal.
      const dir = join(root, 'events');
      const controller1 = host.create(base(), {
        baseEnv: BASE_ENV,
        dataPlane,
      });
      const coord1 = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      const app1 = masterGatedRoot(controller1, createControlPlaneApp({ controller: controller1, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier('master-secret', BASE_ENV), persist: () => {}, coordinator: coord1, custody: testCredentialCustody() }), { verifier: computeMasterKeyVerifier('master-secret', BASE_ENV), env: BASE_ENV });
      const healthyRes = await app1.request('/v1/models', modelsReq);
      const healthyBody = await healthyRes.text();
      assert.equal(healthyRes.status, 200);
      await coord1.close();

      // Corrupt the active segment (interior corruption) so the reopened journal is
      // DEGRADED — this blocks mutations.
      appendFileSync(join(dir, 'control-active.jsonl'), 'this-is-not-json\n');

      const controller2 = host.create(base(), {
        baseEnv: BASE_ENV,
        dataPlane,
      });
      const coord2 = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      try {
        assert.equal(coord2.journal!.health().degraded, true, 'journal is degraded (blocked)');
        const app2 = masterGatedRoot(controller2, createControlPlaneApp({ controller: controller2, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier('master-secret', BASE_ENV), persist: () => {}, coordinator: coord2, custody: testCredentialCustody() }), { verifier: computeMasterKeyVerifier('master-secret', BASE_ENV), env: BASE_ENV });

        // Inference is UNAFFECTED — same status, same bytes.
        //
        // Except one: `/v1/models` stamps `created` with the CURRENT UNIX SECOND,
        // which has nothing to do with journal health. Comparing the raw bodies
        // made this test fail whenever the two requests straddled a second
        // boundary — rare when idle, reliably reproducible under load, and it
        // presented as "inference response identical despite the blocked
        // journal", i.e. pointing at the very property the test exists to defend
        // rather than at its own clock dependency. Normalising the timestamp
        // keeps the assertion byte-exact on everything the journal could possibly
        // influence, and drops only the field that is ambient by construction.
        const degradedRes = await app2.request('/v1/models', modelsReq);
        assert.equal(degradedRes.status, 200);
        assert.equal(
          withoutCreated(await degradedRes.text()),
          withoutCreated(healthyBody),
          'inference response identical despite the blocked journal'
        );

        // …while a control MUTATION fails closed on the same blocked journal.
        const mut = await app2.request('/control/observability', {
          method: 'PUT',
          headers: { Authorization: 'Bearer master-secret', 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(mut.status, 503, 'mutation fails closed (AuditUnavailable) on a blocked journal');
      } finally {
        await coord2.close();
      }
    });
  });
}
