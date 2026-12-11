import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { run } from './main.js';
import { commandName } from './command-name.js';
import { assertPackedRelease, assertReleasePackage, assertReleaseText, managedReleasePolicy } from '../scripts/release-boundary.js';
import type { ReleaseRule } from '../scripts/release-boundary.js';

const syntheticManaged = ['synthetic-router-deployment', 'private-router.example.test'];
const syntheticPolicy: readonly ReleaseRule[] = syntheticManaged.map((value) => ({ kind: 'term', value }));
const unicodeHostCases = [
  ['percent encoded UTF8 subdomain', 'https://%C3%A9.docs.example.test/'],
  ['combining mark subdomain', 'https://e\u0301.docs.example.test/'],
  ['fullwidth dot subdomain', 'https://private\uFF0Edocs.example.test/'],
  ['ideographic zone dot', 'https://private.example\u3002test/'],
  ['raw FEFF subdomain', 'https://private\uFEFF.docs.example.test/'],
  ['percent FEFF subdomain', 'https://private%EF%BB%BF.docs.example.test/'],
  ['escaped FEFF subdomain', 'https://private\\uFEFF.docs.example.test/'],
] as const;
const authorityControlCases = ([
  ['TAB scheme', 'ht\ttps://', '\t'], ['LF scheme', 'htt\nps://', '\n'],
  ['CR scheme delimiter', 'https:\r//', '\r'], ['network TAB', '//', '\t'],
  ['slash pair LF', '/\n/', '\n'], ['mixed slash pair CR', '\\\r/', '\r'],
  ['single scheme slash', 'https:/', '\t'], ['missing scheme slashes', 'https:', '\n'],
  ['single scheme backslash', 'https:\\', '\r'],
  ['double scheme backslash', 'https:\\\\', '\t'], ['mixed scheme slashes', 'https:/\\', '\t'],
  ['double network backslash', '\\\\', '\t'], ['repeated network slashes', '///', '\t'],
] as const).flatMap(([label, prefix, control]) => [
  [`${label} private host`, `${prefix}private.${control}docs.example.test/`, true],
  [`${label} public docs`, `${prefix}do${control}cs.example.test/`, false],
] as const);
const networkEscapeLikeLabel = '\\\\node.\tdocs.example.test/';
const schemeEscapeLikeLabel = 'https:\\\\ndocs.example.test/';
const proseHostCases = [
  ...([
    ['curly double quotes', '“', '”'], ['curly single quotes', '‘', '’'], ['guillemets', '«', '»'],
    ['fullwidth parentheses', '（', '）'], ['ellipsis', '', '…'],
  ] as const).flatMap(([label, opening, closing]) => ([
    ['private host', 'private.example.test', true], ['noncanonical docs subdomain', 'e\u0301.docs.example.test', true],
    ['public docs', 'docs.example.test', false],
  ] as const).map(([authority, host, refused]) => [`${label} ${authority}`, `See ${opening}https://${host}${closing}`, refused] as const)),
  ['private symbol suffix', 'See https://private.example.test©', true],
  ['public-host symbol lookalike', 'See https://docs.example.test©', true],
  ['internal quote docs lookalike', 'See https://private”docs.example.test', true],
  ['quoted apex', 'See “https://example.test”', true],
  ['em dash private prose', 'private.example.test—keep internal.', true],
  ['percent quote private host', 'See https://private.example.test%E2%80%9D', true],
  ['escaped quote private host', 'See https://private.example.test\\u201D', true],
  ['percent quoted public docs', 'See https://docs.example.test%E2%80%9D', false],
  ['escaped quoted public docs', 'See https://docs.example.test\\u201D', false],
  ['raw FEFF public docs', 'https://do\uFEFFcs.example.test/', false],
  ['percent FEFF public docs', 'https://do%EF%BB%BFcs.example.test/', false],
  ['escaped FEFF public docs', 'https://do\\uFEFFcs.example.test/', false],
  ['complete boundary wildcard route', '*.docs.example.test/*', true],
  ['complete boundary ASCII prefix', 'https://private!.docs.example.test/', true],
  ['complete boundary encoded ASCII prefix', 'https://private%21.docs.example.test/', true],
  ['complete boundary internal ASCII quote', 'https://private".docs.example.test/', true],
  ['complete boundary encoded ASCII quote', 'https://private%22.docs.example.test/', true],
  ['authority spelling leading ASCII quote', 'https://"docs.example.test/', true],
  ['authority spelling leading Unicode quote', 'https://“docs.example.test/', true],
  ['authority spelling encoded leading quote', 'https://%E2%80%9Cdocs.example.test/', true],
  ['authority spelling escaped leading quote', 'https://\\u201Cdocs.example.test/', true],
  ['authority spelling bare quoted public docs', 'See “docs.example.test”', false],
  ...([
    ['raw TAB', '\t'], ['raw LF', '\n'], ['raw CR', '\r'],
    ['escaped TAB', '\\u0009'], ['escaped LF', '\\u000a'], ['escaped CR', '\\x0d'],
    ['short escaped TAB', '\\t'], ['short escaped LF', '\\n'], ['short escaped CR', '\\r'],
  ] as const).flatMap(([label, control]) => [
    [`complete boundary ${label} private host`, `https://private${control}.docs.example.test/`, true],
    [`complete boundary ${label} public docs`, `https://do${control}cs.example.test/`, false],
  ] as const),
  ['complete boundary space delimited docs', 'docs.example.test docs.example.test', false],
  ['complete boundary newline delimited docs', 'docs.example.test\ndocs.example.test', false],
  ['complete boundary newline delimited docs URLs', 'https://docs.example.test\nhttps://docs.example.test/', false],
  ['complete boundary quoted docs URL', 'See “https://docs.example.test”', false],
  ['complete boundary gateway reference', 'An @tokedex/gateway example: https://docs.example.test/', false],
  ...authorityControlCases.flatMap(([label, text, refused]) => [
    [`authority spelling raw ${label}`, text, refused],
    [`authority spelling escaped ${label}`, JSON.stringify(text).slice(1, -1)
      .replaceAll('\\t', '\\u0009').replaceAll('\\n', '\\u000a').replaceAll('\\r', '\\u000d'), refused],
  ] as const),
  ['authority spelling ordinary separated prose', 'Public docs.example.test\nOther docs.example.test', false],
  ['authority spelling separate controlled URLs', 'ht\ttps://docs.example.test\nht\ttps://docs.example.test/', false],
  ['authority spelling raw network escape-like label', networkEscapeLikeLabel, true],
  ['authority spelling escaped network escape-like label', JSON.stringify(networkEscapeLikeLabel).slice(1, -1), true],
  ['authority spelling raw scheme escape-like label', schemeEscapeLikeLabel, true],
  ['authority spelling escaped scheme escape-like label', JSON.stringify(schemeEscapeLikeLabel).slice(1, -1), true],
] as const;
const bindingIdentityCases = [
  ['database ID', { d1_databases: [{ database_name: 'synthetic-database-name', database_id: 'synthetic-d1-identity' }] }, 'synthetic-d1-identity'],
  ['preview database ID', { d1_databases: [{ database_name: 'synthetic-database-name', preview_database_id: 'synthetic-preview-d1-identity' }] }, 'synthetic-preview-d1-identity'],
  ['namespace ID', { kv_namespaces: [{ binding: 'CACHE', id: 'synthetic-kv-identity' }] }, 'synthetic-kv-identity'],
  ['preview namespace ID', { kv_namespaces: [{ binding: 'CACHE', preview_id: 'synthetic-preview-kv-identity' }] }, 'synthetic-preview-kv-identity'],
] as const;
const lineTerminators = [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['line separator', '\u2028'], ['paragraph separator', '\u2029']] as const;
const continuedIdentities = [
  ['host', {}, 'https://private.example.test/'], ['worker', {}, 'synthetic-worker'],
  ['account', { account_id: 'synthetic-account' }, 'synthetic-account'],
  ['database name', { d1_databases: [{ database_name: 'synthetic-database' }] }, 'synthetic-database'],
  ...bindingIdentityCases,
  ['bucket', { r2_buckets: [{ bucket_name: 'synthetic-bucket' }] }, 'synthetic-bucket'],
  ['preview bucket', { r2_buckets: [{ bucket_name: 'synthetic-bucket', preview_bucket_name: 'synthetic-preview-bucket' }] }, 'synthetic-preview-bucket'],
  ['producer queue', { queues: { producers: [{ queue: 'synthetic-producer' }] } }, 'synthetic-producer'],
  ['consumer queue', { queues: { consumers: [{ queue: 'synthetic-consumer', dead_letter_queue: 'synthetic-dead-letter' }] } }, 'synthetic-dead-letter'],
  ['dataset', { analytics_engine_datasets: [{ dataset: 'synthetic-dataset' }] }, 'synthetic-dataset'],
  ['tail service', { tail_consumers: [{ service: 'synthetic-tail-service' }] }, 'synthetic-tail-service'],
  ['service binding', { services: [{ service: 'synthetic-bound-service' }] }, 'synthetic-bound-service'],
  ['fixed phrase', { name: 'synthetic managed phrase' }, 'synthetic managed phrase'],
  ['preview variable name', { name: 'SYNTHETIC_PREVIEW_VARIABLE' }, 'SYNTHETIC_PREVIEW_VARIABLE'],
] as const;

function continuedSource(value: string, terminator: string): string {
  const split = value.includes('example') ? value.indexOf('example') + 4 : Math.floor(value.length / 2);
  return `export const value = "${value.slice(0, split)}\\${terminator}${value.slice(split)}";`;
}

function packRelease(directory: string, destination: string): string {
  mkdirSync(destination, { recursive: true });
  const packed = spawnSync('pnpm', ['pack', '--pack-destination', destination], { cwd: directory, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const tarballs = readdirSync(destination).filter((file) => file.endsWith('.tgz'));
  assert.equal(tarballs.length, 1);
  const extracted = spawnSync('tar', ['-xzf', join(destination, tarballs[0]!), '-C', destination], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  return join(destination, 'package');
}

function writeExtractedReleaseFixture(root: string, member: string, text: string): string {
  const directory = join(root, 'package');
  const file = join(directory, member);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'synthetic-release-fixture', version: '0.0.0',
    description: member === 'package.json' ? text : 'Public fixture.' }));
  if (member !== 'package.json') writeFileSync(file, text);
  return directory;
}

function releaseAuthority(root: string, config: unknown = {}) {
  const worker = join(root, 'typescript/apps/cloudflare-worker');
  const docs = join(root, 'docs-website/src/lib');
  mkdirSync(worker, { recursive: true });
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'nav-data.mjs'), 'export const CANONICAL_URL = "https://docs.example.test";\n');
  writeFileSync(join(worker, 'wrangler.jsonc'), JSON.stringify({
    name: 'synthetic-worker', routes: [{ pattern: 'edge.example.test/*', zone_name: 'example.test' }],
    ...config as object,
  }));
  writeFileSync(join(worker, 'wrangler.tail.jsonc'), JSON.stringify({ name: 'synthetic-tail' }));
  return worker;
}

async function invoke(args: string[], env?: Readonly<Record<string, string | undefined>>) {
  let stdout = '';
  let stderr = '';
  const code = await run(args, {
    stdout: (text: string) => { stdout += text; },
    stderr: (text: string) => { stderr += text; },
  }, env);
  return { code, stdout, stderr };
}

const globals = `Global flags:
  -h, --help  boolean; default false; Show help; runs nothing
  --version  boolean; default false; Print the CLI version; reads no profile, credential or host
  --host <url>  url; no default; Gateway address: an HTTPS origin, or HTTP on localhost, 127.0.0.1 or [::1]
  --profile <string>  string; default default; Profile: 1-64 lowercase ASCII letters, digits, dots, underscores or hyphens; start with a letter or digit
  --json [fields]  field-list; no default; Print versioned JSON; optionally keep only these comma-separated fields of data
  --jq <string>  string; no default; Filter the masked JSON with your installed jq; requires --json. A command that is not a read checks that the filter compiles before it sends anything. A filter that fails after a write exits 1 with CHANGE_APPLIED_JQ_FAILED and the unfiltered JSON on stdout: the change was applied. Under --dry-run the same failure is PREVIEW_JQ_FAILED, with nothing applied
  --dry-run  boolean; default false; Show what a write would send without sending it; reads still run
`;
const footer = `Environment:
  TOKEDEX_HOST  Gateway address; --host takes precedence
  TOKEDEX_PROFILE  Profile name; --profile takes precedence
  TOKEDEX_TOKEN  Token for this run only, such as an admin key; requires --host or TOKEDEX_HOST; never printed, and saved only by auth login
  XDG_CONFIG_HOME  Existing absolute directory whose tokedex/ folder holds saved profiles; unset, $HOME/.config is used (HOME must exist)
  HTTP_PROXY  Always honored for HTTP and as HTTPS fallback without Node proxy opt-in; lowercase http_proxy takes precedence
  HTTPS_PROXY  Always honored for HTTPS regardless of NODE_USE_ENV_PROXY or NODE_OPTIONS; lowercase https_proxy takes precedence
  NO_PROXY  Direct-host exclusions for CLI transport, independent of Node proxy opt-in; lowercase no_proxy takes precedence

Exit codes:
  0 success; 1 internal; 2 usage; 3 authentication; 4 forbidden; 5 not_found; 6 conflict; 7 unavailable

${globals}`;






test('usage errors name the flag or argument at fault and what its value needs, never the value', async () => {
  const hint = async (args: string[]) => {
    const result = await invoke([...args, '--dry-run', '--json'], { HOME: '/unavailable/home' });
    assert.equal(result.code, 2, args.join(' ')); assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /DO_NOT_ECHO|-37/u);
    const { error } = JSON.parse(result.stderr) as { error: { code: string; hint: string; fix: string } };
    assert.equal(error.code, 'USAGE');
    return { hint: error.hint, fix: error.fix };
  };
  const edit = ['budgets', 'edit', '--id', 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y3'];
  const negative = await hint([...edit, '--limit', '-37']);
  assert.match(negative.hint, /--limit needs a value/u); assert.match(negative.hint, /--limit=<value>/u); assert.doesNotMatch(negative.hint, /--jq/u);
  assert.deepEqual(await hint([...edit, '--limit=-37']), { hint: 'Invalid value for --limit.',
    fix: 'Use a positive USD amount with at most 9 decimal places, such as 5.00.' });
  assert.equal((await hint(['invites', 'create', '--target', '{}', '--secretless', '--workspace-id', 'DO_NOT_ECHO'])).hint,
    'Flag --workspace-id is not available for this command.');
  const host = await hint(['doctor', '--host', 'DO_NOT_ECHO.example']);
  assert.equal(host.hint, 'Invalid value for --host.'); assert.match(host.fix, /scheme.*https:\/\//u);
  const since = await hint(['usage', 'report', '--since', '2026-11-01']);
  assert.equal(since.hint, 'Invalid value for --since.'); assert.match(since.fix, /time zone/u);
  assert.deepEqual(await hint(['completion', 'DO_NOT_ECHO']), { hint: 'Invalid value for argument shell.', fix: 'Choose one of: bash, zsh, fish.' });
});

test('safe usage errors never echo unknown values and keep stdout clean', async () => {
  for (const args of [['api-keys', 'creat'], ['--value=DO_NOT_ECHO'], ['auth', 'login', '--method', 'DO_NOT_ECHO'],
    ['api-keys', 'create'], ['schema', '--json=DO_NOT_ECHO'], ['schema', '--jq', '.'], ['completion', 'DO_NOT_ECHO']]) {
    const result = await invoke(args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /DO_NOT_ECHO/u);
    const error = JSON.parse(result.stderr);
    assert.deepEqual(Object.keys(error), ['error']);
    assert.deepEqual(Object.keys(error.error), ['code', 'hint', 'fix']);
  }
  assert.match((await invoke(['api-keys', 'creat'])).stderr, /create/u);
});

test('schema, real jq and completion are executable public operations', async () => {
  const result = await invoke(['--json', 'schema']);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.schemaVersion, 'tokedex.cli.v1');
  assert.equal(envelope.command, 'schema');
  assert.equal(envelope.data.schema.root.name, commandName);
  assert.deepEqual(envelope.data.schema.exitCodes.map((e: { code: number }) => e.code), [0, 1, 2, 3, 4, 5, 6, 7]);
  const jq = await invoke(['schema', '--json', '--jq', '.data.schema.root.children | map(.name) | index("api-keys") >= 0']);
  assert.deepEqual(jq, { code: 0, stdout: 'true\n', stderr: '' });
  const empty = await invoke(['schema', '--json', '--jq', 'empty']);
  assert.deepEqual(empty, { code: 0, stdout: '', stderr: '' });
  const invalid = await invoke(['schema', '--json', '--jq', 'INVALID_FILTER_DO_NOT_ECHO(']);
  assert.equal(invalid.code, 2);
  assert.equal(invalid.stdout, '');
  assert.doesNotMatch(invalid.stderr, /INVALID_FILTER/u);
  for (const shell of ['bash', 'zsh', 'fish']) {
    const completion = await invoke(['completion', shell, '--json=script']);
    assert.equal(completion.code, 0);
    assert.match(JSON.parse(completion.stdout).data.script, /api-keys/u);
  }
});



test('a reader closing the stdout pipe early ends large output quietly; any other write failure is reported', async () => {
  const bin = new URL('../bin.mjs', import.meta.url).pathname;
  const exited = (child: ChildProcess) => {
    let stderr = '';
    child.stderr!.setEncoding('utf8'); child.stderr!.on('data', (text: string) => { stderr += text; });
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve) => {
      child.on('close', (code, signal) => { resolve({ code, signal, stderr }); });
    });
  };
  // The schema is far larger than a pipe buffer, like a long audit page piped to head -1.
  for (const args of [['schema', '--json'], ['schema', '--json', '--jq', '.']]) {
    const child = spawn(process.execPath, [bin, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH } });
    child.stdout!.once('data', () => { child.stdout!.destroy(); });
    assert.deepEqual(await exited(child), { code: 0, signal: null, stderr: '' }, args.join(' '));
  }
  // An error envelope piped to a reader that has already closed, as with 2>&1 | head -1, keeps its exit code.
  const refused = spawn(process.execPath, [bin, 'api-keys', 'creat', '--json'], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH } });
  refused.stderr!.destroy();
  assert.deepEqual(await new Promise((resolve) => { refused.on('close', (code, signal) => { resolve({ code, signal }); }); }), { code: 2, signal: null });
  if (!existsSync('/dev/full')) return;
  const full = openSync('/dev/full', 'w');
  try {
    const result = await exited(spawn(process.execPath, [bin, 'schema', '--json'], { stdio: ['ignore', full, 'pipe'], env: { PATH: process.env.PATH } }));
    assert.equal(result.code, 1, result.stderr); assert.equal(JSON.parse(result.stderr).error.code, 'OUTPUT_WRITE_FAILED');
  } finally { closeSync(full); }
});


test('metadata leaves have public help; runtime stubs fail instead of claiming success', async () => {
  const schema = JSON.parse((await invoke(['schema', '--json'])).stdout).data.schema;
  async function walk(node: { name: string; operation: unknown; children: typeof node[] }, path: string[]) {
    assert.equal((await invoke([...path, '--help'])).code, 0);
    for (const child of node.children) await walk(child, [...path, child.name]);
  }
  await walk(schema.root, []);
  for (const args of [['api-keys', 'remove', '--id', 'synthetic-id'],
    ['api-keys', 'retire-secret', '--id', 'synthetic-id', '--generation', '1'], ['users', 'edit', '--id', 'synthetic-id']]) {
    const result = await invoke(args);
    assert.equal(result.code, 7);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'NOT_IMPLEMENTED');
  }
});

test('release text scan rejects synthetic deployment names and hosts, not public docs or branding', () => {
  const policy: ReleaseRule[] = [...syntheticPolicy, { kind: 'zone', value: 'example.test' },
    { kind: 'public-host', value: 'docs.example.test' }];
  for (const rule of policy.filter((rule) => rule.kind !== 'public-host')) {
    assert.throws(() => { assertReleaseText(`prefix ${rule.value.toUpperCase()} suffix`, 'control.js', policy); }, /Managed deployment identity/u);
  }
  for (const allowed of ['https://docs.example.test/for-agents', '@tokedex/cli', 'tokedex',
    'Artificial Analysis', 'TOKEDEX_HOST', 'tokedex.cli.v1']) {
    assert.doesNotThrow(() => { assertReleaseText(allowed, 'allowed-control', policy); });
  }
});

test('synthetic managed authority discriminators run without private apps and refuse partial or malformed inventories', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-release-authority-'));
  try {
    assert.deepEqual(managedReleasePolicy(fixture), []);
    const worker = join(fixture, 'typescript/apps/cloudflare-worker');
    mkdirSync(worker, { recursive: true });
    assert.throws(() => managedReleasePolicy(fixture), /ENOENT/u);
    releaseAuthority(fixture, { name: syntheticManaged[0] });
    rmSync(join(worker, 'wrangler.tail.jsonc'));
    assert.throws(() => managedReleasePolicy(fixture), /ENOENT/u);
    writeFileSync(join(worker, 'wrangler.tail.jsonc'), JSON.stringify({ name: 'synthetic-router-tail' }));
    const policy = managedReleasePolicy(fixture);
    for (const term of [syntheticManaged[0], 'synthetic-router-tail']) {
      assert.ok(policy.some((rule) => rule.value === term));
      assert.throws(() => { assertReleaseText(`prefix ${term!.toUpperCase()} suffix`, 'control.js', policy); }, /Managed deployment identity/u);
    }
    assert.doesNotThrow(() => { assertReleaseText('https://docs.example.test/for-agents', 'allowed-control', policy); });
    writeFileSync(join(worker, 'wrangler.tail.jsonc'), '{}');
    assert.throws(() => managedReleasePolicy(fixture), /Invalid managed Worker scan authority/u);
    writeFileSync(join(worker, 'wrangler.tail.jsonc'), '{');
    assert.throws(() => managedReleasePolicy(fixture), /Invalid managed Worker scan authority/u);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('actual CLI directory packs and passes the release gate without substituting metadata', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-actual-release-'));
  try {
    const actual = new URL('../', import.meta.url).pathname;
    const packed = assertPackedRelease(actual, fixture);
    assert.ok(existsSync(join(packed, 'package.json')));
    for (const entry of readdirSync(actual)) {
      if (/^(?:readme|licen[cs]e|copying)(?:\.|$)/iu.test(entry)) {
        assert.deepEqual(readFileSync(join(packed, entry)), readFileSync(join(actual, entry)));
      }
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

const publicDocsForms = [
  'export const DOCS = "https://docs.example.test";\n\nexport const SITE = "public";',
  'open("https://docs.example.test");\nreturn;',
  'Documentation: https://docs.example.test\nLicense: MIT',
  '<https://docs.example.test>', '<a href="https://docs.example.test">Docs</a>',
  '[docs](https://docs.example.test)\nMore text', 'homepage: https://docs.example.test\nlicense: MIT',
] as const;
for (const [label, prefix] of [['package path', 'See typescript/packages/cli'], ['URL', 'Source: https://github.com/synthetic/repo'],
  ['date', '2026/11/11'], ['fraction', '1/2'], ['sed expression', 's/foo/bar'], ['Windows path', 'C:\\public\\bin']] as const) {
  for (const [controlName, control] of [['TAB', '\t'], ['LF', '\n'], ['CRLF', '\r\n']] as const) for (const host of ['example.test', 'example.test/*']) {
    test(`release separated apex after ${label} with ${controlName} route=${host.endsWith('*')}`, () => {
      assert.throws(() => assertReleaseText(`${prefix}${control}${host} is internal`, 'separated authority',
        [{ kind: 'zone', value: 'example.test' }, { kind: 'public-host', value: 'docs.example.test' }]), /Managed deployment identity/u);
    });
  }
}
for (const [index, text] of publicDocsForms.entries()) test(`release public docs syntax control ${index}`, () => {
  const policy: ReleaseRule[] = [{ kind: 'zone', value: 'example.test' }, { kind: 'public-host', value: 'docs.example.test' }];
  assert.doesNotThrow(() => assertReleaseText(text, 'public docs syntax', policy));
  for (const privateHost of ['docs.example.test.evil.test', 'private.docs.example.test', 'private.ｅｘａｍｐｌｅ.test']) {
    assert.throws(() => assertReleaseText(text.replaceAll('docs.example.test', privateHost), 'syntax lookalike', policy), /Managed deployment identity/u);
  }
});
for (const [label, text, limited] of [
  ['many bare tokens', 'public '.repeat(110_000), false],
  ['deep percent nesting', `%${'25'.repeat(20_000)}2e`, true],
  ['long controlled scheme', `h${'\t'.repeat(100_000)}ttps://docs.example.test/`, true],
] as const) test(`release large input is bounded for ${label}`, () => {
  const scan = () => assertReleaseText(text, 'large synthetic input', [{ kind: 'zone', value: 'example.test' }]);
  if (limited) assert.throws(scan, (error: unknown) => {
    assert.ok(error instanceof Error && !(error instanceof RangeError));
    assert.match(error.message, /scan limit/u);
    return true;
  });
  else assert.doesNotThrow(scan);
});
test('release scanner handles a large synthetic catalogue without a runtime exception', () => {
  const models = Array.from({ length: 8_000 }, (_, index) => ({
    id: `synthetic/model-${index}`,
    provider: 'synthetic-provider',
    displayName: `Synthetic model ${index}`,
    endpoint: `https://model-${index}.public.invalid/inference`,
    limits: { contextTokens: 8192, maxOutputTokens: 1024 },
    pricing: { input: 0.25, output: 1, currency: 'USD' },
    capabilities: { input: ['text'], output: ['text'], streaming: true, tools: false },
  }));
  const text = JSON.stringify({ version: 1, models }, null, 2);
  assert.ok(text.length > 4_000_000);
  assert.ok(text.match(/\S+/gu)!.length > 200_000);
  const policy: ReleaseRule[] = [{ kind: 'zone', value: 'example.test' }];
  assert.doesNotThrow(() => assertReleaseText(text, 'large synthetic catalogue', policy));
  models.at(-1)!.endpoint = 'https://private.example.test/inference';
  assert.throws(() => assertReleaseText(JSON.stringify({ version: 1, models }, null, 2), 'large synthetic catalogue', policy), /Managed deployment identity/u);
});

test('the docs host is the only public exemption and is exact', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-public-authority-'));
  try {
    releaseAuthority(root);
    const policy = managedReleasePolicy(root);
    assert.deepEqual(policy.filter((rule) => rule.kind === 'public-host').map((rule) => rule.value), ['docs.example.test']);
    assert.doesNotThrow(() => assertReleaseText('docs.example.test', 'public authority', policy));
    for (const refused of ['sibling.example.test', 'router.example.test', 'synthetic-worker',
      'private.docs.example.test', 'docs.example.test.evil.test', 'security@example.test']) {
      assert.throws(() => assertReleaseText(refused, 'public authority negative', policy), /Managed deployment identity/u);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const host of ['tenant.example.test', 'node.example.test', 'relay.example.test']) for (const field of ['zone', 'route host'] as const) {
  test(`release authority refuses a ${field} whose first label reads as a control escape: ${host}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-control-label-'));
    try {
      const zone = field === 'zone' ? host : 'example.test';
      releaseAuthority(root, { routes: [{ pattern: `${host}/*`, zone_name: zone }] });
      assert.throws(() => managedReleasePolicy(root), /Invalid managed Worker scan authority/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('release authority refuses a first label that reads as a hex or Unicode escape, not a nearby non-hex label', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-escape-label-'));
  try {
    for (const [zone, host, refused] of [
      ['x1f.example.test', 'x1f.example.test', true], ['example.test', 'u00af.example.test', true],
      ['xz1f.example.test', 'xz1f.example.test', false], ['example.test', 'u00ag.example.test', false],
    ] as const) {
      releaseAuthority(root, { routes: [{ pattern: `${host}/*`, zone_name: zone }] });
      if (refused) assert.throws(() => managedReleasePolicy(root), /Invalid managed Worker scan authority/u, host);
      else assert.ok(managedReleasePolicy(root).some((rule) => rule.kind === 'route-host' && rule.value === host), host);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


for (const config of [{ account_id: 'docs.example.test' }, { routes: [{ pattern: 'docs.example.test/*', zone_name: 'example.test' }] }]) {
}

test('release plain-text scan refuses backslash-continued identities at every JSON depth', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-continuation-'));
  try {
    for (const [label, config, value] of continuedIdentities) {
      releaseAuthority(root, config);
      const policy = managedReleasePolicy(root);
      for (const [terminatorName, terminator] of lineTerminators) {
        let source = continuedSource(value, terminator);
        for (let depth = 0; depth < 4; depth++) {
          assert.throws(() => { assertReleaseText(source, 'continued source', policy); }, /Managed deployment identity/u,
            `${label} ${terminatorName} depth ${depth}`);
          source = JSON.stringify({ sourcesContent: [source] });
        }
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('release plain-text scan preserves continued public docs and ordinary separated prose', () => {
  const policy: ReleaseRule[] = [{ kind: 'zone', value: 'example.test' }, { kind: 'public-host', value: 'docs.example.test' },
    { kind: 'term', value: 'synthetic-worker' }];
  for (const [, terminator] of lineTerminators) {
    for (const text of [continuedSource('https://docs.example.test/', terminator),
      `synthetic-${terminator}worker`, `Public docs.example.test${terminator}Other docs.example.test`]) {
      let source = text;
      for (let depth = 0; depth < 4; depth++) {
        assert.doesNotThrow(() => { assertReleaseText(source, 'public continuation control', policy); });
        source = JSON.stringify({ sourcesContent: [source] });
      }
    }
  }
});

for (const [label, refused] of [
  ['public docs and gateway prose', false], ['private README authority', true],
  ['private packed member path', true], ['gateway runtime', true],
  ['missing compiled output', true], ['malformed source authority', true],
  ['separated README TAB', true], ['separated README LF', true], ['separated README CRLF', true],
  ['separated guide TAB', true], ['separated guide LF', true], ['separated guide CRLF', true],
  ['public docs README syntax', false], ['public docs runtime syntax', false],
] as const) test(`npm publishing dry-run enforces the real packed gate for ${label}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-publish-gate-'));
  try {
    const worker = releaseAuthority(root);
    const cli = join(root, 'typescript/packages/cli');
    mkdirSync(join(cli, 'dist'), { recursive: true });
    mkdirSync(join(cli, 'scripts'));
    mkdirSync(join(cli, 'generated'));
    mkdirSync(join(cli, 'src'));
    cpSync(new URL('../scripts/release-boundary.ts', import.meta.url), join(cli, 'scripts/release-boundary.ts'));
    cpSync(new URL('../scripts/gitleaks.toml', import.meta.url), join(cli, 'scripts/gitleaks.toml'));
    cpSync(new URL('../package.json', import.meta.url), join(cli, 'package.json'));
    // The release secret scan reads its pin and configuration from the repository root.
    for (const file of ['scripts/install-gitleaks.sh', '.gitleaks.toml']) {
      cpSync(new URL(`../../../../${file}`, import.meta.url), join(root, file));
    }
    // Only dependency resolution is shared; package bytes and authority are synthetic.
    cpSync(dirname(createRequire(import.meta.url).resolve('strip-json-comments')),
      join(cli, 'node_modules/strip-json-comments'), { recursive: true });
    writeFileSync(join(cli, 'bin.mjs'), 'import "./dist/bin.js";');
    writeFileSync(join(cli, 'dist/bin.js'), 'export {};');
    writeFileSync(join(cli, 'dist/main.js'), 'export {};');
    writeFileSync(join(cli, 'dist/main.d.ts'), 'export {};');
    writeFileSync(join(cli, 'generated/guide.json'), '{}');
    writeFileSync(join(cli, 'README.md'), 'Public https://docs.example.test/ and @tokedex/gateway examples.');
    if (label.startsWith('separated')) {
      const control = label.endsWith('CRLF') ? '\r\n' : label.endsWith('LF') ? '\n' : '\t';
      const text = `See typescript/packages/cli${control}example.test/* is internal`;
      writeFileSync(join(cli, label.includes('README') ? 'README.md' : 'generated/guide.json'),
        label.includes('README') ? text : JSON.stringify({ text }));
    }
    if (label === 'public docs README syntax') writeFileSync(join(cli, 'README.md'), publicDocsForms.join('\n\n'));
    if (label === 'public docs runtime syntax') writeFileSync(join(cli, 'dist/main.js'), publicDocsForms[0]);
    if (label === 'private README authority') writeFileSync(join(cli, 'README.md'), 'https://private.\tdocs.example.test/');
    if (label === 'private packed member path') writeFileSync(join(cli, 'dist/synthetic-worker.txt'), 'Harmless content.');
    if (label === 'gateway runtime') writeFileSync(join(cli, 'dist/main.js'), 'import "@tokedex/gateway";');
    if (label === 'missing compiled output') rmSync(join(cli, 'dist'), { recursive: true });
    if (label === 'malformed source authority') writeFileSync(join(worker, 'wrangler.tail.jsonc'), '{}');
    const result = spawnSync('npm', ['publish', '--dry-run', '--access=public', '--registry=http://127.0.0.1:9',
      `--userconfig=${join(root, 'no-user-config')}`, `--globalconfig=${join(root, 'no-global-config')}`], {
      cwd: cli, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, npm_config_cache: join(root, 'cache'),
        COREPACK_ENABLE_NETWORK: '0', COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), '.cache/node/corepack') },
    });
    if (!refused && result.status !== 0) assert.fail(result.stdout + result.stderr);
    assert.equal(result.status === 0, !refused, 'The npm publishing lifecycle must propagate the packed release decision.');
    if (refused) assert.doesNotMatch(result.stdout + result.stderr, /synthetic-worker\.txt/u);
    if (label === 'private README authority') assert.match(result.stdout + result.stderr, /Managed deployment identity[^\n]*README\.md/u);
    if (label === 'missing compiled output') assert.match(result.stdout + result.stderr, /required packed file[^\n]*dist\/bin\.js/u);
    if (label === 'malformed source authority') assert.match(result.stdout + result.stderr, /Invalid managed Worker scan authority/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The release gate as publishing runs it: the package's own prepublishOnly script
// packs this built package and scans it with gitleaks.
test('the prepublishOnly script passes the release gate on the built package', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-prepublish-'));
  try {
    const result = spawnSync('npm', ['run', '--silent', 'prepublishOnly'], {
      cwd: new URL('../', import.meta.url).pathname, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir(), npm_config_cache: join(root, 'cache') },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pnpm pack does not run prepublishOnly, while npm publishing dry-run propagates its failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-pack-lifecycle-'));
  try {
    const cli = join(root, 'cli');
    mkdirSync(cli);
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'synthetic-release-lifecycle', version: '0.0.0',
      scripts: { prepublishOnly: `${JSON.stringify(process.execPath)} -e "process.exit(29)"` } }));
    assert.doesNotThrow(() => { packRelease(cli, join(root, 'packed')); });
    const result = spawnSync('npm', ['publish', '--dry-run', '--registry=http://127.0.0.1:9',
      `--userconfig=${join(root, 'no-user-config')}`, `--globalconfig=${join(root, 'no-global-config')}`], {
      cwd: cli, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, npm_config_cache: join(root, 'cache') },
    });
    assert.equal(result.status, 29);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


for (const [label, text] of [
  ['apex', 'https://example.test/'],
  ['arbitrary subdomain', 'https://arbitrary.deep.example.test/'],
  ['escaped dot', 'https://arbitrary.example\\.test/'],
  ['unicode escaped dot', 'https://arbitrary.example\\u002etest/'],
  ['hex escaped dot', 'https://arbitrary.example\\x2etest/'],
  ['percent encoded dot', 'https://arbitrary.example%2Etest/'],
  ['percent encoded host', 'https://%65xample%2etest/'],
  ['nested encoded dot', 'https://example%252etest/'],
  ['public host subdomain', 'https://private.docs.example.test/'],
  ['public host unicode subdomain', 'https://é.docs.example.test/'],
  ['public host lookalike', 'https://docs.example.test.evil.test/'],
  ['public host suffix lookalike', 'https://docs.example.test-evil.test/'],
  ...unicodeHostCases,
] as const) test(`release zone policy rejects ${label}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-zone-policy-'));
  try {
    releaseAuthority(root, { name: 'tokedex' });
    const policy = managedReleasePolicy(root);
    for (const allowed of ['https://docs.example.test/guide tokedex @tokedex/cli', 'https://DOCS%2Eexample.test/guide',
      'https://docs.example\\.test/guide', 'https://notexample.test/', 'https://ｄｏｃｓ.example.test/guide',
      'https://docs\uFF0Eexample.test/guide', 'https://docs.example\u3002test/guide', 'https://docs\uFF61example.test/guide']) {
      assert.doesNotThrow(() => { assertReleaseText(allowed, 'public-control', policy); });
    }
    assert.throws(() => { assertReleaseText(text, 'zone-control', policy); }, /Managed deployment identity/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [label, relative, refused] of [
  ['worker identity', 'dist/synthetic-private-worker.txt', true],
  ['zone identity', 'dist/private.example.test.txt', true],
  ['public-docs subdomain', 'dist/private.docs.example.test.txt', true],
  ['harmless name', 'dist/public-resource.txt', false],
] as const) test(`packed member paths reject identities and sanitize diagnostics for ${label}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-member-policy-'));
  try {
    releaseAuthority(root, { name: 'synthetic-private-worker' });
    const cli = join(root, 'cli');
    mkdirSync(join(cli, 'dist'), { recursive: true });
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'synthetic-release-fixture', version: '0.0.0', files: ['dist'] }));
    writeFileSync(join(cli, relative), 'Harmless content.');
    const packed = packRelease(cli, join(root, 'packed'));
    assert.equal(readFileSync(join(packed, relative), 'utf8'), 'Harmless content.');
    const scan = () => { assertReleasePackage(packed, managedReleasePolicy(root)); };
    if (refused) assert.throws(scan, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Managed deployment identity in release file: packed member path \((?:term|zone) rule\)$/u);
      assert.ok(!error.message.includes(relative.split('/').at(-1)!));
      return true;
    });
    else assert.doesNotThrow(scan);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


// The archive and publish tests above exercise packing. These matrices vary
// what the scanner receives in an extracted package.
for (const target of ['text', 'package.json', 'README.md', 'dist/control.js']) for (const [label, text, refused] of proseHostCases) {
  test(`release prose policy handles ${label} in ${target}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-prose-policy-'));
    try {
      releaseAuthority(root);
      const packed = target === 'text' ? undefined : writeExtractedReleaseFixture(root, target, text);
      const scan = packed === undefined
        ? () => { assertReleaseText(text, 'prose-control', [{ kind: 'zone', value: 'example.test' }, { kind: 'public-host', value: 'docs.example.test' }]); }
        : () => { assertReleasePackage(packed, managedReleasePolicy(root)); };
      if (refused) assert.throws(scan, /Managed deployment identity/u);
      else if (target === 'dist/control.js' && text.includes('@tokedex/gateway')) assert.throws(scan, /Gateway runtime or type dependency/u);
      else assert.doesNotThrow(scan);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const relative of ['package.json', 'README.md']) for (const [label, text, config] of [
  ...unicodeHostCases.map(([label, text]) => [label, text, {}] as const),
  ['preview bucket name', 'synthetic-preview-bucket', { r2_buckets: [{ bucket_name: 'synthetic-main-bucket', preview_bucket_name: 'synthetic-preview-bucket' }] }],
  ...bindingIdentityCases.map(([label, config, text]) => [label, text, config] as const),
] as const) test(`packed metadata rejects ${label} in ${relative}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-packed-metadata-'));
  try {
    releaseAuthority(root, config);
    const packed = writeExtractedReleaseFixture(root, relative, text);
    assert.throws(() => { assertReleasePackage(packed, managedReleasePolicy(root)); }, /Managed deployment identity/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [authority, file, environment] of [
  ['worker root', 'wrangler.jsonc', false], ['worker environment', 'wrangler.jsonc', true],
  ['tail root', 'wrangler.tail.jsonc', false], ['tail environment', 'wrangler.tail.jsonc', true],
] as const) for (const [label, config, text] of [
  ['worker', { name: 'synthetic-private-worker' }, 'synthetic-private-worker'],
  ['environment worker', { env: { fixture: { name: 'synthetic-env-worker' } } }, 'synthetic-env-worker'],
  ['environment zone', { env: { fixture: { name: 'tokedex', routes: [{ pattern: '*.other.test/*', zone_name: 'other.test' }] } } }, 'https://other.test/'],
  ['public docs wildcard route', { routes: [{ pattern: '*.docs.example.test/*', zone_name: 'example.test' }] }, '*.docs.example.test/*'],
  ['tail service', { tail_consumers: [{ service: 'synthetic-tail-service' }] }, 'synthetic-tail-service'],
  ['service binding', { services: [{ binding: 'SERVICE', service: 'synthetic-bound-service' }] }, 'synthetic-bound-service'],
  ['account', { account_id: 'synthetic-account-identity' }, 'synthetic-account-identity'],
  ['database', { d1_databases: [{ binding: 'DB', database_name: 'synthetic-database' }] }, 'synthetic-database'],
  ...bindingIdentityCases,
  ['bucket', { r2_buckets: [{ binding: 'BUCKET', bucket_name: 'synthetic-bucket' }] }, 'synthetic-bucket'],
  ['preview bucket', { r2_buckets: [{ bucket_name: 'synthetic-bucket', preview_bucket_name: 'synthetic-preview-bucket' }] }, 'synthetic-preview-bucket'],
  ['producer', { queues: { producers: [{ binding: 'Q', queue: 'synthetic-producer' }] } }, 'synthetic-producer'],
  ['consumer', { queues: { consumers: [{ queue: 'synthetic-consumer' }] } }, 'synthetic-consumer'],
  ['dead letter', { queues: { consumers: [{ queue: 'synthetic-main', dead_letter_queue: 'synthetic-dead-letter' }] } }, 'synthetic-dead-letter'],
  ['analytics', { analytics_engine_datasets: [{ binding: 'DATA', dataset: 'synthetic-dataset' }] }, 'synthetic-dataset'],
  ['fixed phrase', { name: 'synthetic managed phrase' }, 'synthetic managed phrase'],
  ['preview variable name', { name: 'SYNTHETIC_PREVIEW_VARIABLE' }, 'SYNTHETIC_PREVIEW_VARIABLE'],
] as const) test(`release identity policy rejects planted ${label} in ${authority}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-identity-policy-'));
  try {
    const worker = releaseAuthority(root);
    const deployment = { name: 'tokedex', ...config };
    writeFileSync(join(worker, file), JSON.stringify(environment ? { name: 'tokedex', env: { fixture: deployment } } : deployment));
    if (label === 'public docs wildcard route') {
      assert.throws(() => managedReleasePolicy(root), /Invalid managed Worker scan authority/u);
      return;
    }
    const policy = managedReleasePolicy(root);
    assert.doesNotThrow(() => { assertReleaseText('DB CACHE @tokedex/cli synthetic-unrelated-resource', 'public-control', policy); });
    assert.throws(() => { assertReleaseText(text, 'identity-control', policy); }, /Managed deployment identity/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a release identity inventory enforces the same rules without the managed deployment', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-release-identities-'));
  try {
    const file = join(root, 'identities.json');
    mkdirSync(join(root, 'docs-website/src/lib'), { recursive: true });
    writeFileSync(join(root, 'docs-website/src/lib/nav-data.mjs'), "export const CANONICAL_URL = 'https://docs.example.org';");
    writeFileSync(file, JSON.stringify({ terms: ['retired-service'], zones: ['example.test'], hosts: ['api.example.test'] }));
    const policy = managedReleasePolicy(root, undefined, file);
    for (const value of ['retired-service', 'api.example.test', 'other.example.test']) {
      assert.throws(() => assertReleaseText(value, 'fixture', policy), /Managed deployment identity/u);
    }
    writeFileSync(file, JSON.stringify({ terms: ['retired-service'], zones: ['example.test'], hosts: [] }));
    assert.throws(() => managedReleasePolicy(root, undefined, file));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const file of ['wrangler.jsonc', 'wrangler.tail.jsonc']) for (const environment of [false, true]) {
  test(`release binding authority accepts local-only bindings without IDs in ${file} environment=${environment}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-local-bindings-'));
    try {
      const worker = releaseAuthority(root);
      const deployment = { name: 'tokedex', d1_databases: [{ binding: 'DB', database_name: 'synthetic-local-database', remote: true }],
        kv_namespaces: [{ binding: 'CACHE', remote: true }], r2_buckets: [{ bucket_name: 'synthetic-local-bucket', remote: true }] };
      writeFileSync(join(worker, file), JSON.stringify(environment ? { name: 'tokedex', env: { fixture: deployment } } : deployment));
      assert.doesNotThrow(() => { assertReleaseText('DB CACHE @tokedex/cli', 'public-control', managedReleasePolicy(root)); });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const file of ['wrangler.jsonc', 'wrangler.tail.jsonc']) for (const environment of [false, true]) for (const [label, malformed] of [
  ['root', []], ['name', { name: 3 }], ['env', { env: [] }], ['environment', { env: { fixture: null } }],
  ['routes', { routes: {} }], ['route', { routes: [null] }],
  ['zone missing', { routes: [{ pattern: 'router.example.test/*' }] }],
  ['zone type', { routes: [{ pattern: 'router.example.test/*', zone_name: [] }] }],
  ['zone empty', { routes: [{ pattern: 'router.example.test/*', zone_name: '' }] }],
  ['zone invalid', { routes: [{ pattern: 'router.example.test/*', zone_name: 'https://example.test' }] }],
  ['pattern type', { routes: [{ pattern: [], zone_name: 'example.test' }] }],
  ['pattern outside zone', { routes: [{ pattern: 'other.invalid/*', zone_name: 'example.test' }] }],
  ['account', { account_id: {} }], ['tail', { tail_consumers: {} }], ['tail service', { tail_consumers: [{}] }],
  ['services', { services: [null] }], ['service name', { services: [{ service: [] }] }],
  ['databases', { d1_databases: {} }], ['database name', { d1_databases: [{}] }],
  ['database ID type', { d1_databases: [{ database_name: 'synthetic-database', database_id: [] }] }],
  ['database ID empty', { d1_databases: [{ database_name: 'synthetic-database', database_id: '' }] }],
  ['preview database ID type', { d1_databases: [{ database_name: 'synthetic-database', preview_database_id: false }] }],
  ['preview database ID empty', { d1_databases: [{ database_name: 'synthetic-database', preview_database_id: '' }] }],
  ['namespaces shape', { kv_namespaces: {} }], ['namespace entry', { kv_namespaces: [null] }],
  ['namespace binding', { kv_namespaces: [{}] }],
  ['namespace ID type', { kv_namespaces: [{ binding: 'CACHE', id: [] }] }],
  ['namespace ID empty', { kv_namespaces: [{ binding: 'CACHE', id: '' }] }],
  ['preview namespace ID type', { kv_namespaces: [{ binding: 'CACHE', preview_id: null }] }],
  ['preview namespace ID empty', { kv_namespaces: [{ binding: 'CACHE', preview_id: '' }] }],
  ['buckets', { r2_buckets: null }], ['bucket name', { r2_buckets: [{ bucket_name: '' }] }],
  ['preview bucket type', { r2_buckets: [{ bucket_name: 'synthetic-bucket', preview_bucket_name: [] }] }],
  ['preview bucket empty', { r2_buckets: [{ bucket_name: 'synthetic-bucket', preview_bucket_name: '' }] }],
  ['queues', { queues: [] }], ['producers', { queues: { producers: {} } }],
  ['producer name', { queues: { producers: [{}] } }], ['consumers', { queues: { consumers: null } }],
  ['dead letter name', { queues: { consumers: [{ queue: 'synthetic-main', dead_letter_queue: false }] } }],
  ['analytics', { analytics_engine_datasets: {} }], ['dataset name', { analytics_engine_datasets: [{}] }],
] as const) test(`release authority fails closed for malformed ${label} in ${file} environment=${environment}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-malformed-policy-'));
  try {
    const worker = releaseAuthority(root);
    const deployment = Array.isArray(malformed) ? malformed : { name: 'tokedex', ...malformed };
    writeFileSync(join(worker, file), JSON.stringify(environment ? { name: 'tokedex', env: { fixture: deployment } } : deployment));
    assert.throws(() => managedReleasePolicy(root), /Invalid managed Worker scan authority/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('release authority requires a well-formed public docs origin only in full checkouts', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-docs-policy-'));
  try {
    assert.deepEqual(managedReleasePolicy(root), []);
    releaseAuthority(root);
    const docs = join(root, 'docs-website/src/lib/nav-data.mjs');
    rmSync(docs);
    assert.throws(() => managedReleasePolicy(root));
    for (const source of ['', 'export const CANONICAL_URL = 3;', 'export const CANONICAL_URL = "not a URL";',
      'export const CANONICAL_URL = "https://docs.example.test/path";']) {
      writeFileSync(docs, source);
      assert.throws(() => managedReleasePolicy(root));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe('renamed package bin metadata drives public executable identity', () => {
  let fixture = '';
  let cli = '';
  const alternate = 'cedar-control-fixture';
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    bin: Record<string, string>;
  };
  const executable = Object.values(manifest.bin)[0]!;
  const execute = (...args: string[]) => spawnSync(process.execPath, [join(cli, executable), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH }, maxBuffer: 4 * 1024 * 1024,
  });
  beforeAll(() => {
    fixture = mkdtempSync(join(tmpdir(), 'cli-command-identity-'));
    cli = join(fixture, 'typescript/packages/cli');
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ ...manifest, bin: { [alternate]: executable } }));
    cpSync(new URL('../bin.mjs', import.meta.url), join(cli, 'bin.mjs'));
    cpSync(new URL('../dist', import.meta.url), join(cli, 'dist'), { recursive: true });
    mkdirSync(join(cli, 'node_modules'));
    cpSync(dirname(createRequire(import.meta.url).resolve('undici/package.json')), join(cli, 'node_modules/undici'), { recursive: true });
  });
  afterAll(() => { rmSync(fixture, { recursive: true, force: true }); });
  test('schema root and every example use the renamed command', () => {
    const result = execute('schema', '--json');
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.schemaVersion, 'tokedex.cli.v1');
    assert.equal(output.data.schema.root.name, alternate);
    const walk = (node: { examples: { command: string }[]; children: typeof node[] }) => {
      for (const example of node.examples) assert.ok(example.command.startsWith(`${alternate} `), example.command);
      for (const child of node.children) walk(child);
    };
    walk(output.data.schema.root);
  });
  for (const shell of ['bash', 'fish', 'zsh']) test(`${shell} registers the renamed executable`, () => {
    // Required, never skipped: Upstream CI installs fish and zsh.
    assert.equal(spawnSync(shell, ['--version']).error, undefined, `${shell} is required to check native completion; install it`);
    const script = execute('completion', shell);
    assert.equal(script.status, 0, script.stderr);
    if (shell === 'zsh') assert.ok(script.stdout.startsWith(`#compdef ${alternate}\n`));
    if (shell === 'fish') {
      assert.ok(script.stdout.includes(`complete -c ${alternate} -f\n`));
      assert.ok(script.stdout.includes(`function __${alternate.replaceAll('-', '_')}_path\n`));
      assert.ok(!script.stdout.includes('__tokedex_path'));
    }
    const originalFish = shell === 'fish' ? spawnSync(process.execPath,
      [new URL('../bin.mjs', import.meta.url).pathname, 'completion', 'fish'], { encoding: 'utf8' }) : undefined;
    if (originalFish) assert.equal(originalFish.status, 0, originalFish.stderr);
    const input = shell === 'bash'
      ? `${script.stdout}\ncomplete -p ${alternate}\nCOMP_WORDS=(${alternate} api-keys cr); COMP_CWORD=2; _tokedex_complete; printf '%s\\n' "\${COMPREPLY[@]}"\n`
      : shell === 'fish' ? `${originalFish!.stdout}\n${script.stdout}\ncomplete -C '${alternate} api-keys cr'\ncomplete -C '${alternate} auth login --method '\ncomplete -C '${alternate} completion '\ncomplete -C '${commandName} auth login --method ' | string match -q 'browser*'; or exit 11\n`
        : `compdef() { printf '%s\\n' "$@"; }\n${script.stdout}`;
    const result = spawnSync(shell, shell === 'bash' ? ['--noprofile', '--norc'] : shell === 'fish' ? ['--no-config', '-c', input] : ['-f'], {
      encoding: 'utf8', input: shell === 'fish' ? undefined : input,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    if (shell === 'zsh') assert.equal(result.stdout, `_tokedex_complete\n${alternate}\n`);
    else assert.ok(result.stdout.split('\n').some((line) => line.split('\t')[0] === 'create'), result.stdout);
    if (shell === 'fish') for (const value of ['browser', 'token', 'bash', 'fish', 'zsh']) {
      assert.ok(result.stdout.split('\n').some((line) => line.split('\t')[0] === value), result.stdout);
    }
  });
});

test('optional JSON fields respect current command context and never select envelope keys', async () => {
  for (const args of [['--json', 'schema'], ['schema', '--json', 'schema']]) {
    const result = await invoke(args);
    assert.equal(result.code, 0);
    assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ['schemaVersion', 'command', 'data']);
    assert.deepEqual(Object.keys(JSON.parse(result.stdout).data), ['schema']);
  }
  for (const args of [['schema', '--json=command'], ['schema', '--json=true'], ['-host', 'https://gateway.example.test', 'schema']]) {
    assert.equal((await invoke(args)).code, 2);
  }
});


test('real bin jq has no shell expansion, no credential environment and safe failures', () => {
  const bin = new URL('../dist/bin.js', import.meta.url).pathname;
  const env = { PATH: process.env.PATH, TOKEDEX_TOKEN: 'synthetic-do-not-inherit' };
  for (const { filter, output } of [
    { filter: '-1', output: '-1\n' },
    { filter: 'def f: .command; f', output: '"schema"\n' },
    { filter: 'env.TOKEDEX_TOKEN', output: 'null\n' },
    { filter: '"$(printf shell-expansion)"', output: '"$(printf shell-expansion)"\n' },
  ]) {
    const result = spawnSync(process.execPath, [bin, 'schema', '--json', '--jq', filter], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, output);
  }
  const missing = spawnSync(process.execPath, [bin, 'schema', '--json', '--jq', '.'], { encoding: 'utf8', env: { PATH: '/no-jq-here' } });
  assert.equal(missing.status, 7);
  assert.equal(missing.stdout, '');
  assert.equal(JSON.parse(missing.stderr).error.code, 'JQ_UNAVAILABLE');
  const partial = spawnSync(process.execPath, [bin, 'schema', '--json', '--jq', '., error("synthetic-private-error")'], { encoding: 'utf8', env });
  assert.equal(partial.status, 2);
  assert.equal(partial.stdout, '');
  assert.doesNotMatch(partial.stderr, /synthetic-private-error/u);
});

test('optional JSON preserves outstanding enum and free-form positional arguments', async () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const outputs: string[] = [];
    for (const args of [['--json', 'completion', shell], ['completion', '--json', shell],
      ['completion', shell, '--json'], ['completion', '--json=script', shell]]) {
      const result = await invoke(args);
      assert.equal(result.code, 0, `${JSON.stringify(args)}: ${result.stderr}`);
      assert.equal(result.stderr, '');
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.schemaVersion, 'tokedex.cli.v1');
      assert.equal(envelope.command, 'completion');
      outputs.push(envelope.data.script);
    }
    assert.ok(outputs.every((script) => script === outputs[0]));
  }
  for (const path of ['/synthetic-status', '/schema']) {
    for (const args of [['--json', 'api', 'POST', path], ['api', '--json', 'POST', path],
      ['api', 'POST', '--json', path], ['api', 'POST', path, '--json']]) {
      const result = await invoke([...args, '--dry-run'], {});
      assert.equal(result.code, 0, `${JSON.stringify(args)}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).data.request.method, 'POST');
      assert.equal(JSON.parse(result.stdout).data.preview.applied, false);
    }
  }
});



test('recognized help aliases and true values bypass validation before dispatch', async () => {
  for (const flag of ['-h', '--help', '-h=true', '--help=true']) {
    for (const args of [['api-keys', 'remove', '--id', 'synthetic-id', flag],
      ['--host', 'synthetic-invalid-host', 'api-keys', 'remove', flag], ['api-keys', 'rem', flag],
      ['api-keys', 'synthetic-malformed-word', flag]]) {
      const result = await invoke([...args, '--json=path']);
      assert.equal(result.code, 0, `${JSON.stringify(args)}: ${result.stderr}`);
      assert.equal(result.stderr, '');
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.schemaVersion, 'tokedex.cli-help.v1');
      assert.deepEqual(envelope.data.path, args.includes('remove') ? ['api-keys', 'remove'] : ['api-keys']);
      assert.doesNotMatch(result.stdout, /synthetic-invalid-host|synthetic-malformed-word/u);
    }
  }
  for (const flag of ['-h=false', '--help=false']) {
    const dispatched = await invoke(['api-keys', 'remove', '--id', 'synthetic-id', flag]);
    assert.equal(dispatched.code, 7);
    assert.equal(dispatched.stdout, '');
    assert.equal(JSON.parse(dispatched.stderr).error.code, 'NOT_IMPLEMENTED');
    assert.equal((await invoke(['api-keys', 'remove', flag])).code, 2);
  }
  for (const flag of ['-h=synthetic-invalid-boolean', '--help=synthetic-invalid-boolean']) {
    const result = await invoke(['api-keys', 'remove', '--id', 'synthetic-id', flag]);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /synthetic-invalid-boolean/u);
  }
});

test('end-of-options prevents help-looking positionals from becoming help options', async () => {
  for (const args of [['completion', '--', '--help'], ['completion', '--', '-h=true'],
    ['completion', 'bash', '--', '-h'], ['api-keys', 'remove', '--id', 'synthetic-id', '--', '--help=true'],
    ['--', '--help']]) {
    const result = await invoke(args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'USAGE');
  }
  const beforeMarker = await invoke(['completion', '-h=true', '--json=path', '--', '--help']);
  assert.equal(beforeMarker.code, 0);
  assert.deepEqual(JSON.parse(beforeMarker.stdout).data.path, ['completion']);
});

test('consumed help-looking values never request help; non-read jq filters still preflight', async () => {
  for (const [args, exit, code] of [
    [['api-keys', 'remove', '--id=-h'], 7, 'NOT_IMPLEMENTED'],
    [['api-keys', 'remove', '--id=--help'], 7, 'NOT_IMPLEMENTED'],
    [['api-keys', 'remove', '--id', 'synthetic-id', '--json', '--jq=-h'], 2, 'USAGE'],
    [['api-keys', 'remove', '--id', 'synthetic-id', '--json', '--jq=--help'], 2, 'USAGE'],
  ] as const) {
    const result = await invoke([...args]);
    assert.equal(result.code, exit, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, code);
  }
});

test('native Fish completion preserves optional JSON flag ordering and schema enums', async () => {
  // Required, never skipped: Upstream CI installs fish.
  const available = spawnSync('fish', ['--version'], { encoding: 'utf8' });
  assert.equal(available.error, undefined, 'fish is required to check native completion; install it');
  assert.equal(available.status, 0, available.stderr);
  const script = (await invoke(['completion', 'fish'])).stdout;
  const syntax = spawnSync('fish', ['--no-config', '--no-execute', '-c', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  for (const { line, expected, excluded } of [
    { line: `${commandName} --json --profile auth api-keys `, expected: ['list', 'create'], excluded: ['login', 'logout'] },
    { line: `${commandName} --json -h --profile auth api-keys `, expected: ['list', 'create'], excluded: ['login'] },
    { line: `${commandName} --json --profile api-keys completion `, expected: ['bash', 'zsh', 'fish'], excluded: ['create'] },
    { line: `${commandName} completion --json --profile auth bash `, expected: [], excluded: ['bash', 'zsh', 'fish'] },
    { line: `${commandName} auth login --method `, expected: ['browser', 'token'], excluded: ['GET', 'POST'] },
    { line: `${commandName} api-keys -`, expected: ['-h', '--help'], excluded: [] },
  ]) {
    const result = spawnSync('fish', ['--no-config', '-c', `${script}\ncomplete -C '${line}'\n`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const candidates = result.stdout.trim().split('\n').map((candidate) => candidate.split('\t')[0]);
    for (const word of expected) assert.ok(candidates.includes(word), `${line}: ${result.stdout}`);
    for (const word of excluded) assert.ok(!candidates.includes(word), `${line}: ${result.stdout}`);
  }
  const parsed = await invoke(['--json', '--profile', 'auth', 'api-keys']);
  assert.equal(parsed.code, 0);
  assert.equal(JSON.parse(parsed.stdout).command, 'api-keys');
});

test('native zsh completion logic preserves optional JSON flag ordering and schema enums', async () => {
  // Required, never skipped: Upstream CI installs zsh.
  const available = spawnSync('zsh', ['--version'], { encoding: 'utf8' });
  assert.equal(available.error, undefined, 'zsh is required to check native completion; install it');
  assert.equal(available.status, 0, available.stderr);
  const script = (await invoke(['completion', 'zsh'])).stdout;
  const syntax = spawnSync('zsh', ['-f', '-n'], { encoding: 'utf8', input: script });
  assert.equal(syntax.status, 0, syntax.stderr);
  for (const { words, expected, excluded } of [
    { words: ['--json', '--profile', 'auth', 'api-keys'], expected: ['list', 'create'], excluded: ['login', 'logout'] },
    { words: ['--json', '-h', '--profile', 'auth', 'api-keys'], expected: ['list', 'create'], excluded: ['login'] },
    { words: ['--json', '--profile', 'api-keys', 'completion'], expected: ['bash', 'zsh', 'fish'], excluded: ['create'] },
    { words: ['completion', '--json', '--profile', 'auth', 'bash'], expected: [], excluded: ['bash', 'zsh', 'fish'] },
    { words: ['auth', 'login', '--method'], expected: ['browser', 'token'], excluded: ['GET', 'POST'] },
  ]) {
    // Adapt only zsh's completion-host builtins; execute the generated function
    // itself in native zsh without loading user configuration or compinit caches.
    const result = spawnSync('zsh', ['-f'], { encoding: 'utf8', input:
      `compdef() { :; }\ncompadd() { shift; printf '%s\\n' "$@"; }\n${script}\nwords=(${commandName} ${words.join(' ')} ''); CURRENT=${words.length + 2}; _tokedex_complete\n`,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const candidates = result.stdout.trim().split('\n');
    for (const word of expected) assert.ok(candidates.includes(word), result.stdout);
    for (const word of excluded) assert.ok(!candidates.includes(word), result.stdout);
  }
});
