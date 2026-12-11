import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { MASTER_KEY_FILE, persistGatewayMasterKey, pinKeylessVerifierRoot, prepareGatewayMasterKey, prepareGatewayStateKeys, readGatewayStateKeys, reportUnsavedMasterKeyFile, updateSavedGatewayMasterKey, type StateDirectoryAccess } from './master-key-initialization.js';
import { isReadOnlyAdminCommand } from '../admin-cli/commands.js';
import { masterKeySaveEnabled } from './master-key-provisioning.js';

const SAVED_KEY = 'saved-test-master-key-with-enough-characters';
const SUPPLIED_KEY = 'supplied-test-master-key-with-enough-characters';

describe('gateway master-key initialization', () => {
  let directory: string;
  const keyPath = () => join(directory, MASTER_KEY_FILE);
  const settings = () => ({ env: testEnv(), stateDirectory: directory });
  const existingStore = (masterKey = SAVED_KEY) => ({
    location: join(directory, 'config.json'),
    masterKeyVerifier: computeMasterKeyVerifier(masterKey, testEnv()),
  });

  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'tokedex-master-key-')); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });


  it('generates and saves one private raw UTF-8 key for a fresh installation', () => {
    chmodSync(directory, 0o755);
    const initialized = prepareGatewayMasterKey(settings());
    assert.equal(initialized.source, 'generated');
    assert.equal(initialized.supplied, false);
    assert.equal(initialized.location, keyPath());
    assert.match(initialized.masterKey, /^[a-f0-9]{64}$/u);
    assert.equal(readFileSync(keyPath(), 'utf8'), initialized.masterKey);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(keyPath()).mode & 0o777, 0o600);
    assert.equal(existsSync(`${keyPath()}.lock`), false);
  });

  // A volume root that root owns: only its owner may change its mode, so the
  // chmod is refused, as it is for the gateway's user on a Kubernetes claim.
  const ownedBy = (owner: number, warnings: string[] = []): StateDirectoryAccess => ({
    restrict: (path) => { throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${path}'`), { code: 'EPERM' }); },
    owner: () => owner,
    effectiveUser: () => 1000,
    warn: (message) => { warnings.push(message); },
  });

  it('starts in a state directory another user owns, keeps its secrets private and says so once', () => {
    chmodSync(directory, 0o777);
    const warnings: string[] = [];
    const stateDirectoryAccess = ownedBy(0, warnings);
    const stateKeys: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' };
    prepareGatewayStateKeys(stateKeys, directory, stateDirectoryAccess);
    const initialized = prepareGatewayMasterKey({ ...settings(), stateDirectoryAccess });
    assert.equal(initialized.source, 'generated');
    assert.equal(statSync(directory).mode & 0o777, 0o777);
    assert.equal(statSync(keyPath()).mode & 0o777, 0o600);
    for (const secret of ['auth/verifier-root.key', 'events/fingerprint.key']) {
      assert.equal(statSync(join(directory, secret)).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(join(directory, secret))).mode & 0o777, 0o700);
    }
    assert.equal(prepareGatewayMasterKey({ ...settings(), stateDirectoryAccess }).masterKey, initialized.masterKey);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /belongs to user 0, so the gateway \(user 1000\) cannot make it owner-only/u);
    assert.ok(warnings[0]!.includes(directory));
  });

  it('refuses a state directory it owns but cannot tighten', () => {
    chmodSync(directory, 0o777);
    const warnings: string[] = [];
    const env: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' };
    assert.throws(() => prepareGatewayStateKeys(env, directory, ownedBy(1000, warnings)), { code: 'EPERM' });
    assert.throws(() => prepareGatewayMasterKey({ ...settings(), stateDirectoryAccess: ownedBy(1000, warnings) }), { code: 'EPERM' });
    const stillOpen: StateDirectoryAccess = { ...ownedBy(0, warnings), restrict: () => { throw new Error('still permits 0077'); } };
    assert.throws(() => prepareGatewayMasterKey({ ...settings(), stateDirectoryAccess: stillOpen }), /still permits 0077/u);
    assert.equal(existsSync(keyPath()), false);
    assert.deepEqual(warnings, []);
  });

  it('loads persistent state keys before opening shared backends', () => {
    const first: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' };
    prepareGatewayStateKeys(first, directory);
    const second: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: first.TOKEDEX_DATABASE_URL };
    prepareGatewayStateKeys(second, directory);
    assert.match(first.TOKEDEX_FINGERPRINT_KEY!, /^[a-f0-9]{64}$/u);
    assert.match(first.TOKEDEX_VERIFIER_ROOT!, /^[a-f0-9]{64}$/u);
    assert.notEqual(first.TOKEDEX_FINGERPRINT_KEY, first.TOKEDEX_VERIFIER_ROOT);
    assert.equal(second.TOKEDEX_FINGERPRINT_KEY, first.TOKEDEX_FINGERPRINT_KEY);
    assert.equal(second.TOKEDEX_VERIFIER_ROOT, first.TOKEDEX_VERIFIER_ROOT);
    assert.equal(readFileSync(join(directory, 'events/fingerprint.key'), 'utf8'), first.TOKEDEX_FINGERPRINT_KEY);
    assert.equal(readFileSync(join(directory, 'auth/verifier-root.key'), 'utf8'), first.TOKEDEX_VERIFIER_ROOT);
  });

  it('retains explicit shared state keys and leaves embedded key provisioning to its backends', () => {
    const explicit = { TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test', TOKEDEX_FINGERPRINT_KEY: 'test-fingerprint', TOKEDEX_VERIFIER_ROOT: 'b'.repeat(64) };
    prepareGatewayStateKeys(explicit, directory);
    assert.equal(explicit.TOKEDEX_FINGERPRINT_KEY, 'test-fingerprint');
    assert.equal(explicit.TOKEDEX_VERIFIER_ROOT, 'b'.repeat(64));
    assert.equal(existsSync(join(directory, 'events/fingerprint.key')), false);
    assert.equal(existsSync(join(directory, 'auth/verifier-root.key')), false);
    const embedded: Record<string, string | undefined> = {};
    prepareGatewayStateKeys(embedded, directory);
    assert.deepEqual(embedded, {
      TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'events'),
      TOKEDEX_VERIFIER_ROOT_DIR: join(directory, 'auth'),
      TOKEDEX_KEK_DIR: join(directory, 'auth'),
    });
  });


  it('preserves explicit embedded state-key directories without creating files', () => {
    const env = { TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'journal'), TOKEDEX_VERIFIER_ROOT_DIR: join(directory, 'verifiers'), TOKEDEX_KEK_DIR: join(directory, 'custody') };
    const original = { ...env };
    prepareGatewayStateKeys(env, directory);
    assert.deepEqual(env, original);
    assert.equal(existsSync(env.TOKEDEX_CONTROL_JOURNAL_DIR), false);
    assert.equal(existsSync(env.TOKEDEX_VERIFIER_ROOT_DIR), false);
    assert.equal(existsSync(env.TOKEDEX_KEK_DIR), false);
  });

  it('reuses a saved key and tightens its permissions without rewriting it', () => {
    writeFileSync(keyPath(), `${SAVED_KEY}\n`, { mode: 0o644 });
    const before = statSync(keyPath()).mtimeMs;
    const initialized = prepareGatewayMasterKey({ ...settings(), existingStore: existingStore() });
    assert.equal(initialized.masterKey, SAVED_KEY);
    assert.equal(initialized.source, 'saved');
    assert.equal(initialized.supplied, false);
    assert.equal(readFileSync(keyPath(), 'utf8'), `${SAVED_KEY}\n`);
    assert.equal(statSync(keyPath()).mtimeMs, before);
    assert.equal(statSync(keyPath()).mode & 0o777, 0o600);
  });

  it('defers an explicitly supplied replacement until adoption succeeds', () => {
    writeFileSync(keyPath(), SAVED_KEY);
    const env = testEnv({ TOKEDEX_MASTER_KEY: `  ${SUPPLIED_KEY}\n` });
    const initialized = prepareGatewayMasterKey({ env, stateDirectory: directory, existingStore: existingStore() });
    assert.equal(initialized.masterKey, SUPPLIED_KEY);
    assert.equal(initialized.source, 'environment');
    assert.equal(initialized.supplied, true);
    assert.equal(readFileSync(keyPath(), 'utf8'), SAVED_KEY);
    assert.equal(env.TOKEDEX_MASTER_KEY, `  ${SUPPLIED_KEY}\n`);
    const beforeAdoption = prepareGatewayMasterKey({ ...settings(), existingStore: existingStore() });
    assert.equal(beforeAdoption.masterKey, SAVED_KEY);
    persistGatewayMasterKey(initialized);
    assert.equal(readFileSync(keyPath(), 'utf8'), SUPPLIED_KEY);
    const restarted = prepareGatewayMasterKey({ ...settings(), existingStore: existingStore(SUPPLIED_KEY) });
    assert.equal(restarted.masterKey, SUPPLIED_KEY);
    assert.equal(restarted.supplied, false);
  });

  it('saves an explicit key immediately for a fresh install and finalizes it without rewriting', () => {
    const initialized = prepareGatewayMasterKey({ env: testEnv({ TOKEDEX_MASTER_KEY: SUPPLIED_KEY }), stateDirectory: directory });
    assert.equal(readFileSync(keyPath(), 'utf8'), SUPPLIED_KEY);
    const before = statSync(keyPath()).mtimeMs;
    chmodSync(keyPath(), 0o644);
    persistGatewayMasterKey(initialized);
    assert.equal(statSync(keyPath()).mtimeMs, before);
    assert.equal(statSync(keyPath()).mode & 0o777, 0o600);
  });

  describe('with TOKEDEX_MASTER_KEY_SAVE=off', () => {
    const unsaved = (extra: Record<string, string> = {}) => testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off', ...extra });

    it('takes the supplied key from the environment and writes no file at first start or restart', () => {
      const env = unsaved({ TOKEDEX_MASTER_KEY: SUPPLIED_KEY });
      const warnings: string[] = [];
      reportUnsavedMasterKeyFile(env, directory, (message) => { warnings.push(message); });
      const initialized = prepareGatewayMasterKey({ env, stateDirectory: directory });
      assert.equal(initialized.masterKey, SUPPLIED_KEY);
      assert.equal(initialized.location, undefined);
      persistGatewayMasterKey(initialized);
      const restarted = prepareGatewayMasterKey({ env, stateDirectory: directory, existingStore: existingStore(SUPPLIED_KEY) });
      persistGatewayMasterKey(restarted);
      assert.equal(existsSync(keyPath()), false);
      assert.equal(existsSync(`${keyPath()}.lock`), false);
      assert.deepEqual(warnings, []);
    });

    it('restarts an existing store without a key on its verifier root', () => {
      const env = unsaved();
      assert.deepEqual(prepareGatewayMasterKey({ env, stateDirectory: directory, existingStore: existingStore() }),
        { masterKey: undefined, source: 'store', location: undefined, supplied: false });
      assert.equal(existsSync(keyPath()), false);
    });

    it('refuses to start without a supplied key and generates none', () => {
      assert.throws(() => prepareGatewayMasterKey({ env: unsaved(), stateDirectory: directory }),
        /TOKEDEX_MASTER_KEY_SAVE is off, so set TOKEDEX_MASTER_KEY/u);
      assert.equal(existsSync(keyPath()), false);
    });

    it('warns once about a leftover saved key and neither reads nor changes it', () => {
      // Unreadable, so any read of its contents throws; only its existence can be checked.
      writeFileSync(keyPath(), SAVED_KEY, { mode: 0o000 });
      const before = statSync(keyPath());
      const warnings: string[] = [];
      reportUnsavedMasterKeyFile(unsaved({ TOKEDEX_MASTER_KEY: SUPPLIED_KEY }), directory, (message) => { warnings.push(message); });
      const initialized = prepareGatewayMasterKey({ env: unsaved({ TOKEDEX_MASTER_KEY: SUPPLIED_KEY }), stateDirectory: directory });
      persistGatewayMasterKey(initialized);
      updateSavedGatewayMasterKey(SUPPLIED_KEY, unsaved(), directory);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]!.includes(keyPath()));
      assert.match(warnings[0]!, /can delete that file/u);
      // Without a supplied key a first start refuses rather than use it.
      assert.throws(() => prepareGatewayMasterKey({ env: unsaved(), stateDirectory: directory }), /set TOKEDEX_MASTER_KEY/u);
      assert.equal(statSync(keyPath()).mtimeMs, before.mtimeMs);
      assert.equal(statSync(keyPath()).mode & 0o777, 0o000);
      chmodSync(keyPath(), 0o600);
      assert.equal(readFileSync(keyPath(), 'utf8'), SAVED_KEY);
    });

    it('loads a shared store\'s verifier root for a keyless start and never creates one, in this process or a fresh one', async () => {
      const rootFile = join(directory, 'auth', 'verifier-root.key');
      const keylessEnv = () => {
        const env: Record<string, string | undefined> = { ...unsaved(), TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' };
        delete env['TOKEDEX_VERIFIER_ROOT'];
        return env;
      };
      const refused = (module: { prepareGatewayStateKeys: typeof prepareGatewayStateKeys; pinKeylessVerifierRoot: typeof pinKeylessVerifierRoot;
        prepareGatewayMasterKey: typeof prepareGatewayMasterKey }) => {
        const env = keylessEnv();
        module.prepareGatewayStateKeys(env, directory);
        assert.equal(env['TOKEDEX_VERIFIER_ROOT'], undefined);
        assert.throws(() => module.pinKeylessVerifierRoot(env), /the verifier root is missing/u);
        assert.throws(() => module.prepareGatewayMasterKey({ env, stateDirectory: directory, existingStore: existingStore() }), /the verifier root is missing/u);
        assert.equal(existsSync(rootFile), false);
      };
      refused({ prepareGatewayStateKeys, pinKeylessVerifierRoot, prepareGatewayMasterKey });
      // A retry, or another replica, starts with none of this process's memory.
      vi.resetModules();
      refused(await import('./master-key-initialization.js'));
      // With the root restored, the same start loads it.
      mkdirSync(dirname(rootFile), { recursive: true, mode: 0o700 });
      writeFileSync(rootFile, 'b'.repeat(64), { mode: 0o600 });
      const env = keylessEnv();
      prepareGatewayStateKeys(env, directory);
      assert.equal(env['TOKEDEX_VERIFIER_ROOT'], 'b'.repeat(64));
      pinKeylessVerifierRoot(env);
    });
  });

  it('reads TOKEDEX_MASTER_KEY_SAVE in the spellings TOKEDEX_UPDATE_CHECK takes', () => {
    for (const value of ['', ' ', '1', 'true', 'yes', 'on', ' ON ', 'True']) assert.equal(masterKeySaveEnabled({ TOKEDEX_MASTER_KEY_SAVE: value }), true, value);
    assert.equal(masterKeySaveEnabled({}), true);
    for (const value of ['0', 'false', 'no', 'off', ' OFF ', 'No']) assert.equal(masterKeySaveEnabled({ TOKEDEX_MASTER_KEY_SAVE: value }), false, value);
  });

  it('refuses a TOKEDEX_MASTER_KEY_SAVE that is not on or off before touching the state directory', () => {
    const env = testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'maybe', TOKEDEX_MASTER_KEY: SUPPLIED_KEY });
    assert.throws(() => prepareGatewayMasterKey({ env, stateDirectory: directory }), /TOKEDEX_MASTER_KEY_SAVE must be on or off/u);
    assert.equal(existsSync(keyPath()), false);
  });

  it('leaves legacy rotation without a saved state directory untouched', () => {
    const absentDirectory = join(directory, 'legacy-unsaved-state');
    updateSavedGatewayMasterKey(SUPPLIED_KEY, testEnv(), absentDirectory);
    assert.equal(existsSync(absentDirectory), false);
  });

  it('requires recovery for existing state without a saved key and creates no replacement', () => {
    const store = existingStore();
    assert.throws(() => prepareGatewayMasterKey({ ...settings(), existingStore: store }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(store.location));
      assert.ok(error.message.includes(keyPath()));
      assert.match(error.message, /supply the existing TOKEDEX_MASTER_KEY/u);
      assert.ok(!error.message.includes(SAVED_KEY));
      return true;
    });
    assert.equal(existsSync(keyPath()), false);
    assert.equal(existsSync(`${keyPath()}.lock`), false);
  });


  it('refuses malformed supplied and saved keys without exposing or replacing them', () => {
    const malformed = 'test master key with spaces and enough characters';
    writeFileSync(keyPath(), SAVED_KEY);
    assert.throws(() => prepareGatewayMasterKey({ env: testEnv({ TOKEDEX_MASTER_KEY: malformed }), stateDirectory: directory }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(malformed));
      return true;
    });
    assert.equal(readFileSync(keyPath(), 'utf8'), SAVED_KEY);
    writeFileSync(keyPath(), malformed);
    assert.throws(() => prepareGatewayMasterKey(settings()), /visible ASCII/u);
    assert.equal(readFileSync(keyPath(), 'utf8'), malformed);
    writeFileSync(keyPath(), ' \n');
    assert.throws(() => prepareGatewayMasterKey(settings()), /saved master-key file is empty/u);
    assert.equal(readFileSync(keyPath(), 'utf8'), ' \n');
  });

  it('shares generated master and state keys across concurrent processes', async () => {
    const script = `
import { createHash } from 'node:crypto';
import { prepareGatewayMasterKey, prepareGatewayStateKeys } from ${JSON.stringify(new URL('./master-key-initialization.ts', import.meta.url).href)};
process.once('message', () => {
  const env = { TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' };
  prepareGatewayStateKeys(env, process.env.TEST_STATE_DIRECTORY);
  const initialized = prepareGatewayMasterKey({ env, stateDirectory: process.env.TEST_STATE_DIRECTORY });
  process.stdout.write(createHash('sha256').update(JSON.stringify([initialized.masterKey, env.TOKEDEX_FINGERPRINT_KEY, env.TOKEDEX_VERIFIER_ROOT])).digest('hex'));
  process.disconnect();
});
process.send('ready');
`;
    const processes = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script], {
        env: { ...process.env, NODE_OPTIONS: '', TEST_STATE_DIRECTORY: directory },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      assert.ok(child.stdout);
      assert.ok(child.stderr);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const ready = new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve());
        child.once('error', reject);
        child.once('exit', () => reject(new Error('Master-key initializer exited before the start signal.')));
      });
      const closed = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        child.once('close', (status) => resolve({ status, stdout, stderr }));
      });
      return { child, ready, closed };
    });
    try {
      await Promise.all(processes.map(({ ready }) => ready));
      for (const { child } of processes) child.send('start');
      const results = await Promise.all(processes.map(({ closed }) => closed));
      for (const result of results) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
        assert.match(result.stdout, /^[a-f0-9]{64}$/u);
      }
      assert.equal(new Set(results.map(({ stdout }) => stdout)).size, 1);
      assert.match(readFileSync(keyPath(), 'utf8'), /^[a-f0-9]{64}$/u);
      assert.equal(existsSync(`${keyPath()}.lock`), false);
      assert.equal(existsSync(join(directory, 'state-keys.lock')), false);
    } finally {
      for (const { child } of processes) if (child.exitCode === null) child.kill();
      await Promise.all(processes.map(({ closed }) => closed));
    }
  });
});

describe('read-only commands and the state keys', () => {
  it('a read command reads the shared keys that exist and creates no file, directory or lock', () => {
    const root = mkdtempSync(join(tmpdir(), 'state-keys-read-'));
    try {
      const fresh = join(root, 'fresh');
      const env: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: 'postgres://synthetic@127.0.0.1:1/synthetic' };
      readGatewayStateKeys(env, fresh);
      assert.equal(existsSync(fresh), false, 'nothing was created for a fresh state directory');
      assert.equal(env['TOKEDEX_FINGERPRINT_KEY'], undefined);
      // The keys a write prepared are read back as they are.
      const prepared: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: env['TOKEDEX_DATABASE_URL'] };
      const existing = join(root, 'existing');
      prepareGatewayStateKeys(prepared, existing);
      const read: Record<string, string | undefined> = { TOKEDEX_DATABASE_URL: env['TOKEDEX_DATABASE_URL'] };
      readGatewayStateKeys(read, existing);
      assert.deepEqual([read['TOKEDEX_FINGERPRINT_KEY'], read['TOKEDEX_VERIFIER_ROOT']], [prepared['TOKEDEX_FINGERPRINT_KEY'], prepared['TOKEDEX_VERIFIER_ROOT']]);
    } finally { rmSync(root, { recursive: true, force: true }); }
    assert.equal(isReadOnlyAdminCommand(['catalogue', 'check', '--json']), true);
    assert.equal(isReadOnlyAdminCommand(['catalogue', 'status', '--store', '/synthetic/config.json']), true);
    assert.equal(isReadOnlyAdminCommand(['catalogue', 'apply', '--acknowledge', 'sha256:x']), false);
    assert.equal(isReadOnlyAdminCommand(['migrate']), false);
  });
});
