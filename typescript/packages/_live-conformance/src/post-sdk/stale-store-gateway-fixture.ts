import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

export type SqliteSchema = ReadonlyArray<{ readonly name: string; readonly sql: string }>;

/**
 * The store's current schema version, which a fresh or migrated store reaches.
 * A literal: this file is copied alone into the Docker image, so it cannot
 * import the store's migration list. Version 14 admits the provider_not_served
 * outcome pair.
 */
const CURRENT_VERSION = 14;
/**
 * How long a startup may take to reach its outcome: serving, or refusing a
 * store that will not migrate. Each outcome is awaited as it happens, so this
 * bounds only a startup that never reaches one. It is no product limit: a
 * loaded runner has kept a container's gateway from reaching the store
 * migration for over 10 s, where an idle one takes a few.
 */
const STARTUP_DEADLINE_MS = 45_000;
/** A listener's address in the gateway's output: what a refusal must never print. */
const LISTENING = /http:\/\/(127\.0\.0\.1|0\.0\.0\.0):/u;
/**
 * The exit code of a startup that must refuse. Refusing is the process
 * exiting, so this waits for that; a listener announced in its output fails at
 * once, and a startup that does neither fails at the deadline.
 */
export function startupRefusal(input: Readonly<{
  child: ChildProcess;
  exited: Promise<number | null>;
  output: () => string;
  deadlineMs?: number;
}>): Promise<number | null> {
  const deadlineMs = input.deadlineMs ?? STARTUP_DEADLINE_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`failed migration did not refuse within ${deadlineMs / 1_000}s: ${input.output()}`)), deadlineMs);
    const listened = () => {
      if (!LISTENING.test(input.output())) return;
      clearTimeout(timer);
      reject(new Error(`failed migration listened instead of refusing: ${input.output()}`));
    };
    input.child.stdout?.on('data', listened);
    input.child.stderr?.on('data', listened);
    input.exited.then(
      (exitCode) => { clearTimeout(timer); resolve(exitCode); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** The columns version 9 added to traces, which a store older than it lacks. */
const SESSION_COLUMNS = ', session_source TEXT, client_trajectory_id TEXT, session_principal TEXT';

function snapshot(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return JSON.stringify({
      version: db.prepare('PRAGMA user_version').get(),
      schema: db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all(),
      traces: db.prepare('SELECT * FROM traces ORDER BY id').all(),
      spans: db.prepare('SELECT * FROM spans ORDER BY id').all(),
      events: db.prepare('SELECT * FROM trace_events ORDER BY id').all(),
    });
  } finally { db.close(); }
}

function seed(path: string, schema: SqliteSchema, stale: boolean): void {
  const db = new DatabaseSync(path);
  try {
    for (const row of schema) {
      const sql = stale && row.name === 'spans'
        ? row.sql.replace("'provider_configuration_error:502',", '')
        : stale && row.name === 'traces'
          ? row.sql.replace(SESSION_COLUMNS, '')
          : row.sql;
      if (stale && row.name === 'spans') assert.notEqual(sql, row.sql, 'fixture must remove the current provider-configuration pair');
      if (stale && row.name === 'traces') assert.notEqual(sql, row.sql, 'fixture must remove the session columns a version 6 store lacks');
      db.exec(sql);
    }
    db.exec(`PRAGMA user_version = ${stale ? 6 : CURRENT_VERSION}`);
    db.exec("INSERT INTO traces (id,title,status,started_at) VALUES ('qa-trace','retained sentinel','ok','2099-01-01T00:00:00.000Z'); INSERT INTO spans (id,trace_id,provider,model,endpoint,status,started_at) VALUES ('qa-span','qa-trace','openai','fixture','chat_completions','ok','2099-01-01T00:00:00.000Z'); INSERT INTO trace_events(span_id,trace_id,at,stage,provider,model) VALUES ('qa-span','qa-trace','2099-01-01T00:00:00.000Z','completion','openai','fixture');");
  } finally { db.close(); }
}

/** Runs the store compatibility checks within the production Docker image. */
export async function exerciseSqliteStartup(input: {
  readonly entry: string;
  readonly port: number;
  readonly masterKey: string;
  readonly schema: SqliteSchema;
  /** The entry's first config turns observability on by name, as the container's does. */
  readonly configEnablesObservability?: boolean;
}): Promise<void> {
  for (const mode of ['fresh', 'compatible', 'stale-default', 'stale-explicit', 'failed-migration'] as const) {
    const home = await mkdtemp(join(tmpdir(), 'aa-stale-store-'));
    try {
      await mkdir(join(home, '.tokedex'), { recursive: true });
      const path = join(home, '.tokedex', 'observability.sqlite');
      const failedMigration = mode === 'failed-migration';
      const stale = mode.startsWith('stale') || failedMigration;
      if (mode !== 'fresh') seed(path, input.schema, stale);
      if (failedMigration) {
        const db = new DatabaseSync(path);
        try { db.exec('CREATE TABLE spans_v6 (sentinel TEXT)'); }
        finally { db.close(); }
      }
      const before = mode === 'fresh' ? undefined : snapshot(path);
      const preload = join(home, 'deny-egress.mjs');
      await writeFile(preload, "globalThis.fetch=async()=>{throw new Error('fixture denies provider egress')};");
      const child = spawn(process.execPath, [input.entry], { env: {
        HOME: home, USERPROFILE: home,
        TOKEDEX_MASTER_KEY: input.masterKey, TOKEDEX_VERIFIER_ROOT: 'd'.repeat(64), TOKEDEX_PASSWORD_PEPPER: 'e'.repeat(64),
        TOKEDEX_OBSERVABILITY_STORE_PATH: path,
        ...(mode === 'stale-explicit' ? { TOKEDEX_OBSERVABILITY: 'on' } : {}),
        NODE_OPTIONS: `--import=${preload}`,
      }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout!.on('data', (value: Buffer) => { output += value.toString(); });
      child.stderr!.on('data', (value: Buffer) => { output += value.toString(); });
      const exited = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
      try {
        if (failedMigration && input.configEnablesObservability === true) {
          // Observability turned on by name keeps a store that will not
          // migrate fatal.
          const code = await startupRefusal({ child, exited, output: () => output });
          assert.notEqual(code, 0, 'a failed migration of a configured store must refuse startup');
          assert.doesNotMatch(output, LISTENING, 'failed migration must refuse before listening');
          assert.match(output, /observability store migration failed/iu);
        } else {
          const deadline = Date.now() + STARTUP_DEADLINE_MS;
          let ready = false;
          while (Date.now() < deadline && child.exitCode === null) {
            try {
              const response = await fetch(`http://127.0.0.1:${input.port}/control/status`, { headers: { authorization: `Bearer ${input.masterKey}` }, signal: AbortSignal.timeout(500) });
              if (response.status === 200) { await response.text(); ready = true; break; }
              await response.text();
            } catch { /* wait for this disposable listener */ }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          assert.ok(ready, `${mode}: compatible gateway failed readiness: ${output}`);
          // On the implicit default a store that will not migrate fails open
          // (spec §6): the gateway serves without it, after one warning.
          if (failedMigration) assert.match(output, /observability store unavailable \(observability store migration failed/iu);
        }
      } finally {
        if (child.exitCode === null) child.kill('SIGTERM');
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3_000); })]).finally(() => clearTimeout(timer));
      }
      if (failedMigration) {
        assert.equal(snapshot(path), before, 'failed migration preserves schema, version and sentinel rows');
        continue;
      }
      if (mode === 'compatible') assert.equal(snapshot(path), before, 'compatible reopen preserves schema/version/sentinel rows');
      if (stale) {
        const oldState = JSON.parse(before!) as Record<string, unknown>;
        const newState = JSON.parse(snapshot(path)) as Record<string, unknown>;
        // Version 9's session columns read null on every older trace.
        const traces = (newState['traces'] as Array<Record<string, unknown>>).map(({ session_source: source, client_trajectory_id: client, session_principal: principal, ...row }) => {
          assert.deepEqual([source, client, principal], [null, null, null], `${mode}: an older trace has no session`);
          return row;
        });
        assert.deepEqual(traces, oldState['traces'], `${mode}: migration preserves every sentinel row`);
        for (const key of ['spans', 'events']) assert.deepEqual(newState[key], oldState[key], `${mode}: migration preserves every sentinel row`);
      }
      if (mode === 'fresh' || stale) {
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, CURRENT_VERSION);
          const spans = String((db.prepare("SELECT sql FROM sqlite_master WHERE name='spans'").get() as { sql: string }).sql);
          // Each code appears once, as its one admitted pair; any other status fails.
          assert.deepEqual(spans.match(/'?provider_configuration_error[^,)]*/gu), ["'provider_configuration_error:502'"]);
          assert.deepEqual(spans.match(/'?router_unavailable[^,)]*/gu), ["'router_unavailable:503'"]);
          assert.deepEqual(spans.match(/'?provider_not_served[^,)]*/gu), ["'provider_not_served:422'"]);
          const indexNames = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='spans' AND sql IS NOT NULL ORDER BY name").all().map(row => row['name']);
          assert.deepEqual(indexNames, input.schema.filter(row => /^CREATE INDEX/iu.test(row.sql) && / ON spans\s*\(/iu.test(row.sql)).map(row => row.name).sort());
        }
        finally { db.close(); }
      }
    } finally { await rm(home, { recursive: true, force: true }); }
  }
}
