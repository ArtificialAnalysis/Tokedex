import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { onTestFinished, test } from 'vitest';
import { formatGatewayHelp } from '../cli-help.js';
import type { AdminResult } from './operations.js';
import { runAdministration, type AdminIo } from './run.js';

const DATABASELESS_LAUNCH = { KUBERNETES_SERVICE_HOST: '127.0.0.1' };
const address = { clientDialect: 'synthetic-dialect', address: 'synthetic/address' };
const argsForAddress = ['--client-dialect', address.clientDialect, '--address', address.address];
const group = { id: 'synthetic-group', enabled: false, listed: true };
const strategy = { id: 'synthetic-strategy' };
const cases = [
  { command: 'catalogue acknowledge', flags: ['--acknowledge', 'synthetic-report'], data: { outcome: { reports: [{ id: 'synthetic-report', acknowledgedAt: '2001-01-01' }] } },
    title: 'Catalogue report acknowledged', sample: 'synthetic-report', check: 'catalogue status' },
  { command: 'keys list', data: { bindings: [{ name: 'SYNTHETIC_PROVIDER' }] }, title: 'Provider credential bindings', sample: 'SYNTHETIC_PROVIDER' },
  { command: 'keys set', flags: ['--name', 'SYNTHETIC_PROVIDER', '--value-stdin'], data: { binding: { name: 'SYNTHETIC_PROVIDER', set: true } },
    title: 'Provider credential saved', sample: 'SYNTHETIC_PROVIDER', check: 'keys list' },
  { command: 'admin capabilities', data: { capabilities: { addresses: true, modelGroups: true, customModels: false, clientDialects: ['synthetic-dialect'] } },
    title: 'Local administration capabilities', sample: 'synthetic-dialect' },
  { command: 'addresses list', data: { addresses: [{ ...address, modelGroup: 'synthetic-group', group: null, origin: 'reviewed' }] },
    title: 'Address bindings', sample: 'synthetic-group' },
  { command: 'addresses set', flags: [...argsForAddress, '--model-group', group.id], data: { address: { ...address, outcome: 'set' } },
    title: 'Address binding saved', sample: address.address, check: 'addresses list' },
  { command: 'addresses remove', flags: argsForAddress, data: { address: { ...address, outcome: 'removed' } },
    title: 'Address edit removed', sample: address.address, check: 'addresses list' },
  { command: 'model-groups list', data: { modelGroups: [{ ...group, origin: 'operator', addresses: [address] }] },
    title: 'Model groups', sample: 'operator, disabled, listed' },
  { command: 'model-groups put', flags: ['--id', group.id], body: true, data: { modelGroup: { id: group.id, outcome: 'created' } },
    title: 'Operator model group saved', sample: 'created', check: 'model-groups list' },
  { command: 'model-groups edit', flags: ['--id', group.id, '--enabled', 'false'], data: { modelGroup: group },
    title: 'Reviewed model group edited', sample: 'Enabled', check: 'model-groups list' },
  { command: 'model-groups remove', flags: ['--id', group.id], data: { removed: group.id },
    title: 'Operator model group removed', sample: group.id, check: 'model-groups list' },
  { command: 'model-group-strategies list', data: { strategies: { definitions: [{ ...strategy, modelGroups: [{ id: group.id }] }] } },
    title: 'Operator model group strategies', sample: 'groups: synthetic-group' },
  { command: 'model-group-strategies explain', flags: ['--id', strategy.id], data: { explanations: [{ id: group.id, available: true,
    explanation: { members: [{ outcome: 'ranked', position: 1, model: 'synthetic-model' }] } }] },
    title: 'Model group strategy explanation', sample: 'first: synthetic-model' },
  { command: 'model-group-strategies put', flags: ['--id', strategy.id], body: true, data: { strategy: { ...strategy, outcome: 'replaced' } },
    title: 'Operator strategy saved', sample: 'replaced', check: 'model-group-strategies list' },
  { command: 'model-group-strategies remove', flags: ['--id', strategy.id], data: { removed: strategy.id },
    title: 'Operator strategy removed', sample: strategy.id, check: 'model-group-strategies list' },
  { command: 'source-edits order', flags: ['--id', group.id, '--default-order'], data: { sourceEdit: { id: group.id, providerOrder: null, order: ['synthetic-provider'] } },
    title: 'Routing Group provider order saved', sample: 'synthetic-provider', check: 'addresses list' },
  { command: 'source-edits remove', flags: ['--id', group.id], data: { removed: group.id },
    title: 'Stale routing Group edit removed', sample: group.id, check: 'catalogue status' },
  { command: 'model-group-edits remove', flags: ['--id', group.id], data: { removed: group.id },
    title: 'Stale reviewed model group edit removed', sample: group.id, check: 'catalogue status' },
] satisfies ReadonlyArray<{
  command: string; flags?: readonly string[]; body?: boolean; data: Record<string, unknown>; title: string; sample: string; check?: string;
}>;

async function run(args: readonly string[], tty: boolean, result?: AdminResult, env: Record<string, string> = DATABASELESS_LAUNCH) {
  let stdout = '';
  let stderr = '';
  const io = {
    env, stdin: Object.assign(Readable.from(['synthetic-test-value\n']), { isTTY: false }),
    stdout: { isTTY: tty, columns: 100, write: (text: string) => { stdout += text; return true; } },
    stderr: { isTTY: tty, write: (text: string) => { stderr += text; return true; } },
  } as unknown as AdminIo;
  const id = args.slice(0, 2).join('.');
  const code = await runAdministration(args, io, async () => {
    assert.ok(result, 'help must return before opening operations');
    return { adminOperations: { [id]: async () => result } };
  });
  return { code, stdout, stderr };
}

test.each(cases)('$command preserves JSON and renders its safe fields on a terminal', async (entry) => {
  const args = [...entry.command.split(' '), ...entry.flags ?? []];
  if (entry.body) {
    const root = mkdtempSync(join(tmpdir(), 'terminal-body-'));
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
    const file = join(root, 'body.json');
    writeFileSync(file, '{}');
    args.push('--body-file', file);
  }
  if (entry.check !== undefined) args.push('--store', '/synthetic/state with space/config.json');
  const result: AdminResult = { ok: true, data: entry.data };
  const human = await run(args, true, result);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.includes(entry.title));
  assert.ok(human.stdout.includes(entry.sample));
  assert.ok(human.stdout.includes('\x1b['));
  assert.ok(!human.stdout.includes('synthetic-test-value'));
  if (entry.check !== undefined) {
    assert.match(human.stdout, /Write command completed\. Gateway serving state unknown\./u);
    const command = `    node /app/dist/cli.js ${entry.check} --json --store '/synthetic/state with space/config.json'\n`;
    assert.ok(human.stdout.includes(command), human.stdout);
    assert.ok(human.stdout.indexOf(command) < human.stdout.indexOf('Details'));
  } else assert.doesNotMatch(human.stdout, /Read-only|Gateway serving state unknown/u);
  const plain = await run(args, false, result);
  const expected = entry.check === undefined ? entry.data : { ...entry.data, preview: null };
  assert.deepEqual(JSON.parse(plain.stdout).data, expected);
  assert.deepEqual(await run([...args, '--json'], true, result), plain);
  const field = Object.keys(entry.data)[0]!;
  const selection = await run([...args, `--json=${field}`], true, result);
  assert.deepEqual(Object.keys(JSON.parse(selection.stdout).data), [field]);
});

test('a conflict points to the selected store read before its masked details', async () => {
  const args = ['model-groups', 'remove', '--id', 'synthetic-group', '--store', '/synthetic/store.json'];
  const result = { ok: false, error: { kind: 'Conflict', message: 'Group remains in use. Bearer synthetic-sensitive-fixture' } } as const;
  const styled = await run(args, true, result);
  assert.equal(styled.code, 6);
  assert.ok(styled.stderr.includes('The command conflicts with current state'));
  assert.match(styled.stderr, /Gateway serving state unknown/u);
  assert.ok(styled.stderr.indexOf('model-groups list --json --store /synthetic/store.json') < styled.stderr.indexOf('Details'));
  assert.ok(!styled.stderr.includes('synthetic-sensitive-fixture'));
  const plain = await run([...args, '--json'], true, result);
  assert.equal(JSON.parse(plain.stderr).error.code, 'LOCAL_CONFLICT');
  assert.deepEqual(plain, await run(args, false, result));
  const dryRun = await run([...args, '--dry-run'], true);
  assert.equal(JSON.parse(dryRun.stdout).data.preview.applied, false);
});

test('usage errors point to command help before the masked details', async () => {
  const args = ['model-groups', 'remove'];
  const styled = await run(args, true);
  assert.equal(styled.code, 2);
  assert.match(styled.stderr, /1\. Check usage/u);
  assert.match(styled.stderr, /node \/app\/dist\/cli\.js model-groups remove --help/u);
  assert.doesNotMatch(styled.stderr, /Check state/u);
  const plain = await run([...args, '--json'], false);
  assert.equal(JSON.parse(plain.stderr).error.fix, 'Run node /app/dist/cli.js model-groups remove --help for accepted input.');
});

test('namespace help suggests its own list and preserves machine help', async () => {
  for (const namespace of ['keys', 'addresses', 'model-groups', 'model-group-strategies']) {
    const args = [namespace, '--help'];
    const styled = await run(args, true);
    assert.equal(styled.code, 0, styled.stderr);
    assert.ok(styled.stdout.includes('\x1b['));
    const command = `node /app/dist/cli.js ${namespace} list --json`;
    assert.ok(styled.stdout.includes(command));
    assert.match(styled.stdout, /[Ww]rites (?:gateway )?state/u);
    const json = await run([...args, '--json'], true);
    assert.equal(JSON.parse(json.stdout).schemaVersion, 'tokedex-gateway.admin-help.v1');
    assert.deepEqual(json, await run([...args, '--json'], false));
    const noColor = await run(args, true, undefined, { ...DATABASELESS_LAUNCH, NO_COLOR: '1' });
    assert.ok(!noColor.stdout.includes('\x1b'));
    assert.ok(noColor.stdout.includes(command));
  }
});

test('leaf help keeps its launcher diagnostic and write notice', async () => {
  const result = await run(['keys', 'set', '--help'], true);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /node \/app\/dist\/cli\.js catalogue status --json/u);
  assert.match(result.stdout, /Writes gateway state/u);
});

test('root help uses the launcher in its terminal diagnostic and keeps the ordinary text for a pipe', () => {
  const human = formatGatewayHelp(DATABASELESS_LAUNCH, { color: true, width: 80 });
  assert.ok(human.includes('\x1b['));
  assert.ok(human.includes('node /app/dist/cli.js catalogue status --json'));
  assert.match(human, /\x1b\[1mAdministration of this machine's state\x1b\[0m/u);
  assert.match(human, /node \/app\/dist\/cli\.js keys set .*\(writes state\)/u);
  const plain = formatGatewayHelp(DATABASELESS_LAUNCH);
  assert.match(plain, /^tokedex-gateway —/u);
  assert.match(plain, /one in the gateway state directory/u);
  assert.ok(!plain.includes('\x1b'));
});
