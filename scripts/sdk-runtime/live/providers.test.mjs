// Live provider tests: every enabled deployment in the compiled catalogue,
// called through each public SDK (TypeScript, Python, Rust) and with curl
// against the self-hosted gateway, in its own API format, buffered and streamed, one test per cell. Each call gets
// a catalogue narrowed to that deployment with a single attempt; a pass means
// one request went to its address and model, the response finished once and
// preserved the provider's text, stop and usage, and the gateway named the
// serving deployment. Tool loops check every exchange and handoff, even
// when a completed loop ends without prose. liveTransport records upstream
// progress for each turn and retry, without any request or response content.
// Schema and budget probes separately record the host's reply. Only advertised
// guarantees can be contradicted. Confirm a violation on repeat calls before
// failing it. A model that spends its whole limit on reasoning can still verify
// delivery when the reasoning, stop and usage survive the round trip.
// When every cell has run, the ones a provider outage failed run once more
// (../live-passes.mjs); a test reports its cell's final outcome.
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
//   TOKEDEX_LIVE_REPLAY=<file>       a replay's answers for some cells: { <cell id>: [<fixture per attempt>, …] }, the last one repeating
//   TOKEDEX_LIVE_CONCURRENCY=8       calls in flight
//   TOKEDEX_LIVE_PER_PROVIDER=2      calls in flight per provider
//   TOKEDEX_LIVE_TIMEOUT_MS=180000   per attempt
//   TOKEDEX_LIVE_MAX_OUTPUT_TOKENS=8192
// Vitest's own -t filters by cell id, `<surface>/<create|stream>/<deployment>`,
// `<surface>/create/pinned/<provider>/<api format>/<deployment>` for a pinned cell,
// or `<surface>/create/ordered/<default|caller>/<api format>/<model>` for an ordered one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, test } from 'vitest';
import { fixtureCredentials, liveCells, orderedDispatch, orderedQualificationAuthority, pinnedQualificationAuthority, qualificationAuthority, singletonQualificationAuthority } from '../authority.mjs';
import { agentFixtures } from '../live-agent.mjs';
import { nativeFixture } from '../fixtures.mjs';
import { consumeGateway } from '../gateway-consumer.mjs';
import { ANSWER, SURFACES, interleaveByProvider, liveOutcome, retriedMiss, runLiveCell, selectJobs, slotPool } from '../live-cell.mjs';
import { runPasses } from '../live-passes.mjs';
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
const selection = env.TOKEDEX_LIVE_CELLS === undefined ? undefined : JSON.parse(readFileSync(env.TOKEDEX_LIVE_CELLS, 'utf8'));
// Local runs price and provision the selected cells together. Keep their routing
// time through dispatch. CI plans fix only the address and caller order.
const localRoutingTime = selection?.[0]?.routingTimeMs;
const createdAt = selection?.[0]?.createdAt;
const cells = liveCells(authority, qualification.cells, localRoutingTime ?? (createdAt === undefined ? Date.now() : Date.parse(createdAt)));
const surfaces = env.TOKEDEX_LIVE_SURFACES === undefined ? SURFACES : env.TOKEDEX_LIVE_SURFACES.split(',').map((surface) => surface.trim());
assert.ok(surfaces.every((surface) => SURFACES.includes(surface)), `TOKEDEX_LIVE_SURFACES must name ${SURFACES.join(', ')}`);
const selectedIds = selection === undefined ? undefined : new Set(selection.map((cell) => cell.id));
// Cells start in this order; alternating providers keeps a busy provider's
// queue from holding every concurrent slot.
const jobs = interleaveByProvider(selectJobs(cells, { surfaces, selectedIds }));
function credentialCells({ cell }) {
  if (cell.order === undefined || cell.order.providers !== undefined) return cell.hops ?? [cell];
  const group = authority.deploymentGroups.find((candidate) => candidate.groupId === cell.order.groupId);
  return qualification.cells.filter((candidate) => group.deploymentIds.includes(candidate.deploymentId));
}
const { environment, credentials } = live
  // A handoff reaches each of its hosts, so it needs each one's key and tenant slots.
  ? await liveCredentials([...new Map(jobs.flatMap(credentialCells).map((cell) => [cell.deploymentId, cell])).values()], env.TOKEDEX_LIVE_SECRETS_FILE)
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
const lend = slotPool();
const replays = live || env.TOKEDEX_LIVE_REPLAY === undefined ? {} : JSON.parse(readFileSync(env.TOKEDEX_LIVE_REPLAY, 'utf8'));
const replayed = (job) => {
  const answers = replays[job.id];
  return answers === undefined ? [nativeFixture(job.cell, job.operation === 'stream', ANSWER)] : [answers.length > 1 ? answers.shift() : answers[0]];
};
const context = {
  // The gateway surface is curl against the self-hosted gateway on loopback.
  credentials, environment, packages, consumeGateway: (command) => consumeGateway({ ...command, transport: 'curl' }),
  timeoutMs: number('TOKEDEX_LIVE_TIMEOUT_MS', 180_000),
  maxOutputTokens: number('TOKEDEX_LIVE_MAX_OUTPUT_TOKENS', 8192),
  ...(live ? {} : { recorded: (job) => job.operation === 'agent' ? agentFixtures(job.cell) : replayed(job), retryDelayMs: 0 }),
};
const run = (job, { retry, signal, onPending }) => lend((slot) => runLiveCell(job, {
  ...context, onPending, ...(retry ? { retries: 0, capacityRetries: 0 } : {}), signal, authority: narrowed(job.cell),
  consume: (language, command, environment, options) => consume(language, command, environment, { ...options, slot }),
}));
let outcomes;

beforeAll(({}, file) => {
  // Only the cells whose tests run: -t skips the others, and a skipped test must not pay for a call.
  const running = new Set(file.tasks.filter((task) => task.mode === 'run').map((task) => task.name));
  outcomes = runPasses(jobs.filter((job) => running.has(job.id)), {
    run, dispatch: (job) => orderedDispatch(authority, qualification.cells, job.cell, localRoutingTime ?? Date.now()),
    concurrency: number('TOKEDEX_LIVE_CONCURRENCY', 8), perProvider: number('TOKEDEX_LIVE_PER_PROVIDER', 2),
  });
});

afterAll(closeConsumers);

if (jobs.length === 0) test('no cells selected', () => {});
for (const job of jobs) {
  test.concurrent(job.id, async ({ task }) => {
    task.meta.liveProvider = job.cell.providerId;
    task.meta.liveDeployment = job.cell.deploymentId;
    assert.ok(outcomes.has(job.id), 'every running test has a cell in the run');
    const record = await outcomes.get(job.id);
    // A retirement cutoff can have moved the cell to another host since it was planned.
    task.meta.liveProvider = record.providerId;
    task.meta.liveDeployment = record.deploymentId;
    // A failure names the host it happened on too: a handoff's cell starts on another.
    Object.assign(task.meta, liveOutcome(record));
    // Report unavailable cells without crediting a pass in the ledger.
    if (['capacity', 'provider-unavailable'].includes(record.disposition)) {
      console.warn(`Warning: ${job.id} (${task.meta.liveProvider}): ${task.meta.liveReason.replace(/[\r\n]+/gu, ' ')}`);
      return;
    }
    assert.equal(record.disposition, 'passed', task.meta.liveReason);
    if (record.outage !== undefined) task.meta.liveOutage = record.outage;
    const last = record.attempts.at(-1);
    if (last.unsignedHandoffs) task.meta.liveUnsignedHandoffs = last.unsignedHandoffs;
    // A pass after the model missed is a pass, and the summary lists what it missed first.
    const missed = retriedMiss(record);
    if (missed !== undefined) task.meta.liveRetried = missed;
    // Where a streamed reply's usage came, for the report: after the finish chunk, as OpenAI sends it, or with it.
    const usageAfterFinish = last.usageAfterFinish;
    if (usageAfterFinish !== undefined) task.meta.liveUsageAfterFinish = usageAfterFinish;
  });
}
