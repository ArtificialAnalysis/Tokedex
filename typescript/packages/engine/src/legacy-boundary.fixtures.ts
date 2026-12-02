import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Shared by the legacy boundary fences in the engine, the gateway and the
 * Worker. Each fence stops compiled code from taking a new dependency on a
 * retired serving module. The SDK direct-route execution lane remains valid.
 *
 * A fence reads source, not the build, and follows every import form:
 * static and type-only imports, re-exports, side-effect imports, dynamic
 * `import()` and `require()`. A named import is traced through barrels to the
 * module that declares it, so a legacy symbol reached through a kept barrel
 * is caught too, including one the barrel re-exports under its own binding:
 * a namespace or default import it exports again, or
 * `export const X = legacyThing`, `export const X: T = legacyThing` and
 * `export type X = LegacyType`. An imported name the scan finds no export
 * for fails the fence as untraced.
 *
 * Not traced, and so passed silently:
 * - a rebinding to anything but a bare imported name: a member such as
 *   `ns.legacyThing`, a call, a literal, a type expression such as
 *   `Pick<LegacyType, 'a'>`, `export default legacyThing`, or a type
 *   annotation that itself contains `=`;
 * - a destructuring export;
 * - a name a module outside the fenced tree imports from a package and
 *   exports again, such as `import { Engine } from '@tokedex/engine';
 *   export { Engine };` or `export type E = Engine`, because package
 *   specifiers resolve only in the fenced file itself;
 * - a specifier built at run time, such as a template literal.
 */

/** A retired serving module. A `path` ending in `/` covers a directory. */
export interface LegacyModule {
  readonly path: string;
  /** Kept files under a directory entry. */
  readonly except?: readonly string[];
  /** Only these exports are legacy; the rest of the module stays. */
  readonly names?: readonly string[];
  /** The retired module group, for example "resolve/*". */
  readonly row: string;
}

/**
 * An explicitly tracked coupling, as repo paths under `typescript/`.
 * Every entry must still be in use, so the list only shrinks.
 */
export interface AllowedImport {
  readonly file: string;
  readonly module: string;
  readonly name: string;
  /** The reason for this temporary coupling. */
  readonly until: string;
}

export interface Violation {
  readonly file: string;
  readonly module: string;
  readonly name: string;
  readonly row: string;
}

export const ENGINE_SRC = dirname(fileURLToPath(import.meta.url));
export const TYPESCRIPT_ROOT = resolve(ENGINE_SRC, '../../..');

/** A path under `typescript/`, as the allowlists spell it. */
export function repoPath(path: string): string {
  return relative(TYPESCRIPT_ROOT, path).split('\\').join('/');
}

// Retired engine serving modules that must not return to compiled execution.
export const LEGACY_ENGINE_MODULES: readonly LegacyModule[] = [
  { path: 'dialects/', except: ['dialects/fidelity.ts'], row: 'dialects/* except fidelity.ts' },
  { path: 'policy/', row: 'policy/*, admit/*' },
  { path: 'admit/', row: 'policy/*, admit/*' },
  { path: 'resolve/', except: ['resolve/provider-descriptors.ts', 'resolve/environment.ts'], row: 'resolve/* except provider-descriptors.ts' },
  ...['select', 'filters', 'estimator', 'strategies', 'executor', 'chain'].map((name) => ({
    path: `router/${name}.ts`,
    row: 'router/select.ts, filters.ts, estimator.ts, strategies.ts, executor.ts, chain.ts',
  })),
  ...['aa-data', 'aa-project', 'aa-snapshot.generated'].map((name) => ({
    path: `data/${name}.ts`,
    row: 'data/aa-data.ts, aa-project.ts, aa-snapshot.generated.ts',
  })),
  { path: 'config/routing-config.ts', row: 'config/routing-config.ts' },
  { path: 'catalogue/documents.ts', row: 'catalogue/documents.ts' },
  { path: 'catalogue/from-managed.ts', row: 'catalogue/from-managed.ts' },
  { path: 'engine.ts', names: ['Engine', 'EngineOptions', 'EnginePorts'], row: 'the legacy overload of createEngine' },
];

export interface ImportEdge {
  readonly specifier: string;
  /** Imported names; `*` for a namespace, side-effect, dynamic or `require` import. */
  readonly names: readonly string[];
}

const CLAUSE = String.raw`(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)`;
const STATIC = new RegExp(String.raw`\b(import|export)\s+(?:type\s+)?(${CLAUSE})\s*from\s*['"]([^'"]+)['"]`, 'gu');
const BARE = /\bimport\s+['"]([^'"]+)['"]/gu;
const CALLED = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gu;

function braceEntries(clause: string): { readonly local: string; readonly exported: string }[] {
  return (/\{([^}]*)\}/u.exec(clause)?.[1]?.split(',') ?? []).flatMap((part) => {
    const [local, alias] = part.replace(/^\s*type\s+/u, '').trim().split(/\s+as\s+/u);
    return local === undefined || local === '' ? [] : [{ local, exported: alias ?? local }];
  });
}

/** Every import and re-export in `source`, with the names it takes from its target. */
export function importEdges(source: string): ImportEdge[] {
  const edges: ImportEdge[] = [];
  for (const match of source.matchAll(STATIC)) {
    const clause = match[2]!.trim();
    const names = clause.startsWith('*')
      ? ['*']
      : [...(match[1] === 'import' && !clause.startsWith('{') ? ['default'] : []), ...braceEntries(clause).map((entry) => entry.local)];
    edges.push({ specifier: match[3]!, names });
  }
  for (const match of source.matchAll(BARE)) edges.push({ specifier: match[1]!, names: ['*'] });
  for (const match of source.matchAll(CALLED)) edges.push({ specifier: match[1]!, names: ['*'] });
  return edges;
}

/** The file a relative specifier names, or undefined for a package or a missing file. */
export function resolveRelative(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const target = resolve(dirname(fromFile), specifier).replace(/\.js$/u, '.ts');
  return existsSync(target) ? target : undefined;
}

/** Where an exported name is declared: the file, and its name there (`*` for a whole module). */
export interface ExportOrigin {
  readonly file: string;
  readonly name: string;
}

const exportCache = new Map<string, ReadonlyMap<string, ExportOrigin>>();

/** Each name `file` exports, mapped to where it is declared. */
export function exportOrigins(file: string): ReadonlyMap<string, ExportOrigin> {
  const cached = exportCache.get(file);
  if (cached !== undefined) return cached;
  const origins = new Map<string, ExportOrigin>();
  exportCache.set(file, origins);
  const source = readFileSync(file, 'utf8');
  const declared = /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([\w$]+)/gu;
  for (const match of source.matchAll(declared)) origins.set(match[1]!, { file, name: match[1]! });
  const bindings = new Map<string, ExportOrigin>();
  for (const match of source.matchAll(STATIC)) {
    const target = match[1] === 'import' ? resolveRelative(file, match[3]!) : undefined;
    if (target === undefined) continue;
    const clause = match[2]!.trim();
    const namespace = /\*\s+as\s+([\w$]+)/u.exec(clause);
    if (namespace !== null) bindings.set(namespace[1]!, { file: target, name: '*' });
    const defaultBinding = /^([\w$]+)/u.exec(clause);
    if (defaultBinding !== null) bindings.set(defaultBinding[1]!, exportOrigins(target).get('default') ?? { file: target, name: 'default' });
    for (const entry of braceEntries(clause)) bindings.set(entry.exported, exportOrigins(target).get(entry.local) ?? { file: target, name: entry.local });
  }
  for (const match of source.matchAll(/\bexport\s+(?:const|let|var|type)\s+([\w$]+)\s*(?::[^=;]+)?=\s*([\w$]+)\s*(?:;|$)/gmu)) {
    const binding = bindings.get(match[2]!);
    if (binding !== undefined) origins.set(match[1]!, binding);
  }
  for (const match of source.matchAll(/\bexport\s+(?:type\s+)?(\{[^}]*\})(?!\s*from)/gu)) {
    for (const entry of braceEntries(match[1]!)) origins.set(entry.exported, bindings.get(entry.local) ?? { file, name: entry.local });
  }
  for (const match of source.matchAll(STATIC)) {
    const target = match[1] === 'export' ? resolveRelative(file, match[3]!) : undefined;
    if (target === undefined) continue;
    const clause = match[2]!.trim();
    const namespace = /^\*\s+as\s+([\w$]+)$/u.exec(clause);
    if (namespace !== null) origins.set(namespace[1]!, { file: target, name: '*' });
    else if (clause === '*') for (const [name, origin] of exportOrigins(target)) { if (!origins.has(name)) origins.set(name, origin); }
    else for (const entry of braceEntries(clause)) origins.set(entry.exported, exportOrigins(target).get(entry.local) ?? { file: target, name: entry.local });
  }
  return origins;
}

function legacyEntry(file: string, name: string, root: string, table: readonly LegacyModule[]): LegacyModule | undefined {
  const path = relative(root, file).split('\\').join('/');
  if (path.startsWith('..')) return undefined;
  return table.find((entry) => {
    const covered = entry.path.endsWith('/') ? path.startsWith(entry.path) && !(entry.except ?? []).includes(path) : path === entry.path;
    return covered && (entry.names === undefined || name === '*' || entry.names.includes(name));
  });
}

/**
 * Every legacy dependency `file` takes. An import is legacy when its target
 * module is, or when a name it takes is declared in a legacy module; a
 * namespace import takes every name. `table` paths are relative to
 * `tableRoot`, and `packages` maps a package specifier to its entry file.
 * `untraced` lists imported names the scan could not find an export for, so
 * a gap in the scan fails the fence instead of hiding a dependency.
 */
export function legacyImports(input: {
  readonly file: string;
  /** The file's source; read from `file` when omitted. */
  readonly source?: string;
  readonly table: readonly LegacyModule[];
  readonly tableRoot: string;
  readonly packages?: Readonly<Record<string, string>>;
}): { readonly violations: Violation[]; readonly untraced: string[] } {
  const violations: Violation[] = [];
  const untraced: string[] = [];
  for (const edge of importEdges(input.source ?? readFileSync(input.file, 'utf8'))) {
    const packageEntry = input.packages?.[edge.specifier];
    const target = resolveRelative(input.file, edge.specifier) ?? packageEntry
      ?? (edge.specifier.startsWith('.') ? resolve(dirname(input.file), edge.specifier).replace(/\.js$/u, '.ts') : undefined);
    if (target === undefined) continue;
    const module = packageEntry === undefined ? repoPath(target) : edge.specifier;
    const origins = existsSync(target) ? exportOrigins(target) : new Map<string, ExportOrigin>();
    for (const name of edge.names) {
      if (name !== '*' && name !== 'default' && !origins.has(name)) untraced.push(`${repoPath(input.file)} imports ${name} from ${module}`);
    }
    const namespace = edge.names.includes('*');
    const found = (namespace ? ['*', ...origins.keys()] : edge.names).flatMap((name) => {
      const origin = origins.get(name);
      const entry = legacyEntry(target, name, input.tableRoot, input.table)
        ?? (origin === undefined ? undefined : legacyEntry(origin.file, origin.name, input.tableRoot, input.table));
      return entry === undefined ? [] : [{ name, row: entry.row }];
    });
    const reported = namespace && found.length > 0 ? [{ name: '*', row: found[0]!.row }] : found;
    for (const { name, row } of reported) violations.push({ file: repoPath(input.file), module, name, row });
  }
  return { violations, untraced };
}

/** Source files under `dir`, recursively, whose path `keep` accepts; tests and fixtures excluded. */
export function sourceFiles(dir: string, keep: (path: string) => boolean = () => true): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full, keep));
    else if (/\.tsx?$/u.test(entry.name) && !/\.(?:test|test-d|fixtures)\.tsx?$/u.test(entry.name) && keep(full)) out.push(full);
  }
  return out.sort();
}

/**
 * A fence's verdict: legacy imports the allowlist does not cover, and
 * allowlist entries nothing uses any more. Both must be empty, so an entry is
 * added only by a visible diff and is deleted once its coupling is cut.
 */
export function fenceVerdict(violations: readonly Violation[], allowed: readonly AllowedImport[]): {
  readonly unexpected: readonly string[];
  readonly stale: readonly string[];
} {
  const key = (entry: { readonly file: string; readonly module: string; readonly name: string }) => `${entry.file} imports ${entry.name} from ${entry.module}`;
  const used = new Set(violations.map(key));
  const allowedKeys = new Set(allowed.map(key));
  return {
    unexpected: [...new Set(violations.filter((violation) => !allowedKeys.has(key(violation))).map((violation) => `${key(violation)} (retired ${violation.row})`))].sort(),
    stale: allowed.filter((entry) => !used.has(key(entry))).map((entry) => `${key(entry)}: nothing needs this entry any more, delete it`).sort(),
  };
}
