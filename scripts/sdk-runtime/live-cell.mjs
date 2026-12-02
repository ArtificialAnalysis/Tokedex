// One live cell: one catalogue deployment, called once through one surface
// (a public SDK or the gateway) in the deployment's own API format, with a
// buffered or a streamed request. live/providers.test.mjs runs one Vitest test
// per cell; this module holds what those tests share.
import assert from 'node:assert/strict';
import { responseText, streamText } from './fixtures.mjs';
import { hasInsufficientBalance } from './consumer-runner.mjs';
import { assertLiveDispatch, classifyLiveFailure, dispatchesOf, redact } from './live-support.mjs';
import { packageProvenance } from './provenance.mjs';
import { agentAnswered, agentKeys, agentMaxTurns, agentPrompt, agentRequest, agentTranscript, agentTurn, agentValues, checkAgentTurn, turnCell } from './live-agent.mjs';

const HANDOFF_MIN_OUTPUT_TOKENS = 2048;
export const SURFACES = Object.freeze(['typescript', 'python', 'rust', 'gateway']);
export const OPERATIONS = Object.freeze(['create', 'stream']);
// A question every model answers plainly. "Reply with the single word READY"
// drew refusals ("I won't output a demanded exact phrase") from grok-4.7.
export const PROMPT = 'What is 2 + 2? Reply with the number only.';
export const ANSWER = '4';

const ANSWERED = /(?:^|[^\d.])4(?!\d|\.\d)|\bfour\b/iu;
/** Whether a reply answers the prompt: 4 as a number of its own, or "four". */
export const answersPrompt = (text) => ANSWERED.test(text);

const RESOURCES = Object.freeze({
  'openai.chat-completions': 'chat.completions',
  'openai.responses': 'responses',
  'anthropic.messages': 'messages',
  'google.generate-content': 'generate_content',
});

/** A cell's id: `<surface>/<create|stream>/<deployment>`, or `…/pinned/<provider>/<api format>/<deployment>` for a pinned cell (`cell.key`). */
export const cellId = (surface, operation, key) => `${surface}/${operation}/${key}`;

/** Whether a cell's deployment binds a streaming behaviour, so its Group admits a streamed call. */
export const streams = (cell) => cell.behaviorBindings?.some((binding) => binding.behaviorContractId.includes('.streaming.')) === true;

/**
 * Every (surface, operation) pair for each catalogue cell, in a stable order; a cell may name its own operations (`agent` for an agentic cell).
 * A cell is streamed only when its deployment binds streaming: the catalogue advertises nothing else, and its Group refuses the call.
 */
export function liveJobs(cells, { surfaces = SURFACES, operations = OPERATIONS } = {}) {
  const operationsOf = (cell) => cell.operations ?? operations.filter((operation) => operation !== 'stream' || streams(cell));
  return cells.flatMap((cell) => surfaces.flatMap((surface) => operationsOf(cell).map((operation) => ({
    id: cellId(surface, operation, cell.key ?? cell.deploymentId), surface, operation, cell,
  }))));
}

/**
 * The variables a cell still lacks before it may call out, for every host of a handoff.
 * As core's authorizationReady, a host is authorized by its credential with every
 * required companion, or by its profile's Bedrock API key alone; tenant slots are always needed.
 */
export function missingCredentials(cell, credentials) {
  if (cell.hops !== undefined) return [...new Set(cell.hops.flatMap((hop) => missingCredentials(hop, credentials)))];
  const unset = (name) => !credentials[name];
  const pair = [cell.credential, ...(cell.companions?.required ?? [])].filter(unset);
  const authorization = pair.length === 0 || (cell.bearerToken !== undefined && !unset(cell.bearerToken)) ? [] : pair;
  return [...authorization, ...Object.values(cell.slotResolverRefs ?? {}).map((ref) => ref.reference).filter(unset)];
}

/** The API format a cell calls in: its Group's for a pinned cell, else the deployment's own. */
export const clientDialectOf = (cell) => cell.clientDialect ?? cell.dialect;

export function nativeOperation(cell, operation) {
  const resource = RESOURCES[clientDialectOf(cell)];
  assert.ok(resource !== undefined, `no client API for provider dialect ${clientDialectOf(cell)}`);
  assert.ok(OPERATIONS.includes(operation), `unknown live operation ${operation}`);
  return `native.${resource}.${operation}`;
}

/** The smallest request in the cell's client API format. */
export function nativeRequest(cell, operation, maxOutputTokens) {
  const max = Math.min(maxOutputTokens, cell.limits?.maxOutputTokens ?? maxOutputTokens);
  const model = cell.alias;
  switch (clientDialectOf(cell)) {
    case 'openai.responses': return { model, input: PROMPT, store: false, max_output_tokens: max };
    case 'openai.chat-completions': return { model, messages: [{ role: 'user', content: PROMPT }], max_completion_tokens: max,
      ...(operation === 'stream' ? { stream_options: { include_usage: true } } : {}) };
    case 'anthropic.messages': return { model, messages: [{ role: 'user', content: PROMPT }], max_tokens: max };
    case 'google.generate-content': return { model, contents: [{ role: 'user', parts: [{ text: PROMPT }] }], generationConfig: { maxOutputTokens: max } };
    default: throw new Error(`no client API for provider dialect ${clientDialectOf(cell)}`);
  }
}

const unwrap = (events) => (Array.isArray(events) ? events : []).map((event) => event?.data !== undefined && event?.event !== undefined
  ? (typeof event.data === 'string' ? JSON.parse(event.data) : event.data) : event);

// Every live call has a prompt and an answer, so a real count is positive: a zero is usage the stream dropped.
const counted = (...values) => values.every((value) => Number.isSafeInteger(value) && value > 0);

/**
 * Whether a reply reported its token usage, which cost accounting bills from, and for a
 * streamed Chat Completions reply whether it came after the finish chunk, as OpenAI sends it.
 */
export function usageOutcome(dialect, streamed, result) {
  if (dialect === 'openai.responses') {
    const response = streamed ? unwrap(result).findLast((event) => event?.type === 'response.completed')?.response : result;
    return { usage: counted(response?.usage?.input_tokens, response?.usage?.output_tokens) };
  }
  if (dialect === 'openai.chat-completions') {
    if (!streamed) return { usage: counted(result?.usage?.prompt_tokens, result?.usage?.completion_tokens) };
    const events = unwrap(result);
    const at = events.findLastIndex((event) => counted(event?.usage?.prompt_tokens, event?.usage?.completion_tokens));
    const finished = events.findIndex((event) => event?.choices?.[0]?.finish_reason != null);
    return { usage: at !== -1, usageAfterFinish: at !== -1 && finished !== -1 && at > finished };
  }
  if (dialect === 'anthropic.messages') {
    // Input counts cached tokens too: a prompt read wholly from cache has no uncached input.
    const input = (usage) => usage === undefined ? undefined
      : (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (!streamed) return { usage: counted(input(result?.usage), result?.usage?.output_tokens) };
    const events = unwrap(result);
    // message_delta's usage is cumulative and may carry the input count; some hosts (MiniMax) send
    // zero input in message_start and the real count only there.
    const delta = events.findLast((event) => event?.type === 'message_delta')?.usage;
    const start = events.find((event) => event?.type === 'message_start')?.message?.usage;
    const deltaInput = input(delta);
    return { usage: counted(deltaInput > 0 ? deltaInput : input(start), delta?.output_tokens) };
  }
  assert.equal(dialect, 'google.generate-content', `no usage reader for ${dialect}`);
  const chunks = streamed ? unwrap(result) : [result];
  const metadata = chunks.findLast((chunk) => chunk?.usageMetadata !== undefined)?.usageMetadata;
  return { usage: counted(metadata?.promptTokenCount, metadata?.totalTokenCount) };
}

/** The visible answer and how many terminal events finished it. */
export function replyOutcome(dialect, streamed, result) {
  if (dialect === 'openai.responses') {
    if (!streamed) return { text: responseText(result), terminals: result?.status === 'completed' ? 1 : 0 };
    const events = unwrap(result);
    const finished = events.filter((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event?.type));
    const completed = finished.filter((event) => event.type === 'response.completed');
    return { text: streamText(events) || (completed[0] ? responseText(completed[0].response) : ''), terminals: finished.length === completed.length ? completed.length : 0 };
  }
  if (dialect === 'openai.chat-completions') {
    if (!streamed) return { text: result?.choices?.[0]?.message?.content ?? '', terminals: result?.choices?.[0]?.finish_reason == null ? 0 : 1 };
    const events = unwrap(result);
    return {
      text: events.map((event) => event?.choices?.[0]?.delta?.content ?? '').join(''),
      terminals: events.filter((event) => event?.choices?.[0]?.finish_reason != null).length,
    };
  }
  if (dialect === 'anthropic.messages') {
    if (!streamed) return { text: (result?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join(''), terminals: result?.stop_reason == null ? 0 : 1 };
    const events = unwrap(result);
    return {
      text: events.filter((event) => event?.type === 'content_block_delta' && event.delta?.type === 'text_delta').map((event) => event.delta.text).join(''),
      terminals: events.filter((event) => event?.type === 'message_stop').length,
    };
  }
  assert.equal(dialect, 'google.generate-content', `no reply reader for ${dialect}`);
  const chunks = streamed ? unwrap(result) : [result];
  const text = chunks.flatMap((chunk) => chunk?.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought && typeof part.text === 'string').map((part) => part.text).join('');
  return { text, terminals: chunks.filter((chunk) => chunk?.candidates?.[0]?.finishReason !== undefined).length };
}

/**
 * Retry transport failures, empty replies and generations the provider could
 * not parse. A reply that reached qualification and answered wrongly fails.
 */
export function isTransient(attempt) {
  if (attempt.disposition === 'qualification-failure') return attempt.emptyAnswer === true;
  if (['passed', 'blocked-missing-credential', 'harness-error'].includes(attempt.disposition)) return false;
  if (attempt.disposition === 'timeout' || attempt.disposition === 'network-unavailable') return true;
  if (unparsedGeneration(attempt)) return true;
  const status = attempt.requests?.at(-1)?.status;
  const raised = providerErrorOf(attempt.error);
  if (raised?.kind === 'Network' && (['Timeout', 'ConnectionReset'].includes(raised.subkind)
    || raised.code === 'ECONNRESET' || /\b(?:ECONNRESET|connection reset)\b/iu.test(raised.message ?? ''))) return true;
  if (Number.isInteger(status)) return [408, 425, 429].includes(status) || (status >= 500 && status < 600);
  if (raised?.kind === 'Network') return true;
  return raised?.kind === 'Provider' && ['RateLimited', 'ServiceUnavailable'].includes(raised.subkind);
}

/**
 * The error a provider raised: an SDK's own, or for the gateway the engine's
 * record of the provider error behind its public answer (gateway-consumer.mjs),
 * which alone tells a connection that failed from a refusal.
 */
const providerErrorOf = (error) => ['provider_unavailable', 'provider_timeout'].includes(error?.code) ? error.providerError : error;

/**
 * The host refused what its own model generated, not the request: Groq answers
 * 400 with a `failed_generation` when a model's tool call or output does not
 * parse. Its fixed message names that field on every surface.
 */
const unparsedGeneration = (attempt) => attempt.disposition === 'provider-rejection' && attempt.requests?.at(-1)?.status === 400
  && /\bfailed_generation\b/u.test(attempt.error?.message ?? '');

/**
 * A provider failing outright: a 5xx or a connection that failed before any
 * answer. Allow more time before the retry than for a timeout.
 */
export function isOutage(attempt) {
  if (isCapacity(attempt)) return false;
  const status = attempt?.requests?.at(-1)?.status;
  if (attempt?.disposition === 'provider-rejection') return status >= 500 && status < 600;
  const raised = providerErrorOf(attempt?.error);
  return ['sdk-failure', 'network-unavailable'].includes(attempt?.disposition) && !Number.isInteger(status)
    && raised?.kind === 'Network' && raised.subkind !== 'Timeout';
}

/**
 * A provider out of capacity rather than a broken call: a dispatch that passed
 * every harness check and that the provider then refused with 429 (Google's
 * RESOURCE_EXHAUSTED included), or accepted and then failed with an
 * error in its stream. A refused credential is never capacity. A capacity
 * failure that outlasts every retry ends the cell as `capacity`: reported,
 * never a pass, and called again by the next run.
 */
export function isCapacity(attempt) {
  if (attempt?.refused !== true) return false;
  const error = attempt.error ?? {};
  if (error.isCredentialFault === true || error.credentialFault === true || ['Authentication', 'PermissionDenied'].includes(error.subkind)) return false;
  if (attempt.disposition === 'provider-rejection') return attempt.requests?.at(-1)?.status === 429;
  return attempt.disposition === 'response-protocol-failure' && failedInStream(error);
}

function isBillingUnavailable(attempt) {
  if (attempt.refused !== true || attempt.disposition !== 'provider-rejection') return false;
  const status = attempt.requests?.at(-1)?.status;
  const error = attempt.error;
  return (status === 402 || status === 403) && [error?.providerError, error].some(hasInsufficientBalance);
}

/**
 * An error the provider sent in a stream it had answered 200, which carries no
 * status to tell an outage from overload, so it counts as a 503. Each SDK
 * raises it with this fixed message (`event`, or `payload` for Google's and
 * Python's). The gateway answers it in its stream as provider_unavailable, as
 * it answers a stream cut short, so for the gateway the provider error behind
 * that answer decides (gateway-consumer.mjs). A response the client could not
 * read or that ended early is never one: each has its own message.
 */
function failedInStream(error) {
  const raised = providerErrorOf(error);
  return raised?.kind === 'Provider' && / stream: upstream sent an error (?:event|payload)$/u.test(raised.message ?? '');
}

/** The cells a run covers: all of them, or those in a cells file from live-plan.mjs, on the chosen surfaces. */
export function selectJobs(cells, { surfaces = SURFACES, selectedIds } = {}) {
  const jobs = liveJobs(cells, { surfaces });
  if (selectedIds === undefined) return jobs;
  const known = new Set(liveJobs(cells).map((job) => job.id));
  const unknown = [...selectedIds].filter((id) => !known.has(id));
  assert.deepEqual(unknown, [], `selected cells are not in the catalogue: ${unknown.join(', ')}`);
  return jobs.filter((job) => selectedIds.has(job.id));
}

/** One call per provider in turn, so the first calls to start cover every provider. */
export function interleaveByProvider(jobs) {
  const queues = new Map();
  for (const job of jobs) queues.set(job.cell.providerId, [...queues.get(job.cell.providerId) ?? [], job]);
  const ordered = [];
  for (let round = 0; ordered.length < jobs.length; round++) {
    for (const queue of queues.values()) if (round < queue.length) ordered.push(queue[round]);
  }
  return ordered;
}

/** Run at most `limit` calls at once per provider, so a big run never floods one. */
export function providerLimiter(limit = 2) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0, 'the per-provider limit must be a positive integer');
  const queues = new Map();
  return async (providerId, body) => {
    const state = queues.get(providerId) ?? { active: 0, waiting: [] };
    queues.set(providerId, state);
    if (state.active >= limit) await new Promise((resolve) => state.waiting.push(resolve));
    state.active++;
    try { return await body(); }
    finally {
      state.active--;
      state.waiting.shift()?.();
    }
  };
}

/** Lend each concurrent call its own consumer session: a Python or Rust consumer takes one command at a time. */
export function slotPool() {
  const free = [];
  let next = 0;
  return async (body) => {
    const slot = free.pop() ?? next++;
    try { return await body(slot); }
    finally { free.push(slot); }
  };
}

/** One line for a test failure: the disposition first, then what explains it. */
export function describeOutcome(record) {
  if (record.disposition === 'blocked-missing-credential') return `${record.disposition}: set ${record.missingCredentials.join(', ')}`;
  const status = record.attempts?.at(-1)?.requests?.at(-1)?.status ?? record.error?.status;
  const excerpt = record.attempts?.at(-1)?.outputExcerpt;
  const reason = record.disposition === 'provider-unavailable' ? 'insufficient balance' : record.error?.message;
  return [`${record.disposition}:`, status, reason, excerpt === undefined ? undefined : `(answered: ${JSON.stringify(excerpt)})`,
    record.attempts?.length > 1 ? `(after ${record.attempts.length} attempts)` : undefined]
    .filter((part) => part !== undefined).join(' ');
}

/** What a capacity or billing-unavailable cell reports in Vitest `meta` for live-ledger.mjs. */
export function liveOutcome(record) {
  return { liveOutcome: record.disposition, liveReason: describeOutcome(record) };
}

/**
 * Why a cell that passed needed another attempt: an empty answer or a
 * generation its host could not parse. Its Vitest `meta` carries this, and live-ledger.mjs lists it,
 * so a change that makes answers flaky shows even when a retry passes.
 */
export function retriedMiss(record) {
  if (record.disposition !== 'passed') return undefined;
  const missed = record.attempts.find((attempt) => attempt.disposition === 'qualification-failure' || unparsedGeneration(attempt));
  return missed === undefined ? undefined : describeOutcome({ disposition: missed.disposition, error: missed.error, attempts: [missed] });
}

// A retry hint is kept only as a bounded number of ms: never text a provider wrote.
const retryHint = (value) => Number.isFinite(value) && value >= 0 && value <= 3_600_000 ? Math.round(value) : undefined;

const errorFields = (error, secrets) => error === undefined ? undefined : Object.fromEntries(Object.entries({
  kind: error.kind, subkind: error.subkind, code: error.code, status: error.status,
  retryAfterMs: retryHint(error.retryAfterMs), retryHintMs: retryHint(error.retryHintMs),
  isCredentialFault: error.isCredentialFault === true ? true : undefined, credentialFault: error.credentialFault === true ? true : undefined,
  message: typeof error.message === 'string' ? redact(error.message, secrets).slice(0, 500) : undefined,
  // The gateway's own record of the provider error behind its public answer.
  providerError: errorFields(error.providerError, secrets),
}).filter(([, value]) => value !== undefined));

async function gatewayWithDeadline(consumeGateway, command, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`no answer within ${timeoutMs} ms`, 'TimeoutError')), timeoutMs);
  try {
    // The abort settles the call; the race only guards a gateway that ignored it.
    const output = await withTimeout(consumeGateway({ ...command, signal: controller.signal }), timeoutMs + 5_000);
    if (controller.signal.aborted) throw Object.assign(new Error(`no answer within ${timeoutMs} ms`), { liveTimeout: true });
    return output;
  } finally { clearTimeout(timer); }
}

function withTimeout(promise, timeoutMs) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${timeoutMs} ms`), { liveTimeout: true })), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

/**
 * One attempt at an agentic cell (live-agent.mjs): a turn per request until
 * the model answers. Each turn is checked as a cell is, against the
 * deployment that serves it.
 */
async function attemptAgent(job, context) {
  const { surface, cell } = job;
  const { authority, credentials, environment, timeoutMs, maxOutputTokens, consume, consumeGateway } = context;
  const secrets = Object.values(credentials).filter((value) => typeof value === 'string' && value.length > 0);
  const dialect = clientDialectOf(cell);
  const values = agentValues(context.recorded === undefined ? undefined : job.id);
  const fixtures = context.recorded?.(job);
  // A handoff needs signed thinking, and a model that thinks only to a manual budget
  // needs a maximum above the smallest budget (1024), so a handoff states at least 2048.
  const stated = cell.scenario === 'handoff' ? Math.max(maxOutputTokens, HANDOFF_MIN_OUTPUT_TOKENS) : maxOutputTokens;
  const max = Math.min(stated, cell.limits?.maxOutputTokens ?? stated);
  const attempt = { startedAt: new Date().toISOString(), requests: [], turns: 0 };
  const started = performance.now();
  const called = new Set();
  // The calls one turn may make: one on the first, and on a follow-up as many as its Group retries a deployment in place.
  const inPlace = followUpAttempts(authority, cell);
  let transcript = agentTranscript(dialect, agentPrompt(cell, context.attempt ?? 0));
  let requests = [];
  let checking = false;
  // A handoff's signatures so far: each later host must receive them all.
  const signedBefore = [];
  try {
    for (let index = 0; ; index++) {
      if (index >= agentMaxTurns(cell)) assert.fail(`the model did not answer within ${agentMaxTurns(cell)} turns`);
      const served = turnCell(cell, index);
      const command = { authority, credentials, operation: nativeOperation(cell, 'create'), input: agentRequest(cell, dialect, transcript, max), timeoutMs,
        ...(served.pin === undefined ? {} : { providers: served.pin.providers }),
        // A turn's recorded answer, or the answers of a turn that retried in place.
        ...(fixtures === undefined ? { live: true } : { live: false, fixtures: fixtures.slice(index, index + 1).flat() }) };
      checking = false;
      const output = surface === 'gateway' ? await gatewayWithDeadline(consumeGateway, command, timeoutMs) : await consume(surface, command, environment);
      const sent = output.requests ?? [];
      requests = dispatchesOf(served, sent);
      attempt.turns = index + 1;
      attempt.requests.push(...sent.map((request) => ({ url: redact(request.url, secrets), status: request.status, requestId: request.requestId,
        ...(retryHint(request.retryHintMs) === undefined ? {} : { retryHintMs: retryHint(request.retryHintMs) }) })));
      try {
        assertLiveDispatch(served, requests, index === 0 ? 1 : inPlace, false, credentials);
        assertRetriedInPlace(requests);
      } catch (error) { throw Object.assign(error, { dispatchMiss: true }); }
      if (!output.ok) {
        // The calls before the turn's last were refusals its Group retries in place (checked above), so its last decides.
        attempt.disposition = output.harnessError === true ? 'harness-error' : classifyLiveFailure(output.error, requests.slice(-1));
        attempt.error = errorFields(output.error, secrets);
        attempt.refused = output.harnessError !== true && (surface === 'gateway' || output.error?.kind === 'Provider');
        break;
      }
      checking = true;
      assert.ok(requests.length >= 1, 'expected an upstream call per turn');
      if (surface === 'gateway') assert.equal(output.servedDeployment, served.deploymentId, 'the gateway must report the selected deployment');
      if (served.pin !== undefined) {
        const providers = surface === 'gateway' ? [output.servedProvider] : (output.served ?? []).map((entry) => entry.provider);
        assert.deepEqual(providers, [served.providerId], 'the pinned provider must serve the turn and say so once');
      }
      if (cell.scenario === 'handoff' && signedBefore.length > 0) {
        // The host this turn went to received every earlier host's signed thinking, as it was signed.
        const forwarded = (requests.at(-1).body?.messages ?? []).filter((message) => message.role === 'assistant').flatMap((message) => Array.isArray(message.content) ? message.content : [])
          .filter((block) => block.type === 'thinking' && typeof block.signature === 'string').map((block) => block.signature);
        for (const signature of signedBefore) assert.ok(forwarded.includes(signature), `turn ${index + 1} must forward the earlier signed thinking to ${served.providerId}`);
      }
      const turn = agentTurn(dialect, output.result, values);
      checkAgentTurn(cell, turn, index, called);
      if (cell.scenario === 'handoff' && turn.calls.length > 0) signedBefore.push(...(output.result?.content ?? []).filter((block) => block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '').map((block) => block.signature));
      if (turn.calls.length > 0) { transcript = [...transcript, ...turn.append]; continue; }
      attempt.outputTextLength = turn.text.length;
      attempt.outputExcerpt = redact(turn.text, secrets).slice(0, 120);
      attempt.emptyAnswer = turn.text.trim() === '';
      assert.deepEqual([...called].sort(), [...agentKeys(cell)].sort(), 'the model must look up every key before answering');
      if (cell.scenario === 'handoff') assert.ok(signedBefore.length > 0, 'a host before the last must sign its thinking, so a later host receives it');
      assert.ok(agentAnswered(cell, values, turn.text), 'the answer must carry the values the tool returned');
      attempt.disposition = 'passed';
      break;
    }
  } catch (error) {
    // A turn that went elsewhere than its deployment, past its dispatch bound, or on after a refusal its Group
    // does not retry in place is the engine's fault, whatever the provider answered: a hard failure. Any other
    // turn is judged by its last call, since those before it were refusals its Group retries in place.
    attempt.disposition = error.liveTimeout ? 'timeout' : error.dispatchMiss ? 'qualification-failure'
      : classifyLiveFailure(error, requests.slice(-1), { successfulInvocation: checking });
    attempt.error = errorFields({ kind: error.kind ?? error.name, message: error.message }, secrets);
  }
  attempt.seconds = Math.round(performance.now() - started) / 1000;
  return attempt;
}

async function attemptCell(job, context) {
  if (job.operation === 'agent') return attemptAgent(job, context);
  const { surface, operation, cell } = job;
  const { authority, credentials, environment, timeoutMs, maxOutputTokens, consume, consumeGateway } = context;
  const secrets = Object.values(credentials).filter((value) => typeof value === 'string' && value.length > 0);
  const streamed = operation === 'stream';
  // `recorded` replays answers in place of providers (--replay and the tests).
  // A pinned cell calls its Group's address, pinned to the cell's provider: the SDKs take the
  // providers option, the gateway the x-tokedex-provider header (gateway-consumer.mjs).
  const command = { authority, credentials, operation: nativeOperation(cell, operation), input: nativeRequest(cell, operation, maxOutputTokens), timeoutMs,
    ...(cell.pin === undefined ? {} : { providers: cell.pin.providers }),
    // An ordered cell in the caller's order: the SDKs take the providerOrder option, the gateway the x-tokedex-provider-order header.
    ...(cell.order?.providers === undefined ? {} : { providerOrder: cell.order.providers }),
    ...(context.recorded === undefined ? { live: true } : { live: false, fixtures: context.recorded(job) }) };
  const attempt = { startedAt: new Date().toISOString() };
  const started = performance.now();
  let output;
  let checking = false;
  try {
    // The gateway has no deadline of its own here; the SDK consumers do. Its
    // deadline aborts the request, which cancels the upstream call, so a
    // retry never overlaps an attempt still running.
    output = surface === 'gateway' ? await gatewayWithDeadline(consumeGateway, command, timeoutMs) : await consume(surface, command, environment);
    const sent = output.requests ?? [];
    const requests = dispatchesOf(cell, sent);
    attempt.requests = sent.map((request) => ({ url: redact(request.url, secrets), status: request.status, requestId: request.requestId,
      ...(retryHint(request.retryHintMs) === undefined ? {} : { retryHintMs: retryHint(request.retryHintMs) }) }));
    if (cell.order === undefined) assertLiveDispatch(cell, requests, 1, streamed, credentials);
    else {
      // Only the first call is checked: it must reach the first member in the cell's order. A first
      // turn may fail over after it, which the Group's visit budget bounds.
      try { assertLiveDispatch(cell, requests.slice(0, 1), 1, streamed, credentials); }
      catch (error) { throw Object.assign(error, { orderMiss: true }); }
    }
    if (!output.ok && output.harnessError === true) {
      attempt.disposition = 'harness-error';
      attempt.error = errorFields(output.error, secrets);
    } else if (cell.order !== undefined && requests.length > 1) {
      // The first member failed and the call moved on: judged by that first call alone, never a pass,
      // so a first member out of capacity ends the cell as capacity even when the next one answered.
      const head = requests[0];
      attempt.requests = attempt.requests.slice(0, sent.indexOf(head) + 1);
      attempt.failedOver = requests.length - 1;
      if (Number.isInteger(head.status)) {
        attempt.disposition = classifyLiveFailure(undefined, [head]);
        // A later answer can hide the first provider's billing refusal. Use
        // evidence from the first route only, without recording its error body.
        const billing = (head.status === 402 || head.status === 403) && (
          output.firstProviderBillingUnavailable === true
          || output.lifecycle?.some((event) => event.stage === 'error' && event.routeIndex === 0 && hasInsufficientBalance(event.error))
        );
        attempt.error = errorFields({ kind: 'Provider', status: head.status,
          ...(billing ? { code: 'insufficient_balance' } : {}),
          message: `the first member in the order answered ${head.status}, and the call moved to another`,
        }, secrets);
        attempt.refused = true;
      } else {
        // A live call records the status of any answer. A call without one gets an outage retry.
        attempt.disposition = 'network-unavailable';
        attempt.error = errorFields({ kind: 'Network', message: 'the first member in the order could not be reached, and the call moved to another' }, secrets);
      }
    } else if (!output.ok) {
      attempt.disposition = classifyLiveFailure(output.error, requests);
      attempt.error = errorFields(output.error, secrets);
      // The provider's own refusal of a dispatch the checks above accepted, as the
      // gateway answered it or as an SDK raised it: only this can be capacity.
      attempt.refused = surface === 'gateway' || output.error?.kind === 'Provider';
    } else {
      checking = true;
      assert.equal(requests.length, 1, 'expected exactly one upstream call');
      if (surface === 'gateway') assert.equal(output.servedDeployment, cell.deploymentId, 'the gateway must report the selected deployment');
      if (cell.pin !== undefined || cell.order !== undefined) {
        // The provider the call was pinned to, or the first in its order, served it, and said so: in the response header, or to onServed.
        const served = surface === 'gateway' ? [output.servedProvider] : (output.served ?? []).map((entry) => entry.provider);
        assert.deepEqual(served, [cell.providerId], `the ${cell.pin === undefined ? 'first provider in the order' : 'pinned provider'} must serve the call and say so once`);
      }
      const reply = replyOutcome(clientDialectOf(cell), streamed, output.result);
      attempt.outputTextLength = reply.text.length;
      // Model output, not a secret: what a wrong answer said.
      attempt.outputExcerpt = redact(reply.text, secrets).slice(0, 120);
      assert.equal(reply.terminals, 1, 'the response must finish exactly once');
      // A stream that drops its usage would be billed as free.
      if (streamed) {
        const usage = usageOutcome(clientDialectOf(cell), true, output.result);
        if (usage.usageAfterFinish !== undefined) attempt.usageAfterFinish = usage.usageAfterFinish;
        assert.ok(usage.usage, 'the stream must report its token usage');
      }
      attempt.emptyAnswer = reply.text.trim() === '';
      assert.ok(answersPrompt(reply.text), 'the model did not answer 4');
      attempt.disposition = 'passed';
    }
  } catch (error) {
    // A first call to any member but the first in the order is the bug an ordered cell exists to catch: a hard failure.
    attempt.disposition = error.liveTimeout ? 'timeout' : error.orderMiss ? 'qualification-failure'
      : classifyLiveFailure(error, dispatchesOf(cell, output?.requests ?? []), { successfulInvocation: checking });
    attempt.error = errorFields({ kind: error.kind ?? error.name, message: error.message }, secrets);
  }
  attempt.seconds = Math.round(performance.now() - started) / 1000;
  return attempt;
}

/**
 * The native calls one follow-up turn of an agentic cell may make: the
 * `followUpRetry.attemptsPerDeployment` of the Group it calls, or 1 where the
 * Group's strategy never retries in place.
 */
export function followUpAttempts(authority, cell) {
  const group = authority.deploymentGroups.find((candidate) => cell.pin === undefined
    ? candidate.publicModelId === cell.alias && candidate.clientDialectId === clientDialectOf(cell) : candidate.groupId === cell.pin.groupId);
  return group?.routingStrategy?.followUpRetry?.attemptsPerDeployment ?? 1;
}

/**
 * A turn's calls before its last were each refused as a retry in place allows:
 * a rate limit, an outage or a timeout. A replayed call records no status.
 */
export function assertRetriedInPlace(requests) {
  for (const { status } of requests.slice(0, -1)) {
    if (!Number.isInteger(status)) continue;
    assert.ok([408, 425, 429].includes(status) || status >= 500, `a turn called its deployment again after a ${status}, which is not retried in place`);
  }
}

/**
 * How long the provider asked to wait, in ms, or 0: the SDK's `retryAfterMs`,
 * or what the consumer read from the response's Retry-After header or Google's
 * RetryInfo (consumer-runner.mjs `retryAfterMs` and `retryInfoMs`), whichever
 * is longest.
 */
export function retryHintMs(attempt) {
  const hints = [attempt?.error?.retryAfterMs, attempt?.error?.retryHintMs, attempt?.requests?.at(-1)?.retryHintMs].map(retryHint).filter((hint) => hint !== undefined);
  return hints.length === 0 ? 0 : Math.max(...hints);
}

/** Waits before the three capacity retries, at the default base; each is jittered ±20%. */
export const CAPACITY_WAITS_MS = [10_000, 30_000, 60_000];

/**
 * The pause before retrying a transient failure. Capacity and outages start
 * at 10 s, jittered so parallel surface jobs don't retry in
 * step, or as long as the provider asked, at most two minutes. Anything else
 * transient waits 5 s, then 15 s, or the provider's ask, at most a minute.
 * `baseMs` scales both (0 in replay).
 */
export function retryDelay(attempt, index, baseMs = 5_000, { random = Math.random } = {}) {
  const hint = retryHintMs(attempt);
  if (isCapacity(attempt) || isOutage(attempt)) {
    const wait = CAPACITY_WAITS_MS[Math.min(index, CAPACITY_WAITS_MS.length) - 1] * (baseMs / 5_000) * (0.8 + 0.4 * random());
    return Math.round(Math.min(120_000, Math.max(wait, hint)));
  }
  return Math.min(60_000, Math.max(baseMs * 3 ** (index - 1), hint));
}

/**
 * Stop when a package or consumer the run started with has changed (rebuilt
 * mid-run), so no result is credited to a build it didn't use. The same
 * packages checkpointLiveInvocation compares: the TypeScript build for it and
 * the gateway; the Python or Rust package and the catalogue for those.
 */
export async function assertPackagesUnchanged(initial, surface, environment, provenance = packageProvenance) {
  const language = surface === 'gateway' ? 'typescript' : surface;
  const names = language === 'typescript' ? ['typescript'] : [language, 'catalogue'];
  const current = await provenance([language], environment, 'sdk');
  const changed = names.filter((name) => JSON.stringify(current[name]) !== JSON.stringify(initial?.[name]));
  if (changed.length > 0) throw Object.assign(new Error(`stopped: the ${changed.join(', ')} package changed during the run`), { packagesChanged: changed });
}

/**
 * Run a cell with one extra attempt for transient failures by default.
 * Keep the separate `capacityRetries` budget for rate limits and stream errors.
 */
export async function runLiveCell(job, context) {
  const { surface, operation, cell } = job;
  const record = { id: job.id, surface, operation, deploymentId: cell.deploymentId, providerId: cell.providerId, dialect: cell.dialect,
    ...(cell.clientDialect === undefined ? {} : { clientDialect: cell.clientDialect }) };
  const missing = missingCredentials(cell, context.credentials);
  if (missing.length > 0) return { ...record, disposition: 'blocked-missing-credential', missingCredentials: missing, attempts: [] };
  if (context.packages !== undefined) {
    try { await assertPackagesUnchanged(context.packages, surface, context.environment, context.provenance); }
    catch (error) { return { ...record, disposition: 'interrupted', error: { message: error.message }, attempts: [] }; }
  }
  const attempts = [];
  for (let index = 0; ; index++) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay(attempts.at(-1), index, context.retryDelayMs)));
    attempts.push(await attemptCell(job, { ...context, attempt: index }));
    const latest = attempts.at(-1);
    const capacity = isCapacity(latest);
    const budget = capacity ? context.capacityRetries ?? 3 : context.retries ?? 1;
    if (!(capacity || isTransient(latest)) || index >= budget) break;
  }
  const last = attempts.at(-1);
  const disposition = isBillingUnavailable(last) ? 'provider-unavailable' : isCapacity(last) ? 'capacity' : last.disposition;
  return { ...record, disposition, ...(last.error === undefined ? {} : { error: last.error }), attempts };
}
