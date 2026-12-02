// Live provider tests: every enabled deployment in the compiled catalogue,
// called through each public SDK (TypeScript, Python, Rust) and with curl
// against the self-hosted gateway, in its own API format, buffered and streamed, one test per cell. Each call gets
// a catalogue narrowed to that deployment with a single attempt; a pass means
// one request went to its address and model, the response finished once, it
// answers "What is 2 + 2?" with 4 and, through the gateway, the response named it.
// Each provider of a model several providers serve also gets a pinned cell: the
// model's own address, called pinned to that provider (the SDKs' providers
// option, the gateway's x-tokedex-provider header), buffered only; a pass also
// means that provider served it and onServed or the response header said so.
// Each such model also gets two ordered cells: its address, unpinned, buffered
// only, once in the catalogue's order and once in the reverse provider order a
// caller sends (the SDKs' providerOrder option, the gateway's
// x-tokedex-provider-order header). A pass means the first member in that
// order served it; a first call to any other member fails at once, and a first
// member out of capacity ends the cell as capacity even when the next answers.
//
// Run with ../vitest.live.config.mts. The environment chooses what runs:
//   TOKEDEX_LIVE=live                call the providers; anything else replays
//                                    recorded answers with placeholder keys
//   TOKEDEX_LIVE_CELLS=<file>        only these cells (live-plan.mjs writes it)
//   TOKEDEX_LIVE_SURFACES=a,b        only these surfaces
//   TOKEDEX_LIVE_SECRETS_FILE=<file> NAME=value keys the environment lacks
//   TOKEDEX_LIVE_PER_PROVIDER=2      calls in flight per provider
//   TOKEDEX_LIVE_TIMEOUT_MS=180000   per attempt
//   TOKEDEX_LIVE_MAX_OUTPUT_TOKENS=8192
// Vitest's own -t filters by cell id, `<surface>/<create|stream>/<deployment>`,
// `<surface>/create/pinned/<provider>/<api format>/<deployment>` for a pinned cell,
// or `<surface>/create/ordered/<default|caller>/<api format>/<model>` for an ordered one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterAll, test } from 'vitest';
import { fixtureCredentials, liveCells, orderedQualificationAuthority, pinnedQualificationAuthority, qualificationAuthority, singletonQualificationAuthority } from '../authority.mjs';
import { agentFixtures, agentValues } from '../live-agent.mjs';
import { nativeFixture } from '../fixtures.mjs';
import { consumeGateway } from '../gateway-consumer.mjs';
import { ANSWER, SURFACES, describeOutcome, interleaveByProvider, liveOutcome, providerLimiter, retriedMiss, runLiveCell, selectJobs, slotPool } from '../live-cell.mjs';
import { KNOWN_FAILURES } from '../live-known-failures.mjs';
import { liveCredentials } from '../live-support.mjs';
import { packageProvenance } from '../provenance.mjs';
import { closeConsumers, consume } from '../parity.mjs';

const env = process.env;
const live = env.TOKEDEX_LIVE === 'live';
const number = (name, fallback) => {
  const value = Number(env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value > 0, `${name} must be a positive integer`);
  return value;
};

const qualification = await qualificationAuthority();
const { authority } = qualification;
// Each deployment on its own, each provider of a multi-provider model pinned at the model's address, each such model unpinned in two orders, and the agentic cells.
const cells = liveCells(authority, qualification.cells);
const surfaces = env.TOKEDEX_LIVE_SURFACES === undefined ? SURFACES : env.TOKEDEX_LIVE_SURFACES.split(',').map((surface) => surface.trim());
assert.ok(surfaces.every((surface) => SURFACES.includes(surface)), `TOKEDEX_LIVE_SURFACES must name ${SURFACES.join(', ')}`);
const selectedIds = env.TOKEDEX_LIVE_CELLS === undefined ? undefined
  : new Set(JSON.parse(readFileSync(env.TOKEDEX_LIVE_CELLS, 'utf8')).map((cell) => cell.id));
// Vitest starts concurrent tests in registration order; alternating providers
// keeps a busy provider's queue from holding every concurrent slot.
const jobs = interleaveByProvider(selectJobs(cells, { surfaces, selectedIds }));
const { environment, credentials } = live
  // A handoff reaches each of its hosts, so it needs each one's key and tenant slots.
  ? await liveCredentials([...new Map(jobs.flatMap((job) => job.cell.hops ?? [job.cell]).map((cell) => [cell.deploymentId, cell])).values()], env.TOKEDEX_LIVE_SECRETS_FILE)
  : { environment: env, credentials: fixtureCredentials(authority, 'replay-placeholder-key') };
// A live run records the packages it starts with and checks them before every
// call, so a rebuild mid-run interrupts instead of mixing builds (AGENTS.md).
// Only the surfaces this run calls: a job builds only its own consumer.
const languages = [...new Set(jobs.map((job) => job.surface === 'gateway' ? 'typescript' : job.surface))];
const packages = live && jobs.length > 0 ? await packageProvenance(languages, environment, 'sdk') : undefined;
const authorities = new Map();
const narrowed = (cell) => {
  const key = cell.key ?? cell.deploymentId;
  if (!authorities.has(key)) {
    authorities.set(key, cell.pin !== undefined ? pinnedQualificationAuthority(authority, cell)
      : cell.order !== undefined ? orderedQualificationAuthority(authority, cell) : singletonQualificationAuthority(authority, cell));
  }
  return authorities.get(key);
};
const limit = providerLimiter(number('TOKEDEX_LIVE_PER_PROVIDER', 2));
const lend = slotPool();
const context = {
  // The gateway surface is curl against the self-hosted gateway on loopback.
  credentials, environment, packages, consumeGateway: (command) => consumeGateway({ ...command, transport: 'curl' }),
  timeoutMs: number('TOKEDEX_LIVE_TIMEOUT_MS', 180_000),
  maxOutputTokens: number('TOKEDEX_LIVE_MAX_OUTPUT_TOKENS', 8192),
  ...(live ? {} : { recorded: (job) => job.operation === 'agent' ? agentFixtures(job.cell, agentValues(job.id)) : [nativeFixture(job.cell, job.operation === 'stream', ANSWER)], retryDelayMs: 0 }),
};

afterAll(closeConsumers);

if (jobs.length === 0) test('no cells selected', () => {});
for (const job of jobs) {
  // A known failure is a strict expected failure on a live run: a pass fails it.
  const declare = live && KNOWN_FAILURES[job.cell.deploymentId] !== undefined ? test.concurrent.fails : test.concurrent;
  declare(job.id, async ({ task }) => {
    // live-ledger.mjs counts the providers out of capacity, not their cells, and finds a known
    // failure by the deployment this test is declared by, which an ordered or agentic cell's id does not parse to.
    task.meta.liveProvider = job.cell.providerId;
    task.meta.liveDeployment = job.cell.deploymentId;
    const record = await limit(job.cell.providerId, () => lend((slot) => runLiveCell(job, {
      ...context, authority: narrowed(job.cell), consume: (language, command, environment) => consume(language, command, environment, { slot }),
    })));
    // Report unavailable cells without crediting a pass in the ledger.
    if (['capacity', 'provider-unavailable'].includes(record.disposition) && KNOWN_FAILURES[job.cell.deploymentId] === undefined) {
      Object.assign(task.meta, liveOutcome(record));
      return;
    }
    assert.equal(record.disposition, 'passed', describeOutcome(record));
    // A pass after the model missed is a pass, and the summary lists what it missed first.
    const missed = retriedMiss(record);
    if (missed !== undefined) task.meta.liveRetried = missed;
    // Where a streamed reply's usage came, for the report: after the finish chunk, as OpenAI sends it, or with it.
    const usageAfterFinish = record.attempts.at(-1)?.usageAfterFinish;
    if (usageAfterFinish !== undefined) task.meta.liveUsageAfterFinish = usageAfterFinish;
  });
}
