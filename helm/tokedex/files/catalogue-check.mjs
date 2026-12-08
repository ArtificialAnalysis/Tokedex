// The catalogue check Job runs this in the new gateway image, before Helm changes
// the release. It runs the image's read-only `catalogue check` against the store
// while the running gateway keeps serving, and fails the Job, which stops
// `helm upgrade` or `helm rollback`, when the gateway would not start on its own.
//
// Exit codes of `catalogue check`, agreed with the gateway:
//   0 the gateway will start, migrating first when it must; 10 needs approval;
//   11 a person must act; 12 the migration Job must run first; 2 a usage error;
//   anything else fails.
// The chart passes this file to `node -e`; the chart tests run it against a fake CLI.

import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';

const CLI = '/app/dist/cli.js';
const POSTGRES_PORT = 5432;
const POSTGRES_WAIT_MS = 120_000;
const RETRY_MS = 2_000;
const STOPPED = 'Helm stopped before it changed the release: the running gateway is unchanged.';

const postgresMode = process.env['CHECK_POSTGRES_MODE'] ?? '';
const postgresHost = process.env['CHECK_POSTGRES_HOST'] ?? '';

/** @param {string | undefined} text */
function say(text) {
  if (text) console.log(text);
}

class Stop extends Error {
  /** @param {number} status */
  constructor(status) {
    super(`stopped with ${status}`);
    this.status = status;
  }
}

/** @param {string} host */
function reachable(host) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: POSTGRES_PORT, timeout: RETRY_MS });
    /** @param {boolean} ok */
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** True only when the image's help lists its catalogue commands and none is `check`: an earlier release. */
function lacksCheck() {
  const help = spawnSync('node', [CLI, 'catalogue', '--help', '--json'], { encoding: 'utf8' });
  try {
    const children = JSON.parse(help.stdout).data.children;
    return help.status === 0 && Array.isArray(children) && children.length > 0
      && children.every((/** @type {{ name?: unknown }} */ child) => typeof child?.name === 'string' && child.name !== 'check');
  } catch {
    return false;
  }
}

/** @returns {Promise<boolean>} whether the upgrade changes stored state */
async function check() {
  if (postgresHost) {
    const deadline = Date.now() + POSTGRES_WAIT_MS;
    while (!(await reachable(postgresHost))) {
      if (Date.now() >= deadline) {
        say(`The bundled Postgres at ${postgresHost}:${POSTGRES_PORT} did not answer for ${POSTGRES_WAIT_MS / 60_000} minutes, so the catalogue could not be checked.`);
        throw new Stop(7);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
  const run = spawnSync('node', [CLI, 'catalogue', 'check', '--json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (run.error !== undefined || run.signal !== null) {
    say(`The catalogue check did not finish: ${run.error?.message ?? `it was ended by ${run.signal}`}.`);
    throw new Stop(1);
  }
  /** @type {{ message?: string, changes?: unknown } | undefined} */
  let result;
  try {
    result = JSON.parse(run.stdout).data.check;
  } catch {
    result = undefined;
  }
  const output = () => [run.stdout.trim(), run.stderr.trim()].filter(Boolean).join('\n');
  switch (run.status === 2 && lacksCheck() ? 'no check' : run.status) {
    case 0:
      if (typeof result?.changes !== 'boolean') {
        say(output() || 'The catalogue check gave no result.');
        say('The catalogue check passed without saying whether the upgrade changes the store, so nothing is assumed.');
        throw new Stop(1);
      }
      say(result.message);
      return result.changes;
    case 12:
      // The new gateway would refuse to start, after Helm stopped the serving one.
      say(result?.message);
      say('postgresql.migrationMode is check, so the new gateway would not start: run the migration Job first, as "Migrations with several replicas" in the gateway docs shows, then run this helm upgrade again.');
      throw new Stop(12);
    case 'no check':
      say('This image has no catalogue check: the gateway reviews the catalogue as it starts.');
      return false;
    default:
      // The gateway's message when it gave one, else its raw output and errors.
      say(result?.message || output());
      throw new Stop(run.status ?? 1);
  }
}

try {
  const changes = await check();
  if (changes && (postgresMode === 'bundled' || postgresMode === 'external')) {
    say('This upgrade migrates the database or changes the catalogue: going back to the earlier release needs the backup of your database taken before this upgrade.');
  }
} catch (error) {
  if (!(error instanceof Stop)) say(`The catalogue check failed: ${error instanceof Error ? error.message : String(error)}`);
  say(STOPPED);
  process.exitCode = error instanceof Stop ? error.status : 1;
}
