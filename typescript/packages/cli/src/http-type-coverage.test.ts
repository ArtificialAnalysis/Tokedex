// Route-identity coverage: which gateway routes the CLI's command schema
// depends on, and which of them the gateway's emitted `HttpRoute` type names.
// The report reads workspace declarations, schema-owned dependencies and the
// gateway's gated route inventory; it never instantiates gateway state. Missing
// types are informational. An integrity failure (an unknown route, an
// unresolved or widened declaration, a contradictory command classification)
// fails the test that reads the real workspace.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';
import { describe, onTestFinished, test } from 'vitest';

import { isValidRoutePattern, normalizeRoutePattern } from '../../gateway/dist/access/contract/routes.js';

const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url));

interface RouteRow { method: string; pattern: string }
interface CommandNode { name: string; operation?: { http?: { kind?: string; routes?: unknown }; target?: string } | null; children: CommandNode[] }
interface Partition { covered: string[]; missing: string[] }
interface CoverageReport {
  phase1: Partition;
  outsidePhase1: Partition;
  commands: { command: string; kind: string; routes?: string[] }[];
}

/** Resolve identities, not payload structures, through the emitted type graph. */
function emittedRoutes(root: string): string[] {
  const file = join(root, 'typescript/packages/gateway/dist/http-types.d.ts');
  if (!existsSync(file)) throw new Error('missing emitted http-types.d.ts; build CLI references first');
  const configFile = join(root, 'typescript/tsconfig.base.json');
  const config = ts.readConfigFile(configFile, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent({ ...config.config, files: [file], include: [] }, ts.sys, dirname(configFile), undefined, configFile);
  if (parsed.errors.length) throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0]!.messageText, '\n'));
  const program = ts.createProgram([file], { ...parsed.options, composite: false, incremental: false, noEmit: true, skipLibCheck: false });
  const diagnostics = [...program.getOptionsDiagnostics(), ...program.getSyntacticDiagnostics()];
  if (diagnostics.length) throw new Error(ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, '\n'));
  if (program.getSourceFiles().some((source) => !source.isDeclarationFile)) throw new Error('HTTP types must resolve through emitted declarations only');
  const source = program.getSourceFile(file);
  if (!source) throw new Error('missing emitted declaration source');
  // Check reachable declarations, including external packages. An
  // imported conditional with an unresolved name can simplify into literals.
  for (const declaration of program.getSourceFiles()) {
    if (program.isSourceFileDefaultLibrary(declaration)) continue;
    const errors = program.getSemanticDiagnostics(declaration);
    if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0]!.messageText, '\n'));
  }
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(source);
  const symbol = module && checker.getExportsOfModule(module).find((symbol) => symbol.name === 'HttpRoute');
  if (!symbol) throw new Error('emitted declarations must export HttpRoute');
  const type = checker.getDeclaredTypeOfSymbol(symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  const members = type.isUnion() ? type.types : [type];
  if (!members.length || members.some((member) => !(member.flags & ts.TypeFlags.StringLiteral))) {
    throw new Error('HttpRoute must resolve to a nonempty finite string-literal union, not an unresolved or widened type');
  }
  return members.map((member) => (member as ts.StringLiteralType).value).sort();
}

/** Compare schema dependencies with the existing inventory and emitted identities. */
function coverageReport(schema: { root: CommandNode }, rows: unknown, emitted: string[]): CoverageReport {
  function identity(route: unknown): string {
    const match = typeof route === 'string' && /^([a-z]+) (\/\S*)$/iu.exec(route);
    if (!match || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(match[1]!.toUpperCase()) || !isValidRoutePattern(match[2]!)) {
      throw new Error('malformed method/path route identity');
    }
    return `${match[1]!.toUpperCase()} /${normalizeRoutePattern(match[2]!)}`;
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error('missing gated route inventory');
  const inventory = new Map<string, string>();
  for (const row of rows as RouteRow[]) {
    const route = `${row.method} ${row.pattern}`;
    const key = identity(route);
    if (inventory.has(key)) throw new Error(`duplicate inventory route: ${route}`);
    inventory.set(key, route);
  }
  const typed = new Set(emitted.map((route) => {
    const key = identity(route);
    if (!inventory.has(key)) throw new Error(`unknown emitted route: ${route}`);
    return key;
  }));
  // Routes registered outside the gated admin inventory: doctor's public status
  // routes (gateway/status/routes.ts) and the compiled data-plane self view that
  // `limits` reads with an inference key (gateway/compiled/app.ts). Report their
  // dependencies honestly without counting them as migrated HttpRoute types.
  const outsideInventory = new Set(['GET /healthz', 'GET /version', 'GET /v1/limits'].map(identity));
  const phase1 = new Set<string>();
  const commands: CoverageReport['commands'] = [];
  function walk(node: CommandNode, path: string[]): void {
    if (!node || !Array.isArray(node.children)) throw new Error('malformed command schema');
    if (node.operation !== null) {
      const { http, target } = node.operation ?? {};
      if (!http || !['fixed', 'dynamic', 'none'].includes(http.kind!)
        || !['http', 'profile', 'framework'].includes(target!)
        || (http.kind !== 'fixed' && 'routes' in http)
        || (target === 'http' && http.kind === 'none')
        || (target === 'framework' && http.kind !== 'none')) {
        throw new Error(`invalid HTTP classification for command: ${path.join(' ')}`);
      }
      const command: CoverageReport['commands'][number] = { command: path.join(' '), kind: http.kind! };
      if (http.kind === 'fixed') {
        if (!Array.isArray(http.routes) || !http.routes.length) throw new Error('fixed HTTP dependencies require routes');
        command.routes = [...new Set((http.routes as unknown[]).map((route) => {
          const key = identity(route);
          if (outsideInventory.has(key)) return route as string;
          if (!inventory.has(key)) throw new Error(`unknown schema route: ${String(route)}`);
          phase1.add(key);
          return inventory.get(key)!;
        }))].sort();
      }
      commands.push(command);
    }
    for (const child of node.children) walk(child, [...path, child.name]);
  }
  walk(schema.root, []);
  const partition = (wanted: Set<string>): Partition => ({
    covered: [...wanted].filter((key) => typed.has(key)).map((key) => inventory.get(key)!).sort(),
    missing: [...wanted].filter((key) => !typed.has(key)).map((key) => inventory.get(key)!).sort(),
  });
  return {
    phase1: partition(phase1),
    outsidePhase1: partition(new Set([...inventory.keys()].filter((key) => !phase1.has(key)))),
    commands: commands.sort((left, right) => left.command < right.command ? -1 : left.command > right.command ? 1 : 0),
  };
}

function humanReport(report: CoverageReport): string {
  const lines = ['HTTP type coverage (gated admin inventory; default mounts; route identities only)'];
  for (const [label, routes] of [
    ['Phase 1 covered', report.phase1.covered], ['Phase 1 missing', report.phase1.missing],
    ['Outside phase 1 covered', report.outsidePhase1.covered], ['Outside phase 1 missing', report.outsidePhase1.missing],
  ] as const) lines.push(`${label} (${routes.length}):`, ...routes.map((route) => `  ${route}`));
  lines.push('Commands:', ...report.commands.map((command) => `  ${command.command}: ${command.routes?.join('; ') ?? command.kind}`),
    'Missing types are informational; no CLI runtime or deployment capability is implied.');
  return `${lines.join('\n')}\n`;
}

interface Result { status: number; stdout: string; stderr: string }

/** The report for the workspace at `root`, as JSON or human text; an integrity failure prints nothing to stdout. */
async function coverage(root: string, json: boolean): Promise<Result> {
  try {
    const [{ commandSchema }, { ROUTE_TABLE }] = await Promise.all([
      import(pathToFileURL(join(root, 'typescript/packages/cli/dist/schema.js')).href) as Promise<{ commandSchema: { root: CommandNode } }>,
      import(pathToFileURL(join(root, 'typescript/packages/gateway/dist/access/route-table.js')).href) as Promise<{ ROUTE_TABLE: unknown }>,
    ]);
    const report = coverageReport(commandSchema, ROUTE_TABLE, emittedRoutes(root));
    return { status: 0, stdout: json ? `${JSON.stringify(report, null, 2)}\n` : humanReport(report), stderr: '' };
  } catch (error) {
    return { status: 1, stdout: '', stderr: `HTTP type coverage integrity: ${(error as Error).message}\n` };
  }
}

test('the workspace HTTP route types resolve with integrity, and their coverage is reported', async ({ annotate }) => {
  const human = await coverage(REPOSITORY, false);
  assert.equal(human.status, 0, human.stderr);
  const report = JSON.parse((await coverage(REPOSITORY, true)).stdout) as CoverageReport;
  assert.ok(report.commands.length > 0);
  assert.ok(report.phase1.covered.length + report.phase1.missing.length > 0);
  await annotate(human.stdout);
});

const fixed = (...routes: string[]) => ({ kind: 'fixed', routes });
const leaf = (name: string, http: unknown, target = 'http') => ({ name, operation: { id: name, target, http }, children: [] });
const rows = [
  { method: 'GET', pattern: '/control/v1/widgets/:widgetId' },
  { method: 'POST', pattern: '/control/v1/widgets' },
  { method: 'GET', pattern: '/control/v1/other' },
  { method: 'DELETE', pattern: '/control/v1/other/:otherId' },
];

function tempDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'http-type-coverage-'));
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function fixture(overrides: Record<string, string | null> = {}): (mode?: '--json') => Promise<Result> {
  const root = tempDirectory();
  const files: Record<string, string | null> = {
    'package.json': '{"type":"module"}',
    'typescript/tsconfig.base.json': JSON.stringify({ compilerOptions: {
      // These declarations use literal types and imports only. Avoid loading
      // the standard library for each fixture's independent compiler program.
      module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', strict: true, noLib: true, types: [],
    } }),
    'typescript/packages/cli/dist/schema.js': `export const commandSchema = ${JSON.stringify({ root: {
      name: 'aa-router', operation: null, children: [
        leaf('view', fixed('get /control/v1/widgets/:id', 'GET /control/v1/widgets/:id')),
        leaf('login', fixed('GET /control/v1/widgets/:id', 'POST /control/v1/widgets'), 'profile'),
        leaf('api', { kind: 'dynamic' }),
        leaf('schema', { kind: 'none' }, 'framework'),
      ],
    } })};`,
    'typescript/packages/gateway/dist/access/route-table.js': `export const ROUTE_TABLE = ${JSON.stringify(rows)};`,
    'typescript/packages/gateway/dist/identities.d.ts': `export type Read = { 'GET /control/v1/widgets/:key': unknown };
export type Other = { 'GET /control/v1/other': unknown };`,
    'typescript/packages/gateway/dist/http-types.d.ts': `import type { Read, Other } from './identities.js';
type Routes = Read & Other;
export type HttpRoute = keyof Routes;`,
    ...overrides,
  };
  for (const [file, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return (mode) => coverage(root, mode === '--json');
}

test('public JSON report resolves aliases/intersections, normalizes and deduplicates without widening dynamic API scope', async () => {
  const invoke = fixture();
  const result = await invoke('--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    phase1: { covered: ['GET /control/v1/widgets/:widgetId'], missing: ['POST /control/v1/widgets'] },
    outsidePhase1: { covered: ['GET /control/v1/other'], missing: ['DELETE /control/v1/other/:otherId'] },
    commands: [
      { command: 'api', kind: 'dynamic' },
      { command: 'login', kind: 'fixed', routes: ['GET /control/v1/widgets/:widgetId', 'POST /control/v1/widgets'] },
      { command: 'schema', kind: 'none' },
      { command: 'view', kind: 'fixed', routes: ['GET /control/v1/widgets/:widgetId'] },
    ],
  });
  assert.equal((await invoke('--json')).stdout, result.stdout);
});

test('missing coverage is report-only in human output with a matching JSON artifact', async () => {
  const invoke = fixture();
  const result = await invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `HTTP type coverage (gated admin inventory; default mounts; route identities only)
Phase 1 covered (1):
  GET /control/v1/widgets/:widgetId
Phase 1 missing (1):
  POST /control/v1/widgets
Outside phase 1 covered (1):
  GET /control/v1/other
Outside phase 1 missing (1):
  DELETE /control/v1/other/:otherId
Commands:
  api: dynamic
  login: GET /control/v1/widgets/:widgetId; POST /control/v1/widgets
  schema: none
  view: GET /control/v1/widgets/:widgetId
Missing types are informational; no CLI runtime or deployment capability is implied.
`);
  const report = JSON.parse((await invoke('--json')).stdout) as CoverageReport;
  assert.equal(humanReport(report), result.stdout);
});

test('existing public health/version dependencies are reported without claiming gated type coverage', async () => {
  const result = await fixture({
    'typescript/packages/cli/dist/schema.js': `export const commandSchema = ${JSON.stringify({ root: {
      name: 'aa-router', operation: null, children: [leaf('doctor', fixed('GET /healthz', 'GET /version', 'GET /control/v1/other'))],
    } })};`,
  })('--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as CoverageReport;
  assert.deepEqual(report.phase1, { covered: ['GET /control/v1/other'], missing: [] });
  assert.deepEqual(report.commands, [{ command: 'doctor', kind: 'fixed', routes: ['GET /control/v1/other', 'GET /healthz', 'GET /version'] }]);
});

test('the compiled limits self view is reported outside the inventory; another data-plane route is still unknown', async () => {
  const schema = (...routes: string[]) => ({ 'typescript/packages/cli/dist/schema.js': `export const commandSchema = ${JSON.stringify({ root: {
    name: 'aa-router', operation: null, children: [leaf('limits', fixed(...routes))],
  } })};` });
  const result = await fixture(schema('GET /v1/limits'))('--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as CoverageReport;
  assert.deepEqual(report.phase1, { covered: [], missing: [] });
  assert.deepEqual(report.outsidePhase1, { covered: ['GET /control/v1/widgets/:widgetId', 'GET /control/v1/other'].sort(),
    missing: ['DELETE /control/v1/other/:otherId', 'POST /control/v1/widgets'] });
  assert.deepEqual(report.commands, [{ command: 'limits', kind: 'fixed', routes: ['GET /v1/limits'] }]);
  const other = await fixture(schema('GET /v1/limits', 'GET /v1/other'))('--json');
  assert.equal(other.status, 1);
  assert.equal(other.stdout, '');
  assert.match(other.stderr, /HTTP type coverage integrity: unknown schema route: GET \/v1\/other/u);
});

describe('unknown schema or emitted identities fail integrity with no partial report', () => {
  const declarations = 'typescript/packages/gateway/dist/http-types.d.ts';
  for (const [name, changes] of [
    ['schema', { 'typescript/packages/gateway/dist/access/route-table.js': `export const ROUTE_TABLE = ${JSON.stringify(rows.filter((row) => row.method !== 'POST'))};` }],
    ['emitted', { [declarations]: "export type HttpRoute = 'GET /control/v1/not-declared';" }],
  ] as const) {
    test(name, async () => {
      const result = await fixture(changes)('--json');
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /HTTP type coverage integrity:.*unknown .*route/iu);
    });
  }
});

describe('malformed, unresolved, empty or widened declaration sources fail integrity', () => {
  for (const source of [
    'export type HttpRoute = any;',
    'export type HttpRoute = string;',
    'export type HttpRoute = unknown;',
    'export type HttpRoute = never;',
    'export type HttpRoute = Missing;',
    "export type HttpRoute = Missing extends true ? 'GET /control/v1/other' : 'GET /control/v1/other';",
    "import type { Missing } from './absent.js'; export type HttpRoute = Missing;",
    'export type HttpRoute = ;',
    "type HttpRoute = 'GET /control/v1/widgets/:id'; export {};",
  ]) {
    test(source, async () => {
      const result = await fixture({ 'typescript/packages/gateway/dist/http-types.d.ts': source })('--json');
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /HTTP type coverage integrity:/u);
    });
  }
});

test('a missing declaration build fails instead of reporting every route missing', async () => {
  const result = await fixture({ 'typescript/packages/gateway/dist/http-types.d.ts': null })('--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /HTTP type coverage integrity: missing emitted http-types.d.ts/u);
});

test('an unresolved imported alias cannot masquerade as a covered literal', async () => {
  const result = await fixture({
    'typescript/packages/gateway/dist/identities.d.ts': "export type Other = Missing extends true ? 'GET /control/v1/other' : 'GET /control/v1/other';",
    'typescript/packages/gateway/dist/http-types.d.ts': "import type { Other } from './identities.js'; export type HttpRoute = Other;",
  })('--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /HTTP type coverage integrity:/u);
});

test('an unresolved external package declaration cannot masquerade as a covered literal', async () => {
  const result = await fixture({
    'node_modules/wire-probe/package.json': '{"name":"wire-probe","type":"module","types":"index.d.ts"}',
    'node_modules/wire-probe/index.d.ts': "export type Probe = Missing extends true ? 'GET /control/v1/other' : 'GET /control/v1/other';",
    'typescript/packages/gateway/dist/http-types.d.ts': "import type { Probe } from 'wire-probe'; export type HttpRoute = Probe;",
  })('--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /HTTP type coverage integrity: Cannot find name 'Missing'/u);
});

describe('dynamic and none reject own or inherited route dependencies on profile operations', () => {
  for (const kind of ['dynamic', 'none']) {
    for (const inherited of [false, true]) {
      test(`${kind}, ${inherited ? 'inherited' : 'own'} routes`, async () => {
        const routes = kind === 'none' ? ['GET /control/v1/not-declared'] : ['GET /control/v1/other'];
        const http = inherited
          ? `Object.assign(Object.create(${JSON.stringify({ routes })}), ${JSON.stringify({ kind })})`
          : JSON.stringify({ kind, routes });
        const result = await fixture({
          'typescript/packages/cli/dist/schema.js': `export const commandSchema = { root: {
            name: 'aa-router', operation: null, children: [{ name: 'profile', children: [],
              operation: { id: 'profile', target: 'profile', http: ${http} } }],
          } };`,
        })('--json');
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /HTTP type coverage integrity: invalid HTTP classification/u);
      });
    }
  }
});

describe('missing or contradictory command HTTP classifications fail integrity', () => {
  for (const operation of [
    { id: 'missing', target: 'http' },
    { id: 'empty', target: 'http', http: fixed() },
    { id: 'remote', target: 'http', http: { kind: 'none' } },
    { id: 'framework', target: 'framework', http: fixed('GET /control/v1/other') },
    { id: 'local', target: 'local', http: { kind: 'none' } },
  ]) {
    test(operation.id, async () => {
      const result = await fixture({ 'typescript/packages/cli/dist/schema.js': `export const commandSchema = ${JSON.stringify({ root: {
        name: 'aa-router', operation: null, children: [{ name: operation.id, operation, children: [] }],
      } })};` })('--json');
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /HTTP type coverage integrity:/u);
    });
  }
});
