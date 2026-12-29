import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import ts from 'typescript';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importEdges } from './legacy-boundary.fixtures.js';

// The package-wide portability fence. Every engine source file may import
// @tokedex/core, @tokedex/codecs, @tokedex/provider-configuration, the provider packages, and relative
// modules inside this package. Everything else (hono, node:*, the SDK, the
// gateway, persistence drivers) is forbidden, so the engine stays runnable on
// Node, Workers, and any other Web-standard runtime.
//
// Source-scan on purpose: it runs without a build and catches every import
// form (static, re-export, bare side-effect, dynamic, require). The planted
// cases below prove the detector has teeth.

const ENGINE_SRC = fileURLToPath(new URL('./', import.meta.url));
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));

interface ProductionPackage {
  readonly dependencies: readonly string[];
  readonly sources: readonly string[];
}

function propertyTestingImports(graph: ReadonlyMap<string, ProductionPackage>): string[] {
  const visited = new Set<string>();
  const violations: string[] = [];
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    visited.add(name);
    if (name === 'fast-check' || name.startsWith('fast-check/')) {
      violations.push(name);
      return;
    }
    const pkg = graph.get(name);
    if (pkg === undefined) return;
    for (const dependency of pkg.dependencies) visit(dependency);
    for (const source of pkg.sources) {
      for (const specifier of importSpecifiers(source)) {
        if (specifier === 'fast-check' || specifier.startsWith('fast-check/')) violations.push(`${name} -> ${specifier}`);
      }
    }
  };
  visit('@tokedex/engine');
  return violations;
}

const ALLOWED_PACKAGES = [
  '@tokedex/core',
  '@tokedex/codecs',
  '@tokedex/provider-configuration',
  '@tokedex/openai',
  '@tokedex/anthropic',
  '@tokedex/google',
  '@tokedex/openai-compatible',
];

export function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const arms = [
    /(?:import|export)\s+(?:type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/g,
    /import\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const arm of arms) for (const m of source.matchAll(arm)) if (m[1] !== undefined) specs.push(m[1]);
  return specs;
}

export function isAllowed(spec: string): boolean {
  if (spec.startsWith('./') || spec.startsWith('../')) return true;
  return ALLOWED_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));
}

function sourceFiles(dir: string = ENGINE_SRC): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...sourceFiles(full));
    else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts') && !ent.name.endsWith('.test-d.ts') && !ent.name.endsWith('.fixtures.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

/** Type-only edges disappear at runtime; value imports and re-exports do not. */
function runtimeImportSpecifiers(source: string): readonly string[] {
  const file = ts.createSourceFile('runtime.ts', source, ts.ScriptTarget.Latest, true);
  const specs: string[] = [];
  const add = (value: ts.Node | undefined) => { if (value !== undefined && ts.isStringLiteral(value)) specs.push(value.text); };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (!clause?.isTypeOnly && !(clause?.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((entry) => entry.isTypeOnly))) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      if (!node.isTypeOnly && !(clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((entry) => entry.isTypeOnly))) add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specs;
}

function transitiveNodeImports(roots: readonly string[], read: (file: string) => string, resolveImport: (file: string, specifier: string) => string | undefined): string[] {
  const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/u, '')));
  const visited = new Set<string>(); const violations: string[] = [];
  const visit = (file: string, chain: readonly string[]): void => {
    if (visited.has(file)) return;
    visited.add(file);
    for (const specifier of runtimeImportSpecifiers(read(file))) {
      if (specifier.startsWith('node:') || builtins.has(specifier)) violations.push([...chain, file, specifier].join(' -> '));
      else {
        const target = resolveImport(file, specifier);
        if (target !== undefined) visit(target, [...chain, file]);
      }
    }
  };
  for (const root of roots) visit(root, []);
  return violations;
}

function workspaceDirectories(): string[] {
  return [
    ...readdirSync(PACKAGES, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== 'providers').map((entry) => join(PACKAGES, entry.name)),
    ...readdirSync(join(PACKAGES, 'providers'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(PACKAGES, 'providers', entry.name)),
  ];
}

describe('engine package boundary (portability fence)', () => {
  it('excludes fast-check from the engine production workspace dependency graph', () => {
    const graph = new Map<string, ProductionPackage>();
    for (const directory of workspaceDirectories()) {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string; dependencies?: Record<string, string> };
      graph.set(manifest.name, {
        dependencies: Object.keys(manifest.dependencies ?? {}),
        sources: sourceFiles(join(directory, 'src')).map((file) => readFileSync(file, 'utf8')),
      });
    }
    assert.deepEqual(propertyTestingImports(graph), []);
  });

  it('detects property-testing imports through a production dependency or its manifest', () => {
    const graph = new Map<string, ProductionPackage>([
      ['@tokedex/engine', { dependencies: ['@tokedex/provider-configuration'], sources: [] }],
      ['@tokedex/provider-configuration', { dependencies: [], sources: ["export { assert } from 'fast-check';"] }],
    ]);
    assert.deepEqual(propertyTestingImports(graph), ['@tokedex/provider-configuration -> fast-check']);
    graph.set('@tokedex/provider-configuration', { dependencies: ['fast-check'], sources: [] });
    assert.deepEqual(propertyTestingImports(graph), ['fast-check']);
  });

  it('keeps prevalidated binding admission off the public engine surface', async () => {
    const engine = await import('./index.js');
    assert.equal(typeof engine.compileCatalogueAdapterBindings, 'function');
    assert.equal(Object.hasOwn(engine, 'compileValidatedCatalogueAdapterBindings'), false);
  });

  it('does not expose raw shadow inputs through the packed Engine', async () => {
    const engine = await import('./index.js');
    assert.equal(Object.hasOwn(engine, 'resolveShadowRouter'), false);
    assert.equal(Object.hasOwn(engine, 'inspectShadowRouterRowRankings'), false);
    const shadow = '@tokedex/engine/internal/shadow-router';
    // Node's own resolution, which a consumer gets; Vite's resolver words the refusal differently.
    assert.throws(() => import.meta.resolve(shadow), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  });

  it('keeps public Batch HTTP routing and serving off the engine surface', async () => {
    const engine = await import('./index.js');
    assert.equal(Object.hasOwn(engine, 'matchHttpBatchRoute'), false);
    assert.equal(Object.hasOwn(engine, 'serveHttpBatch'), false);
  });

  it('every engine source file imports only core, codecs, providers, and itself', () => {
    const violations: string[] = [];
    for (const file of sourceFiles()) {
      const rel = file.slice(ENGINE_SRC.length);
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!isAllowed(spec)) violations.push(`${rel} -> ${spec}`);
      }
    }
    assert.deepEqual(violations, [], `engine must stay portable:\n${violations.join('\n')}`);
  });

  it('follows transitive runtime workspace imports and refuses Node builtins', () => {
    const packages = new Map(workspaceDirectories().map((directory) => {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string; exports?: Record<string, string | { import: string }> };
      return [manifest.name, { directory, exports: manifest.exports ?? {} }] as const;
    }));
    const violations = transitiveNodeImports(sourceFiles(), (file) => readFileSync(file, 'utf8'), (file, specifier) => {
      if (specifier.endsWith('.json')) return undefined;
      let target: string;
      if (specifier.startsWith('.')) target = resolve(dirname(file), specifier).replace(/\.js$/u, '.ts');
      else {
        const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!;
        const pkg = packages.get(name);
        if (pkg === undefined) return undefined;
        const entry = pkg.exports[specifier === name ? '.' : `.${specifier.slice(name.length)}`];
        assert.notEqual(entry, undefined, `Unexported runtime import: ${specifier}`);
        const path = typeof entry === 'string' ? entry : entry!.import;
        target = resolve(pkg.directory, path.replace(/^\.\/dist\//u, 'src/').replace(/\.js$/u, '.ts'));
      }
      assert.ok(existsSync(target), `Unresolved runtime import ${specifier} from ${relative(PACKAGES, file)}`);
      return target;
    });
    assert.deepEqual(violations, [], `engine runtime workspace graph must stay portable:\n${violations.join('\n')}`);
  });

  it('catches a builtin behind a package barrel while ignoring erased type-only edges', () => {
    const graph = new Map([
      ['engine', "import { run, type Config } from 'allowed'; import type { Stat } from 'node:fs'; export { type Buffer } from 'node:buffer';"],
      ['allowed', "export * from './digest';"],
      ['./digest', "import { createHash } from 'node:crypto'; const other = require('fs'); const later = import('node:os');"],
    ]);
    assert.deepEqual(transitiveNodeImports(['engine'], (file) => graph.get(file)!, (_file, specifier) => graph.has(specifier) ? specifier : undefined), [
      'engine -> allowed -> ./digest -> node:crypto', 'engine -> allowed -> ./digest -> fs', 'engine -> allowed -> ./digest -> node:os',
    ]);
    assert.deepEqual(runtimeImportSpecifiers("import { type Stats } from 'node:fs'; export type * from 'node:crypto';"), []);
  });

  it('keeps the canonical Responses lane off the flat Chat projection', () => {
    const flatProjection = (source: string) => importEdges(source).filter((edge) =>
      edge.specifier.endsWith('/chat-pipeline.js') ||
      (edge.specifier === '@tokedex/codecs/openai-chat' && edge.names.some((name) =>
        ['*', 'encodeResponse', 'encodeStream', 'decodeRequest'].includes(name))));
    // serving/ binds each client dialect, the flat Chat one included.
    const canonical = sourceFiles().filter((file) => !file.startsWith(join(ENGINE_SRC, 'serving/')));
    assert.ok(canonical.length > 90, 'the canonical modules moved: read them from their new place');
    for (const file of canonical) {
      assert.deepEqual(flatProjection(readFileSync(file, 'utf8')), [], file.slice(ENGINE_SRC.length));
    }
    assert.equal(flatProjection("import { encodeResponse } from '@tokedex/codecs/openai-chat';").length, 1);

  });

  it('loads only the folders below at runtime', () => {
    // Bottom to top, as README.md lists them. Files in src/ itself sit between execution/ and serving/.
    const order = ['contracts', 'bindings', 'files', 'continuation', 'groups', 'credentials/health', 'credentials', 'host', 'admission', 'loading', 'affinity', 'fallback', 'routing', 'batch', 'discovery', 'execution', '', 'serving'];
    const listed = [...readFileSync(join(ENGINE_SRC, 'README.md'), 'utf8').matchAll(/^### `(.+?)(?:\/)?`/gmu)].map((match) => match[1] === 'engine.ts' ? '' : match[1]);
    assert.deepEqual(listed, order, 'README.md lists the folders in this order');
    const folder = (path: string) => {
      const directory = dirname(relative(ENGINE_SRC, path)).split('\\').join('/');
      return order.indexOf(directory === '.' || directory === 'internal' ? '' : directory);
    };
    const upward = (files: readonly string[], read: (file: string) => string) => files.flatMap((file) => runtimeImportSpecifiers(read(file))
      .filter((specifier) => specifier.startsWith('.') && folder(resolve(dirname(file), specifier)) > folder(file))
      .map((specifier) => `${relative(ENGINE_SRC, file)} loads ${specifier}`));
    const files = sourceFiles().filter((file) => file !== join(ENGINE_SRC, 'index.ts'));
    assert.deepEqual(files.filter((file) => folder(file) === -1), [], 'every folder has a place in the order');
    assert.deepEqual(upward(files, (file) => readFileSync(file, 'utf8')), []);

    const planted = "import { a } from '../routing/a.js'; import type { B } from '../execution/b.js'; import { c } from '../contracts/c.js';";
    assert.deepEqual(upward([join(ENGINE_SRC, 'admission/probe.ts')], () => planted), ['admission/probe.ts loads ../routing/a.js']);
  });

  it('proves teeth: flags hono, node:, sdk, gateway, and driver imports', () => {
    const planted = [
      `import { Hono } from 'hono';`,
      `import { readFileSync } from 'node:fs';`,
      `import { Router } from 'tokedex';`,
      `import { createGatewayApp } from '@tokedex/gateway';`,
      `import { Kysely } from 'kysely';`,
      `const r = require('ioredis');`,
      `const m = await import('pg');`,
      `import type { Route } from '@tokedex/core';`,
      ``,
      `import { openai } from '@tokedex/openai';`,
      `import { x } from './engine.js';`,
      `import { y } from '../router/types.js';`,
    ].join('\n');
    const flagged = importSpecifiers(planted).filter((s) => !isAllowed(s));
    assert.deepEqual(flagged.sort(), ['@tokedex/gateway', 'hono', 'ioredis', 'kysely', 'node:fs', 'pg', 'tokedex']);
  });
});
