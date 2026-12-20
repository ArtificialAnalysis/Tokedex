import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { onTestFinished, test, vi } from 'vitest';
import { checkedEntry } from './gateway-run.js';
import { cliVersion } from './command-name.js';
import { lockNodeStore } from './node-backup.js';
import { newerNodeRelease, nodeUpgrade } from './node-upgrade.js';

const channel = 'tokedex.node-upgrade.v1';
const zero = { added: 0, changed: 0, removed: 0, conflicts: 0 };
const unchanged = { outcome: 'unchanged', changes: false, impact: zero };
const adopts = { outcome: 'adopts', changes: true, reviewDigest: 'a'.repeat(64), impact: { ...zero, added: 1 } };

function store() {
  const home = mkdtempSync(join(tmpdir(), 'node-upgrade-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const source = join(home, '.tokedex');
  mkdirSync(join(source, 'events'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'events/manifest.json'), '{"owner":null}', { mode: 0o600 });
  const cache = join(home, '.tokedex-runtime');
  mkdirSync(cache, { mode: 0o700 });
  mkdirSync(join(source, 'nested'), { recursive: true, mode: 0o700 });
  for (const name of ['config.json', 'nested/events.sqlite', 'nested/events.sqlite-wal', 'nested/events.sqlite-shm']) {
    writeFileSync(join(source, name), name, { mode: 0o600 });
  }
  return { home, source, cache };
}

test('backup includes the private stopped store and sidecars, and refuses links without publishing partial data', async () => {
  const { home, source, cache } = store();
  const guard = await lockNodeStore(home);
  onTestFinished(guard.release);
  const { backup: copy } = guard.snapshot();
  assert.deepEqual(readdirSync(copy).sort(), ['config.json', 'events', 'nested']);
  assert.equal(statSync(copy).mode & 0o777, 0o700);
  for (const name of ['config.json', 'nested/events.sqlite', 'nested/events.sqlite-wal', 'nested/events.sqlite-shm']) {
    assert.equal(readFileSync(join(copy, name), 'utf8'), name);
    assert.equal(statSync(join(copy, name)).mode & 0o777, 0o600);
  }
  const unsafe = join(source, 'nested', 'unsafe');
  for (const link of [symlinkSync, linkSync]) {
    link(join(source, 'config.json'), unsafe);
    assert.throws(() => guard.snapshot());
    assert.equal(readdirSync(cache).length, 1);
    rmSync(unsafe);
  }
});

test('backup excludes other writers, checks every file through handoff and restores the committed SQLite data', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { home, source } = store();
  const path = join(source, 'access.sqlite');
  const db = new DatabaseSync(path);
  onTestFinished(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample (n INTEGER); INSERT INTO sample VALUES (7); BEGIN IMMEDIATE');
  await assert.rejects(lockNodeStore(home));
  db.exec('ROLLBACK');
  const guard = await lockNodeStore(home);
  onTestFinished(guard.release);
  await assert.rejects(lockNodeStore(home));
  assert.throws(() => db.exec('INSERT INTO sample VALUES (8)'), /locked/u);
  for (const name of ['config.json.lock', 'master-key.lock', 'state-keys.lock']) {
    assert.throws(() => writeFileSync(join(source, name), '', { flag: 'wx' }), /EEXIST/u);
  }
  const { backup, verify } = guard.snapshot();
  verify();
  writeFileSync(join(source, 'config.json'), 'changed after copy');
  assert.throws(verify, /Storage changed/u);
  guard.release();
  db.exec('INSERT INTO sample VALUES (8)');
  const restored = new DatabaseSync(join(backup, 'access.sqlite'));
  try {
    assert.equal(restored.prepare('SELECT sum(n) AS n FROM sample').get()?.['n'], 7);
  } finally { restored.close(); }
});

test('a live journal, unsafe SQLite sidecar or replaced lock prevents the switch', async () => {
  const { home, source } = store();
  const manifest = join(source, 'events/manifest.json');
  writeFileSync(manifest, '{"owner":{"ownerId":"another writer"}}');
  await assert.rejects(lockNodeStore(home));
  writeFileSync(manifest, '{"owner":null}');
  const sidecar = join(source, 'access.sqlite-wal');
  symlinkSync(join(source, 'config.json'), sidecar);
  await assert.rejects(lockNodeStore(home));
  rmSync(sidecar);
  const guard = await lockNodeStore(home);
  const lock = join(source, 'config.json.lock');
  rmSync(lock);
  writeFileSync(lock, 'someone else');
  assert.throws(() => guard.snapshot());
  assert.throws(guard.release);
  assert.equal(readFileSync(lock, 'utf8'), 'someone else');
});

test('npm latest must be an exact stable version and cannot downgrade', () => {
  for (const value of ['1.0.0', '2.0.0-beta.1', '3.0.0\n', '03.0.0', '3.0.0 --flag', '../3.0.0', '9007199254740992.0.0', ['3.0.0']]) {
    assert.throws(() => newerNodeRelease(value, '2.0.0'));
  }
  assert.equal(newerNodeRelease('2.0.0', '2.0.0'), undefined);
  assert.equal(newerNodeRelease('2.10.0', '2.9.0'), '2.10.0');
});

// A real, isolated Node IPC peer relays the test's requests over stdin and
// replies over stdout. Only the synthetic npm and catalogue executable run.
function fixture() {
  const { home, cache } = store();
  const env = { HOME: home, PATH: home };
  const entry = join(home, 'check.cjs');
  const registry = join(home, 'registry');
  const setCheck = (check: unknown, status = 0) => writeFileSync(join(home, 'result'), JSON.stringify({ check, status }));
  setCheck(unchanged);
  writeFileSync(join(home, 'npm'), `#!${process.execPath}
    const fs = require('node:fs');
    if (!fs.existsSync('package.json') || process.argv[process.argv.indexOf('--prefix') + 1] !== process.cwd()) process.exit(1);
    const args = process.argv.slice(2);
    if (!args.includes('--ignore-scripts') || !args.includes('--registry=https://registry.npmjs.org/') ||
        !args.includes('--cache=' + process.cwd() + '/.npm') ||
        !args.includes('--userconfig=' + process.cwd() + '/user.npmrc') ||
        !args.includes('--globalconfig=' + process.cwd() + '/global.npmrc')) process.exit(1);
    if (args[0] === 'view') {
      fs.writeFileSync(process.env.HOME + '/registry', JSON.stringify(args));
      console.log('"2.0.0"');
    } else {
      if (args[0] !== 'install' || args.at(-1) !== '@tokedex/gateway@2.0.0') process.exit(1);
      process.umask(0o077);
      const root = 'node_modules/@tokedex/gateway';
      fs.mkdirSync(root + '/dist/assets', {recursive: true});
      fs.writeFileSync(root + '/package.json', JSON.stringify({name: '@tokedex/gateway', version: '2.0.0', bin: {'tokedex-gateway': './dist/cli.js'}}));
      fs.writeFileSync(root + '/dist/release.json', '{"version":"2.0.0"}');
      fs.writeFileSync(root + '/dist/assets/manifest.json', '["index.html"]');
      fs.writeFileSync(root + '/dist/assets/index.html', 'dashboard');
      fs.copyFileSync(process.env.HOME + '/check.cjs', root + '/dist/cli.js');
      fs.chmodSync(root + '/dist/cli.js', 0o700);
      fs.mkdirSync('node_modules/external');
      fs.writeFileSync('node_modules/external/index.js', 'module.exports = 1');
      fs.mkdirSync('node_modules/.bin');
      const link = fs.existsSync(process.env.HOME + '/escape') ? process.env.HOME + '/check.cjs' : '../@tokedex/gateway/dist/cli.js';
      fs.symlinkSync(link, 'node_modules/.bin/tokedex-gateway');
      fs.appendFileSync(process.env.HOME + '/installed', process.cwd() + '\\n');
    }
  `, { mode: 0o700 });
  writeFileSync(entry, `
    if (process.argv.slice(2).join(' ') !== 'catalogue check --json') process.exit(1);
    require('node:fs').writeFileSync('compared', '');
    const { check, status } = JSON.parse(require('node:fs').readFileSync('result'));
    console.log(JSON.stringify({ schemaVersion: 'tokedex-gateway.admin.v1', command: 'catalogue check', data: { check } }));
    process.exitCode = status;
  `);
  const peer = join(home, 'peer.cjs');
  writeFileSync(peer, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      if (line === 'shutdown') process.exit(76);
      process.send(JSON.parse(line));
    });
    process.on('message', reply => console.log(JSON.stringify(reply)));
  `);
  const child = spawn(process.execPath, [peer], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  const { stdin, stdout, stderr } = child;
  assert.ok(stdin && stdout && stderr, 'test peer requires three pipes');
  const replies = createInterface({ input: stdout })[Symbol.asyncIterator]();
  let diagnostic = '';
  stderr.on('data', (part) => { diagnostic += String(part); });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
  });
  const log: string[] = [];
  const installs = () => readFileSync(join(home, 'installed'), 'utf8').trim().split('\n');
  const candidate = () => installs().at(-1)!;
  const launcher = nodeUpgrade({ version: '1.0.0', previous: undefined, env, checkedEntry, log: (line) => log.push(line) });
  launcher.attach(child);
  let sequence = 0;
  const send = async (action: string, ticket?: string) => {
    const id = String(++sequence);
    stdin.write(JSON.stringify({ channel, action, id, ticket }) + '\n');
    const line = await replies.next();
    assert.ok(!line.done, diagnostic || 'Synthetic gateway disconnected');
    const message = JSON.parse(line.value);
    assert.equal(message.id, id);
    assert.equal(message.channel, channel);
    return message.data as { state: string; ticket?: string; version?: string; counts?: unknown };
  };
  return { launcher, child, send, setCheck, registry, cache, log, home, candidate, installs };
}

test('handshake is offline and an accepted clean exit switches only once to the reviewed cached release', async () => {
  const { launcher, child, send, registry, cache, installs, log, candidate } = fixture();
  assert.equal((await send('check')).state, 'stale');
  assert.equal((await send('connect')).version, '1.0.0');
  assert.equal(existsSync(registry), false);
  const checked = await send('check');
  assert.deepEqual(checked.counts, zero);
  assert.ok(checked.ticket);
  const args = JSON.parse(readFileSync(registry, 'utf8')) as string[];
  assert.deepEqual(args.slice(0, 3), ['view', '@tokedex/cli@latest', 'version']);
  assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
  assert.ok(args.some((arg) => arg.startsWith('--userconfig=' + cache)));
  assert.ok(args.some((arg) => arg.startsWith('--globalconfig=' + cache)));
  assert.equal((await send('upgrade', checked.ticket)).state, 'accepted');
  assert.equal((await send('upgrade', checked.ticket)).state, 'stale');
  const exited = once(child, 'exit');
  assert.ok(child.stdin);
  child.stdin.end('shutdown\n');
  const [code] = await exited;
  assert.equal(code, 76);
  const active = await launcher.afterExit(code);
  assert.equal(active?.target, '2.0.0');
  assert.equal(active?.entry(), join(candidate(), 'node_modules/@tokedex/gateway/dist/cli.js'));
  active?.dispose();
  assert.equal(await launcher.afterExit(76), undefined);
  assert.equal(installs().length, 1);
  assert.ok(!log.join('').includes(cache));
  assert.match(log.join(''), /npx @tokedex\/cli@2\.0\.0 gateway run/u);
  assert.equal(readdirSync(cache).length, 1);
});

test('uncertain checks, missing counts, conflicts and review requirements never grant restart', async () => {
  const { launcher, send, setCheck, cache } = fixture();
  await send('connect');
  for (const check of [{ ...unchanged, impact: null }, { ...unchanged, changes: true }, { ...adopts, reviewDigest: null },
    { ...adopts, impact: { ...zero, conflicts: 1 } }, { ...adopts, impact: { ...zero, added: -1 } }]) {
    setCheck(check);
    const result = await send('check');
    assert.equal(result.state, 'blocked');
    assert.equal(result.ticket, undefined);
  }
  setCheck({ outcome: 'needs-approval', impact: zero }, 10);
  assert.equal((await send('check')).state, 'review');
  assert.equal(await launcher.afterExit(76), undefined);
  assert.deepEqual(readdirSync(cache), []);
});

test('expiration, changed review and changed executable invalidate the proposal before shutdown', async () => {
  const { send, setCheck, candidate } = fixture();
  await send('connect');
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const first = await send('check');
  vi.setSystemTime(Date.now() + 600_000);
  assert.equal((await send('upgrade', first.ticket)).state, 'stale');
  const second = await send('check');
  setCheck(adopts);
  assert.equal((await send('upgrade', second.ticket)).state, 'stale');
  const third = await send('check');
  writeFileSync(join(candidate(), 'node_modules/@tokedex/gateway/dist/cli.js'), 'throw new Error()');
  assert.equal((await send('upgrade', third.ticket)).state, 'stale');
});

for (const reason of ['signal', 'crash', 'changed review']) {
  test(`an accepted upgrade cannot switch after ${reason}`, async () => {
    const { send, launcher, setCheck, cache } = fixture();
    await send('connect');
    setCheck(adopts);
    const { ticket } = await send('check');
    assert.ok(ticket);
    assert.equal((await send('upgrade', ticket)).state, 'accepted');
    if (reason === 'signal') launcher.cancel();
    if (reason === 'changed review') setCheck({ ...adopts, reviewDigest: 'b'.repeat(64) });
    assert.equal(await launcher.afterExit(reason === 'crash' ? 1 : 76), undefined);
    assert.deepEqual(readdirSync(cache), []);
  });
}

test('explicit cached CLI startup stays offline and forwards a real termination signal once', async () => {
  const { home, cache } = store();
  const root = join(cache, cliVersion, 'node_modules/@tokedex/gateway');
  const assets = join(root, 'dist/assets');
  mkdirSync(assets, { recursive: true, mode: 0o700 });
  const write = (path: string, text: string) => writeFileSync(join(root, path), text, { mode: 0o600 });
  write('package.json', JSON.stringify({ name: '@tokedex/gateway', version: cliVersion, bin: { 'tokedex-gateway': './dist/cli.js' } }));
  write('dist/release.json', JSON.stringify({ version: cliVersion }));
  write('dist/assets/manifest.json', '["index.html"]');
  write('dist/assets/index.html', 'local');
  write('dist/cli.js', `
    if (process.argv[2] !== '--local' || process.env.TOKEDEX_UPDATE_CHECK !== 'off') process.exit(1);
    process.on('SIGTERM', () => {
      require('node:fs').appendFileSync('signals', 'term');
      process.exit(0);
    });
    process.once('message', ({data}) => {
      if (data.version !== ${JSON.stringify(cliVersion)}) process.exit(1);
      console.log('connected');
    });
    process.send({channel: 'tokedex.node-upgrade.v1', id: 'startup', action: 'connect'});
    setInterval(() => {}, 60_000);
  `);
  const bin = fileURLToPath(new URL('./bin.ts', import.meta.url));
  const wrapper = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), bin, 'gateway', 'run'], {
    cwd: home, env: { HOME: home, PATH: home }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  onTestFinished(() => { if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill(); });
  const exit = once(wrapper, 'exit');
  let diagnostic = '';
  wrapper.stderr.on('data', (part) => { diagnostic += String(part); });
  const ready = await createInterface({ input: wrapper.stdout })[Symbol.asyncIterator]().next();
  assert.equal(ready.value, 'connected', diagnostic);
  wrapper.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null], diagnostic);
  assert.equal(readFileSync(join(home, 'signals'), 'utf8'), 'term');
  assert.deepEqual(readdirSync(cache), [cliVersion]);
  assert.equal(existsSync(join(home, '.npm')), false);
});

test('managed review ignores an ordinary same-version cache and discards superseded installs', async () => {
  const { home, cache, send, candidate, installs } = fixture();
  const ordinary = join(cache, '2.0.0');
  await send('connect');
  const first = await send('check');
  assert.ok(first.ticket);
  const old = candidate();
  cpSync(old, ordinary, { recursive: true, verbatimSymlinks: true });
  chmodSync(ordinary, 0o700);
  for (const name of readdirSync(ordinary, { recursive: true, encoding: 'utf8' })) {
    const path = join(ordinary, name);
    if (statSync(path).isDirectory()) chmodSync(path, 0o700);
  }
  const poison = "require('node:fs').writeFileSync('ordinary-ran', '')";
  const entry = checkedEntry(ordinary, '2.0.0');
  writeFileSync(entry, poison);
  const second = await send('check');
  assert.ok(second.ticket);
  assert.notEqual(candidate(), old);
  assert.equal(installs().length, 2);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(join(home, 'ordinary-ran')), false);
  assert.equal(readFileSync(entry, 'utf8'), poison);
  assert.equal((await send('upgrade', first.ticket)).state, 'stale');
  assert.equal(existsSync(candidate()), false);
});

for (const path of ['@tokedex/gateway/dist/assets/index.html', 'external/index.js', '@tokedex/gateway/dist/release.json', '.bin/tokedex-gateway']) {
  test(`a changed ${path} invalidates the staged gateway even with the original entry point`, async () => {
    const { home, send, candidate } = fixture();
    await send('connect');
    const { ticket } = await send('check');
    assert.ok(ticket);
    const file = join(candidate(), 'node_modules', path);
    if (path.startsWith('.bin')) {
      rmSync(file);
      symlinkSync(join(home, 'check.cjs'), file);
    } else writeFileSync(file, path.endsWith('.json') ? '{"version":"2.0.0","extra":true}' : 'modified');
    assert.equal((await send('upgrade', ticket)).state, 'stale');
    assert.equal(existsSync(candidate()), false);
  });
}

test('a dependency changed after the final comparison cannot run at restart', async () => {
  const { launcher, send, candidate } = fixture();
  await send('connect');
  const { ticket } = await send('check');
  assert.equal((await send('upgrade', ticket)).state, 'accepted');
  const active = await launcher.afterExit(76);
  assert.ok(active);
  writeFileSync(join(candidate(), 'node_modules/external/index.js'), 'modified');
  assert.throws(() => active.entry());
  active.dispose();
  assert.equal(existsSync(candidate()), false);
});

test('a changed backup prevents the reviewed executable from starting', async () => {
  const { launcher, send, cache } = fixture();
  await send('connect');
  const { ticket } = await send('check');
  assert.equal((await send('upgrade', ticket)).state, 'accepted');
  const active = await launcher.afterExit(76);
  assert.ok(active);
  onTestFinished(() => active.dispose());
  const backup = readdirSync(cache).find((name) => name.startsWith('backup-'));
  assert.ok(backup);
  writeFileSync(join(cache, backup, 'store/config.json'), 'damaged backup');
  assert.throws(() => active.entry());
});

test('a write to the source store after backup stops the switch before spawn', async () => {
  const { launcher, send, home } = fixture();
  await send('connect');
  const { ticket } = await send('check');
  assert.equal((await send('upgrade', ticket)).state, 'accepted');
  const active = await launcher.afterExit(76);
  assert.ok(active);
  writeFileSync(join(home, '.tokedex/config.json'), 'late write');
  assert.throws(() => active.entry(), /Storage changed/u);
  active.dispose();
  assert.equal(existsSync(join(home, '.tokedex/config.json.lock')), false);
});

test('a bin link outside the fresh install blocks even the first comparison', async () => {
  const { home, send, cache } = fixture();
  writeFileSync(join(home, 'escape'), '');
  await send('connect');
  assert.equal((await send('check')).state, 'failed');
  assert.equal(existsSync(join(home, 'compared')), false);
  assert.deepEqual(readdirSync(cache), []);
});
