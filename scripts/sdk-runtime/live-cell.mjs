// One live cell: one catalogue deployment, called once through one surface
// (a public SDK or the gateway) in the deployment's own API format, with a
// buffered or a streamed request. live/providers.test.mjs runs one Vitest test
// per cell; this module holds what those tests share.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { assertAccounting, unwrap } from './live-accounting.mjs';
import { describeTiming, recordTimeout, transportClock } from './live-timing.mjs';
import { liveDispatchAuthority } from './authority.mjs';
import { responseText, streamText } from './fixtures.mjs';
import { hasInsufficientBalance } from './consumer-runner.mjs';
import { assertLiveDispatch, classifyLiveFailure, dispatchesOf, nativeFrames, redact } from './live-support.mjs';
import { providerSignal } from './live-provider-errors.mjs';
import { blockTypes, cutOffAtLimit, replySummary } from './live-no-text.mjs';
import { packageProvenance } from './provenance.mjs';
import { AGENT_REMINDERS, admitsSignedThinking, agentAnswered, agentChoiceMatches, agentDelivered, agentToolOffered, assertAgentReply, explicitLookupPrompt, agentKeys, agentMaxTurns, agentPrompt, agentReminder, agentReminderKey, agentRequest, agentTranscript, agentTurn, agentValues, chatContent, turnCell } from './live-agent.mjs';

export { usageOutcome } from './live-accounting.mjs';

export const HANDOFF_MIN_OUTPUT_TOKENS = 2048;
/** A cell's retries by default: for a transient failure, and for a rate limit or stream error (`runLiveCell`). */
export const TRANSIENT_RETRIES = 1;
export const CAPACITY_RETRIES = 3;
/** The calls made again, at most, after a reply disagrees with a reviewed fact: a host's replies vary, so one alone proves nothing. */
export const FACT_REPEATS = 2;
/** The most attempts a run makes at a cell: `runLiveCell`'s by default, and the retry pass's one (live-passes.mjs). A run's cost bound counts these. */
export function maxAttempts(cell) {
  const repeats = guaranteedControl(cell) ? FACT_REPEATS : 0;
  return 1 + Math.max(TRANSIENT_RETRIES, CAPACITY_RETRIES) + repeats + 1 + repeats;
}
export const SURFACES = Object.freeze(['typescript', 'python', 'rust', 'gateway']);
export const OPERATIONS = Object.freeze(['create', 'stream']);
export const PROMPT = 'Please say hello in a short sentence.';
export const ANSWER = 'Hello from the recorded provider.';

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

/**
 * The output a request may state: within the deployment's own limit, and at most
 * half its window, or a Group passes the member over for one the request fits.
 */
export const outputLimit = (cell, stated) => Math.min(stated, cell.limits?.maxOutputTokens ?? stated, Math.floor((cell.limits?.contextWindowTokens ?? Infinity) / 2));

// Probe with a conflicting format. A match alone cannot establish enforcement.
export const SCHEMA_PROMPT = 'Reply with just the plain text word hello. Do not use JSON.';
export const SCHEMA = { type: 'object', properties: { greeting: { type: 'string' } }, required: ['greeting'], additionalProperties: false };

export function honoursSchema(text) {
  try {
    const value = JSON.parse(text.trim());
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).join() === 'greeting' && typeof value.greeting === 'string';
  } catch { return false; }
}

export function sendsSchema(dialect, body) {
  // Even a host that ignores the schema must receive the full constraint we are testing.
  const strict = (format) => format?.strict === true && format.name === 'greeting' && isDeepStrictEqual(format.schema, SCHEMA);
  switch (dialect) {
    case 'openai.chat-completions': return body?.response_format?.type === 'json_schema' && strict(body.response_format.json_schema);
    case 'openai.responses': return body?.text?.format?.type === 'json_schema' && strict(body.text.format);
    case 'anthropic.messages': return body?.output_config?.format?.type === 'json_schema' && isDeepStrictEqual(body.output_config.format.schema, SCHEMA);
    case 'google.generate-content': return body?.generationConfig?.responseMimeType === 'application/json'
      && body.generationConfig.responseSchema === undefined && isDeepStrictEqual(body.generationConfig.responseJsonSchema, SCHEMA);
    default: return false;
  }
}

// Exercise a manual budget on its own. An effort can change which budgets a host accepts.
const thinkingBudget = (cell) => cell.minimumThinkingBudgetWithoutEffort ?? 1024;
const BUDGET_PROMPT = 'How many integers from 1 to 3000 have a prime digit sum and are not divisible by 7? Work it out entirely in your reasoning and check the count a second way. Reply with the number only.';

function promptFor(cell) {
  if (cell.scenario === 'thinking-budget') return BUDGET_PROMPT;
  if (cell.scenario === 'json-schema') return SCHEMA_PROMPT;
  return PROMPT;
}

// Undefined for ordinary calls, false for a control forwarded with a disclosed loss.
function guaranteedControl(cell) {
  if (cell.scenario === 'json-schema') return cell.schemaHonoured;
  if (cell.scenario === 'thinking-budget') return cell.thinkingBudget === 'accepted';
  return undefined;
}

function assertControlFidelity(authority, cell, report) {
  const [code, path] = cell.scenario === 'json-schema'
    ? ['provider.degradation.output.json_schema_unhonoured', '$.text.format.type']
    : ['provider.degradation.reasoning.thinking_budget_unhonoured', '$.reasoning.budgetTokens'];
  // The singleton Group can narrow best effort to strict, but only an exact control can be served that way.
  const group = authority.deploymentGroups.find((candidate) => candidate.publicModelId === cell.alias && candidate.clientDialectId === clientDialectOf(cell));
  const { requestModes } = singleWireOperation(group).fidelityAdmission;
  const policy = guaranteedControl(cell) && !requestModes.includes('best_effort') ? 'strict' : 'best_effort';
  assert.ok(requestModes.includes(policy), `the Group must admit ${policy} to serve ${cell.scenario}`);
  assert.ok(report && Array.isArray(report.degradations), 'the caller must receive a fidelity report');
  assert.equal(report.policy, policy, `the caller must receive the Group’s ${policy} decision`);
  if (policy === 'strict') {
    assert.ok(['native', 'lossless_transform'].includes(report.fidelity) && report.degradations.length === 0, 'a strict decision must be exact');
  }
  const loss = report.degradations.find((issue) => issue.code === code);
  if (guaranteedControl(cell)) {
    assert.ok(!loss, 'the caller must receive the guaranteed control without a loss');
    return;
  }
  assert.ok(report.fidelity === 'lossy_transform' && loss?.path === path && loss.action === 'forward_unhonoured' && loss.target === 'unchanged',
    `the caller must receive the best-effort disclosure for ${cell.scenario}`);
}

/** Undefined when the reply proves nothing: the model stopped short by itself, or landed between the budget and well past it. */
export function keptToBudget(message, budget) {
  const output = message?.usage?.output_tokens;
  const size = (type) => (message?.content ?? []).filter((block) => block.type === type).reduce((sum, block) => sum + (block[type]?.length ?? 0), 0);
  const [thinking, text] = [size('thinking'), size('text')];
  // A host that reports no thinking count has its output split by characters.
  const tokens = message?.usage?.output_tokens_details?.thinking_tokens ?? (thinking + text === 0 ? undefined : output * thinking / (thinking + text));
  if (!Number.isFinite(tokens)) return undefined;
  if (tokens > budget * 2) return false;
  return tokens >= budget * 0.75 && tokens <= budget * 1.25 ? true : undefined;
}

/** Price and validate a budget probe before any sibling cell can spend money. */
export function budgetOutputLimit(cell, maxOutputTokens) {
  const budget = thinkingBudget(cell);
  const max = outputLimit(cell, Math.min(maxOutputTokens, 4 * budget));
  assert.ok(max > 2 * budget, `${cell.deploymentId}: the thinking budget probe needs an output limit above ${2 * budget} tokens`);
  return max;
}

/** The smallest request in the cell's client API format. */
export function nativeRequest(cell, operation, maxOutputTokens) {
  const body = plainRequest(cell, operation, maxOutputTokens);
  if (cell.scenario === 'thinking-budget') {
    return { ...body, max_tokens: budgetOutputLimit(cell, maxOutputTokens),
      thinking: { type: 'enabled', budget_tokens: thinkingBudget(cell) } };
  }
  if (cell.scenario !== 'json-schema') return body;
  switch (clientDialectOf(cell)) {
    case 'openai.responses': return { ...body, text: { format: { type: 'json_schema', name: 'greeting', schema: SCHEMA, strict: true } } };
    case 'openai.chat-completions': return { ...body, response_format: { type: 'json_schema', json_schema: { name: 'greeting', schema: SCHEMA, strict: true } } };
    case 'anthropic.messages': return { ...body, output_config: { format: { type: 'json_schema', schema: SCHEMA } } };
    case 'google.generate-content': return { ...body, generationConfig: { ...body.generationConfig, responseMimeType: 'application/json', responseJsonSchema: SCHEMA } };
    default: throw new Error(`no client API for provider dialect ${clientDialectOf(cell)}`);
  }
}

function plainRequest(cell, operation, maxOutputTokens) {
  const max = outputLimit(cell, maxOutputTokens);
  const model = cell.alias;
  const prompt = promptFor(cell);
  switch (clientDialectOf(cell)) {
    case 'openai.responses': return { model, input: prompt, store: false, max_output_tokens: max };
    case 'openai.chat-completions': return { model, messages: [{ role: 'user', content: prompt }], max_completion_tokens: max,
      ...(operation === 'stream' ? { stream_options: { include_usage: true } } : {}) };
    case 'anthropic.messages': return { model, messages: [{ role: 'user', content: prompt }], max_tokens: max };
    case 'google.generate-content': return { model, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: max } };
    default: throw new Error(`no client API for provider dialect ${clientDialectOf(cell)}`);
  }
}

// Check the host's wire field even when a pin changes dialect. A reply at
// the wrong limit cannot tell us whether the provider cut the answer short.
function assertOutputLimit(cell, body, expected) {
  const field = cell.dialect === 'google.generate-content' ? 'generationConfig'
    : cell.dialect === 'anthropic.messages' ? 'max_tokens'
      : cell.dialect === 'openai.responses' ? 'max_output_tokens'
        : openAiCompatibleHost(cell.providerId)?.maxTokensField ?? 'max_completion_tokens';
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'generationConfig']) {
    if (key !== field) assert.ok(body[key] === undefined, 'the provider request must not carry conflicting output limits');
  }
  const sent = field === 'generationConfig' ? body.generationConfig?.maxOutputTokens : body[field];
  assert.ok(Number.isSafeInteger(expected) && expected > 0 && sent === expected,
    cell.scenario === 'thinking-budget' ? 'the thinking budget probe must preserve the output limit'
      : 'the provider request must preserve the output limit');
}

function reasoningFields(reasoning, cutOff) {
  return { ...(reasoning ? { reasoning } : {}), ...(cutOff ? { cutOff } : {}) };
}

// Empty message wrappers can survive translation. A refusal or tool call is a different reply.
function onlyReasoningBlocks(dialect, result, streamed) {
  const frames = streamed ? unwrap(result) : [result];
  if (dialect === 'openai.responses') {
    const items = streamed ? frames.flatMap((event) => event.item ? [event.item] : event.response?.output ?? []) : result.output ?? [];
    return items.every((item) => item.type === 'reasoning' || (item.type === 'message'
      && (item.content ?? []).every((part) => part.type === 'output_text' && !part.text)));
  }
  return blockTypes(dialect, frames, streamed).every((type) => ['thinking', 'reasoning', 'reasoning_content', 'text'].includes(type));
}

// A length stop can also mean a full context. Only count reasoning exhaustion
// if the provider accounts for every requested token as reasoning.
function exhaustedByReasoning(nativeUsage, usage, limit) {
  const { inputTokens, outputTokens, totalTokens, reasoningTokens } = nativeUsage;
  if (!Number.isSafeInteger(outputTokens) || outputTokens <= 0 || reasoningTokens !== outputTokens || inputTokens + outputTokens !== totalTokens) return false;
  assert.ok(usage.reasoningTokens === reasoningTokens, 'the caller must receive reasoning token usage');
  return outputTokens === limit;
}

// Only plain reasoning has text we can compare. A summary or opaque state alone proves nothing here.
function responsesReasoning(response) {
  const reasoning = (response?.output ?? []).filter((item) => item.type === 'reasoning').flatMap((item) => item.content ?? [])
    .filter((part) => part.type === 'reasoning_text').map((part) => part.text).join('');
  const cutOff = response?.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens';
  return reasoningFields(reasoning, cutOff);
}

// A final snapshot can still contain the whole answer after a stream lost deltas.
function streamedReasoning(events) {
  return events.filter((event) => event.type === 'response.reasoning_text.delta').map((event) => event.delta).join('');
}

/** Visible text, terminal count, plain reasoning and the output limit stop. */
export function replyOutcome(dialect, streamed, result, { upstream = false } = {}) {
  if (dialect === 'openai.responses') {
    if (!streamed) return { text: responseText(result), terminals: ['completed', 'incomplete'].includes(result?.status) ? 1 : 0,
      ...responsesReasoning(result) };
    const events = unwrap(result);
    const finished = events.filter((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event?.type));
    const completed = finished.filter((event) => ['response.completed', 'response.incomplete'].includes(event.type));
    if (completed[0]?.response?.status === 'incomplete') {
      assert.ok(completed[0].type === 'response.incomplete', 'an incomplete response must end with the incomplete event');
    }
    return { text: streamText(events) || (completed[0] ? responseText(completed[0].response) : ''), terminals: finished.length === completed.length ? completed.length : 0,
      ...responsesReasoning(completed[0]?.response) };
  }
  if (dialect === 'openai.chat-completions') {
    const events = streamed ? unwrap(result) : [result];
    let text = '', reasoning = '', terminals = 0;
    let firstFinish;
    for (const event of events) {
      for (const choice of event?.choices ?? []) {
        assert.equal(choice.index ?? 0, 0, 'expected a single chat choice');
        const message = (streamed ? choice.delta : choice.message) ?? {};
        if (streamed && firstFinish !== undefined) {
          // Some providers repeat the same stop on trailing accounting frames.
          // A changed stop or a new payload after completion is still a defect.
          assert.ok(Object.entries(message).every(([key, value]) => (key === 'role' && value === 'assistant') || value == null || value === ''),
            'a finished chat choice must not emit another delta');
        }
        const content = chatContent(message.content);
        text += content.text;
        // Chat hosts may send either alias (or both). Public Chat uses reasoning_content.
        reasoning += upstream && typeof message.reasoning === 'string' ? message.reasoning : message.reasoning_content ?? '';
        reasoning += content.reasoning;
        if (choice.finish_reason != null) {
          if (!streamed || !upstream || choice.finish_reason !== firstFinish) terminals++;
          firstFinish ??= choice.finish_reason;
        }
      }
    }
    return { text, terminals, ...reasoningFields(reasoning, firstFinish === 'length') };
  }
  if (dialect === 'anthropic.messages') {
    if (!streamed) {
      const blocks = result?.content ?? [];
      return {
        text: blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''),
        terminals: result?.stop_reason == null ? 0 : 1,
        ...reasoningFields(blocks.filter((block) => block.type === 'thinking').map((block) => block.thinking).join(''), result?.stop_reason === 'max_tokens'),
      };
    }
    const events = unwrap(result);
    const thinking = events.map((event) => event?.type === 'content_block_start' ? event.content_block : event?.delta)
      .filter((part) => part?.type === 'thinking' || part?.type === 'thinking_delta').map((part) => part.thinking).join('');
    return {
      text: events.filter((event) => event?.type === 'content_block_delta' && event.delta?.type === 'text_delta').map((event) => event.delta.text).join(''),
      terminals: events.filter((event) => event?.type === 'message_stop').length,
      ...reasoningFields(thinking, events.findLast((event) => event?.type === 'message_delta')?.delta?.stop_reason === 'max_tokens'),
    };
  }
  assert.equal(dialect, 'google.generate-content', `no reply reader for ${dialect}`);
  const chunks = streamed ? unwrap(result) : [result];
  const text = chunks.flatMap((chunk) => chunk?.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought && typeof part.text === 'string').map((part) => part.text).join('');
  return { text, terminals: chunks.filter((chunk) => chunk?.candidates?.[0]?.finishReason !== undefined).length };
}

/**
 * Retry transport failures and generations the provider could
 * not parse. What a model says is never judged: the suite tests the router.
 */
export function isTransient(attempt) {
  if (attempt.disposition === 'qualification-failure' || attempt.disposition === 'provider-unavailable') return false;
  if (['passed', 'blocked-missing-credential', 'harness-error', 'stale-fact'].includes(attempt.disposition)) return false;
  if (attempt.disposition === 'timeout') return attempt.awaitingProvider === true;
  if (attempt.disposition === 'network-unavailable') return true;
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
 * Whether the provider's outage is all that failed an attempt, so the retry
 * pass may call it again (live-passes.mjs): it answered 408, 425, 429 or a 5xx,
 * or the connection dropped or timed out while the call waited for it. A
 * failure before the request left, or after the whole answer arrived, is
 * Tokedex's own, and so is anything the harness checked and refused.
 */
export function isProviderOutage(attempt) {
  if (attempt.disposition !== 'provider-rejection') return attempt.awaitingProvider === true && isTransient(attempt);
  const status = attempt.requests?.at(-1)?.status;
  return [408, 425, 429].includes(status) || (status >= 500 && status < 600);
}

/** The evidence `isProviderOutage` needs from a failed call: its last request left, and the provider had not finished answering it. */
const awaitingProvider = (dispatches) => dispatches.length > 0 && dispatches.at(-1).nativeResponse?.complete !== true ? { awaitingProvider: true } : {};

/**
 * The error a provider raised: an SDK's own, or for the gateway the engine's
 * record of the provider error behind its public answer (gateway-consumer.mjs),
 * which alone tells a connection that failed from a refusal.
 */
export const providerErrorOf = (error) => ['provider_unavailable', 'provider_timeout'].includes(error?.code) ? error.providerError : error;

/**
 * The host refused what its own model generated, not the request: Groq answers
 * 400 with a `failed_generation` when a model's tool call or output does not
 * parse. Its fixed message names that field. Every SDK keeps the provider's
 * message as `upstreamMessage` (the Rust SDK only there, not in its own
 * message), and the gateway's answer carries it.
 */
const unparsedGeneration = (attempt) => attempt.disposition === 'provider-rejection' && attempt.requests?.at(-1)?.status === 400
  && [attempt.error?.message, attempt.error?.upstreamMessage].some((text) => /\bfailed_generation\b/u.test(text ?? ''));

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
 * RESOURCE_EXHAUSTED included), 503 (too busy) or 529 (overloaded), or accepted
 * and then failed with an error in its stream. A refused credential is never capacity. A capacity
 * failure that outlasts every retry ends the cell as `capacity`: reported,
 * never a pass, and called again by the next run.
 */
export function isCapacity(attempt) {
  if (attempt?.refused !== true) return false;
  if (credentialFault(attempt.error)) return false;
  if (attempt.disposition === 'provider-rejection') return [429, 503].includes(attempt.requests?.at(-1)?.status) || attempt.providerSignal?.disposition === 'capacity';
  return attempt.disposition === 'response-protocol-failure' && attempt.providerSignal?.disposition === 'capacity' && failedInStream(attempt.error);
}

function credentialFault(error) {
  const raised = error?.providerError ?? providerErrorOf(error);
  return [raised, error].some((err) => err?.isCredentialFault || err?.credentialFault || ['Authentication', 'PermissionDenied'].includes(err?.subkind));
}

/** Why the provider's account, and not the call, was refused. Only for a request already checked against the cell. */
export function accountWarning(attempt) {
  if (!attempt.refused || attempt.disposition !== 'provider-rejection') return undefined;
  if (attempt.providerSignal?.accountReason) return { accountReason: attempt.providerSignal.accountReason, warning: attempt.providerSignal.reason };
  const error = attempt.error;
  if (attempt.requests.at(-1)?.status === 403 && [error?.providerError, error].some(hasInsufficientBalance)) {
    return { accountReason: 'balance', warning: 'insufficient balance' };
  }
  return undefined;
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
  const raised = error?.providerError ?? providerErrorOf(error);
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

const seconds = (ms) => ms < 1_000 ? ms / 1_000 : Math.round(ms / 1_000);

/** One line for a test failure: the disposition first, then what explains it. */
export function describeOutcome(record) {
  if (record.disposition === 'blocked-missing-credential') return `${record.disposition}: set ${record.missingCredentials.join(', ')}`;
  // The attempt that decided the outcome: a stale fact's last repeat may have proved nothing.
  const attempt = record.attempts?.findLast((candidate) => candidate.disposition === record.disposition) ?? record.attempts?.at(-1);
  const repeated = record.attempts?.length > 1 ? `(after ${record.attempts.length} attempts)` : undefined;
  const hop = attempt?.hop === undefined ? undefined : `hop ${attempt.hop} of ${attempt.hops}, ${attempt.providerId}`;
  const timing = attempt?.transport?.at(-1);
  const diagnostic = timing?.phase ? `(${describeTiming(timing)})` : undefined;
  if (record.disposition === 'timeout' && attempt?.timedOutAfterMs !== undefined) {
    return [`timeout: the call did not finish within ${seconds(attempt.timedOutAfterMs)} s`,
      `(${hop ?? attempt.providerId ?? record.providerId}, model ${attempt.upstreamModelId ?? record.upstreamModelId})`, diagnostic, repeated].filter((part) => part !== undefined).join(' ');
  }
  const request = attempt?.requests?.at(-1);
  const status = request?.status ?? record.error?.status;
  const upstream = record.error?.upstreamMessage;
  const reason = record.warning ?? (upstream === undefined || (record.error?.message ?? '').includes(upstream)
    ? record.error?.message : `${record.error?.message}: ${upstream}`);
  const model = attempt?.upstreamModelId ?? record.upstreamModelId;
  const route = model && URL.canParse(request?.url) && ['provider-rejection', 'response-protocol-failure', 'network-unavailable'].includes(record.disposition) ? new URL(request.url) : undefined;
  const blocks = attempt?.blockTypes && `(blocks sent: ${attempt.blockTypes.join(', ')})`;
  return [`${record.disposition}:`, status, reason, diagnostic, hop && `(${hop})`, blocks, route && `(${route.origin}${route.pathname}, model ${model})`, repeated]
    .filter((part) => part !== undefined).join(' ');
}

/** Record provider observations separately. liveOutcome is reserved for warnings and failures. */
export function liveOutcome(record) {
  const last = record.attempts.at(-1);
  const observations = record.attempts.flatMap((attempt) => attempt.observation ?? []);
  const transport = [...record.attempts, ...(record.retryAttempts ?? [])].flatMap((attempt, index) =>
    (attempt.transport ?? []).filter((row) => row.dispatchMs !== undefined || row.phase).map((row) => ({ attempt: index + 1, ...row })));
  const evidence = {
    ...(transport.length ? { liveTransport: transport } : {}),
    ...(record.disposition === 'passed' || last?.integrationPassed ? { liveIntegration: 'passed' } : {}),
    ...(observations.length ? { liveCapability: { control: record.control, guaranteed: record.guaranteed, observations } } : {}),
    ...(record.attempts.some((attempt) => attempt.reasoningExhausted) ? { liveReasoningExhausted: true } : {}),
  };
  if (record.disposition === 'passed') return evidence;
  return {
    ...evidence,
    liveOutcome: record.disposition, liveReason: [describeOutcome(record), record.retryNote].filter((part) => part !== undefined).join('; '),
    liveProvider: last?.providerId ?? record.providerId, liveDeployment: last?.deploymentId ?? record.deploymentId,
    ...(record.disposition === 'provider-unavailable' && last?.accountReason ? { liveAccountReason: last.accountReason } : {}),
    ...(record.mixedFact === true ? { liveMixedFact: true } : {}),
  };
}

/**
 * Why a cell that passed needed another attempt: a
 * generation its host could not parse. Its Vitest `meta` carries this, and live-ledger.mjs lists it,
 * so a change that makes answers flaky shows even when a retry passes.
 */
export function retriedMiss(record) {
  if (record.disposition !== 'passed') return undefined;
  const missed = record.attempts.find(unparsedGeneration);
  return missed === undefined ? undefined : describeOutcome({ disposition: missed.disposition, error: missed.error, attempts: [missed] });
}

// A retry hint is kept only as a bounded number of ms: never text a provider wrote.
const retryHint = (value) => Number.isFinite(value) && value >= 0 && value <= 3_600_000 ? Math.round(value) : undefined;

/** The fields of an error a run records, each text a provider wrote redacted. */
export const errorFields = (error, secrets) => error === undefined ? undefined : Object.fromEntries(Object.entries({
  kind: error.kind, subkind: error.subkind, code: error.code, status: error.status,
  retryAfterMs: retryHint(error.retryAfterMs), retryHintMs: retryHint(error.retryHintMs),
  isCredentialFault: error.isCredentialFault === true ? true : undefined, credentialFault: error.credentialFault === true ? true : undefined,
  message: typeof error.message === 'string' ? redact(error.message, secrets).slice(0, 500) : undefined,
  upstreamMessage: typeof error.upstreamMessage === 'string' ? redact(error.upstreamMessage, secrets).slice(0, 500) : undefined,
  // The gateway's own record of the provider error behind its public answer.
  providerError: errorFields(error.providerError, secrets),
}).filter(([, value]) => value !== undefined));

/**
 * One call through a surface. Aborting the context's `signal` cancels it, its
 * provider request included, and refuses any call after it.
 */
async function callSurface(surface, command, context, attempt, cell, turn = 1) {
  const { environment, timeoutMs, consume, consumeGateway, signal } = context;
  signal?.throwIfAborted();
  const clock = transportClock(context.now);
  const observed = { ...command, onTransport: clock.onTransport };
  context.onPending?.(() => [...(attempt.transport ?? []), ...clock.finish(cell, [], turn).map((row) => ({ ...row, phase: 'cancelled' }))]);
  let output;
  try {
    output = surface === 'gateway' ? await gatewayWithDeadline(consumeGateway, observed, timeoutMs, signal)
      : await consume(surface, observed, environment, { signal });
  } catch (error) {
    if (!error.liveTimeout && !(error.kind === 'Network' && error.subkind === 'Timeout')) throw error;
    // Apply the same dispatch checks to a cancelled gateway as to an SDK
    // timeout. An outer deadline by itself proves nothing about the host.
    output = { ok: false, requests: error.requests ?? [], error: { kind: 'Network', subkind: 'Timeout' } };
  }
  attempt.transport ??= [];
  attempt.transport.push(...clock.finish(cell, output.requests ?? [], turn));
  context.onPending?.(() => attempt.transport);
  return output;
}

async function gatewayWithDeadline(consumeGateway, command, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`no answer within ${timeoutMs} ms`, 'TimeoutError')), timeoutMs);
  try {
    // The abort settles the call; the race only guards a gateway that ignored it.
    const output = await withTimeout(consumeGateway({ ...command, signal: AbortSignal.any([controller.signal, ...(signal === undefined ? [] : [signal])]) }), timeoutMs + 5_000);
    if (controller.signal.aborted) throw Object.assign(new Error(`no answer within ${timeoutMs} ms`), { liveTimeout: true, requests: output.requests });
    return output;
  } finally { clearTimeout(timer); }
}

function withTimeout(promise, timeoutMs) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${timeoutMs} ms`), { liveTimeout: true })), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

// Compare the complete blocks in memory. Assertion messages must never contain their contents.
// Some hosts return thinking unsigned, with an empty signature or none: it is reasoning but not replay
// proof, so it is compared as its text alone and never counted as handed off. Once the catalogue says
// which hosts sign thinking, a missing signature from one of them can fail here again.
// A block with neither text nor a signature says nothing, and a surface may leave it out.
function thinkingBlocks(content) {
  const blocks = content.filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking');
  return blocks.map((block) => {
    if (block.type === 'redacted_thinking') {
      assert.ok(typeof block.data === 'string' && block.data.trim().length > 0, 'a thinking block must carry a non-empty signature or redacted data');
      return block;
    }
    assert.ok(block.signature === undefined || typeof block.signature === 'string', 'a thinking signature must be a string');
    return block.signature ? block : { type: 'thinking', thinking: block.thinking };
  }).filter((block) => block.type !== 'thinking' || block.signature !== undefined || block.thinking !== '');
}

// Validate the public carrier independently of the codecs. Keep the caller's
// transcript intact and compare the next provider request with the raw blocks.
function thinkingMatches(authority, served, blocks, received) {
  const continuationDomain = served.continuationDomainId;
  if (continuationDomain === 'anthropic.messages.conversation') return isDeepStrictEqual(blocks, received);
  if (continuationDomain === 'minimax.messages.conversation') {
    return isDeepStrictEqual(blocks.map((block) => block.signature
      ? { ...block, signature: 'tokedex.minimax-thinking.v1:' + JSON.stringify(block.signature) } : block), received);
  }
  const group = authority.deploymentGroups.find((entry) => served.pin ? entry.groupId === served.pin.groupId
    : entry.publicModelId === served.alias && entry.clientDialectId === served.dialect);
  if (!group?.deploymentIds.includes(served.deploymentId) || blocks.length !== received.length) return false;
  const prefix = 'tokedex.messages-thinking.v1:';
  return blocks.every((block, index) => {
    const field = block.type === 'thinking' ? 'signature' : 'data';
    const bytes = block[field];
    const actual = received[index];
    if (!bytes) return isDeepStrictEqual(block, actual);
    if (!actual[field]?.startsWith(prefix)) return false;
    let label;
    try { label = JSON.parse(actual[field].slice(prefix.length)); } catch { return false; }
    return isDeepStrictEqual(label, {
      provider: served.providerId, continuationDomain, model: group.canonicalModelId, kind: `anthropic.${block.type}`, bytes,
    }) && isDeepStrictEqual(block, { ...actual, [field]: bytes });
  });
}

// Verify the thinking on every buffered budget reply, even when the caller
// also received text. Opaque bytes alone cannot account for tokens.
function budgetThinkingDelivered(authority, cell, raw, result, nativeUsage, limit) {
  const blocks = thinkingBlocks(raw.content);
  const received = thinkingBlocks(result.content);
  if (blocks.length || received.length) {
    assert.ok(thinkingMatches(authority, cell, blocks, received), 'the caller must receive the provider’s thinking blocks');
  }
  if (raw.stop_reason !== 'max_tokens') return false;
  const onlyThinking = (content) => content.every((block) => block.type === 'thinking' || block.type === 'redacted_thinking'
    || (block.type === 'text' && block.text === ''));
  if (!onlyThinking(raw.content)) return false;
  assert.ok(onlyThinking(result.content), 'the caller must receive only the provider’s reasoning');
  const { usage, outputTokens, reasoningTokens } = nativeUsage;
  if (!usage) return false;
  const plain = blocks.some((block) => block.type === 'thinking' && block.thinking.trim());
  if (reasoningTokens === undefined) return outputTokens === limit && plain && blocks.every((block) => block.type === 'thinking');
  // A checked subtotal can account for the whole requested allowance even
  // when the host reports additional output. Those extra tokens remain unexplained.
  return reasoningTokens >= limit && reasoningTokens <= outputTokens
    && (plain || blocks.some((block) => block.type === 'redacted_thinking'));
}

const signedThinking = (blocks) => blocks.filter((block) => block.type === 'redacted_thinking' || block.signature !== undefined);

/** A host that does not take signed thinking is sent the conversation without it, and the caller is told. */
function assertThinkingDropped(report) {
  assert.ok(report?.policy === 'best_effort' && report.degradations?.some(({ code, action }) => code.endsWith('.foreign_reasoning_state_dropped') && action === 'omit'),
    'the caller must be told that the host was sent the conversation without its signed thinking');
}

/**
 * One attempt at an agentic cell (live-agent.mjs): a turn per request until
 * the model answers. Each turn is checked as a cell is, against the
 * deployment that serves it.
 */
async function attemptAgent(job, context) {
  const { surface, cell } = job;
  const { authority, credentials, timeoutMs, maxOutputTokens } = context;
  const secrets = Object.values(credentials).filter((value) => typeof value === 'string' && value.length > 0);
  const dialect = clientDialectOf(cell);
  const values = agentValues(context.recorded === undefined ? undefined : job.id);
  const fixtures = context.recorded?.(job);
  // A handoff requests thinking. A manual budget needs room above its minimum of 1024.
  const stated = cell.scenario === 'handoff' ? Math.max(maxOutputTokens, HANDOFF_MIN_OUTPUT_TOKENS) : maxOutputTokens;
  const max = outputLimit(cell, stated);
  const attempt = { startedAt: new Date().toISOString(), requests: [], turns: 0 };
  const started = performance.now();
  const called = new Set();
  // Keep each call, including repeated lookups. A set of keys alone cannot
  // prove that the next host received the result of this particular call.
  const history = [];
  // The calls one turn may make: one on the first, and on a follow-up as many as its Group retries a deployment in place.
  const inPlace = followUpAttempts(authority, cell);
  let transcript = agentTranscript(dialect, agentPrompt(cell));
  let requests = [];
  let checking = false;
  // Keep turn boundaries, including turns without thinking, to catch added or moved blocks.
  const thinkingByTurn = [];
  const unsignedHandoffs = [];
  // The host a handoff is on: the next one after each turn that calls the tool, so a reminder stays on its host.
  let hop = 0;
  let reminders = 0;
  try {
    for (let index = 0; ; index++) {
      if (index >= agentMaxTurns(cell)) {
        attempt.warning = 'the model continued calling tools through the turn limit';
        attempt.disposition = 'provider-unavailable';
        break;
      }
      const served = turnCell(cell, hop);
      attempt.providerId = served.providerId;
      attempt.deploymentId = served.deploymentId;
      attempt.upstreamModelId = served.upstreamModelId;
      if (cell.hops !== undefined) Object.assign(attempt, { hop: Math.min(hop, cell.hops.length - 1) + 1, hops: cell.hops.length });
      const input = agentRequest(cell, dialect, transcript, max);
      const explicitChat = cell.requiresExplicitToolChoice && dialect === 'openai.chat-completions' && served.dialect === dialect;
      if (explicitChat) {
        input.tool_choice = agentKeys(cell).every((key) => called.has(key)) ? 'none' : { type: 'function', function: { name: 'lookup' } };
      }
      const command = { authority, credentials, operation: nativeOperation(cell, 'create'), input, timeoutMs, captureNativeResponse: true, observeAnswer: true, observeFidelity: true,
        ...(served.pin === undefined ? {} : { providers: served.pin.providers }),
        // A turn's recorded answer, or the answers of a turn that retried in place.
        ...(fixtures === undefined ? { live: true } : { live: false, fixtures: fixtures.slice(index, index + 1).flat() }) };
      checking = false;
      const output = await callSurface(surface, command, context, attempt, served, index + 1);
      const sent = output.requests ?? [];
      requests = dispatchesOf(served, sent);
      attempt.turns = index + 1;
      attempt.requests.push(...sent.map((request) => ({ url: redact(request.url, secrets), status: request.status, requestId: request.requestId,
        ...(retryHint(request.retryHintMs) === undefined ? {} : { retryHintMs: retryHint(request.retryHintMs) }) })));
      try {
        assertLiveDispatch(served, requests, index === 0 ? 1 : inPlace, false, credentials);
        assertRetriedInPlace(requests);
        for (const { body } of requests) {
          assertPromptSent(body, agentPrompt(cell));
          assertOutputLimit(served, body, max);
          assert.ok(agentChoiceMatches(body, input.tool_choice), 'the provider must receive the requested tool choice on each turn');
          assert.ok(agentToolOffered(body, served.dialect), 'the provider request must offer the lookup tool and its key parameter');
          if (cell.scenario === 'handoff') {
            const thinking = body.thinking;
            assert.ok(thinking?.type === 'adaptive' || (thinking?.type === 'enabled' && thinking.budget_tokens > 0),
              'the provider request must enable thinking for the handoff');
            const forwarded = body.messages.filter((message) => message.role === 'assistant')
              .map((message) => Array.isArray(message.content) ? signedThinking(thinkingBlocks(message.content)) : []);
            if (admitsSignedThinking(served)) assert.ok(isDeepStrictEqual(forwarded, thinkingByTurn), 'the router must forward the earlier signed thinking unchanged');
            else assert.ok(forwarded.length === thinkingByTurn.length && forwarded.every((blocks) => blocks.length === 0), 'the router must leave out signed thinking the host does not take');
          }
          assert.ok(agentDelivered(cell, values, body, called, history), 'the router must send every tool result to the provider with its original call');
        }
      } catch (error) { throw Object.assign(error, { dispatchMiss: true }); }
      if (!output.ok) {
        // The calls before the turn's last were refusals its Group retries in place (checked above), so its last decides.
        attempt.disposition = output.harnessError === true ? 'harness-error' : classifyLiveFailure(providerErrorOf(output.error), requests.slice(-1));
        attempt.blockTypes = refusedBlocks(attempt, served, requests.at(-1), false);
        attempt.providerSignal = providerSignal(served.providerId, requests.at(-1), false, served.upstreamModelId);
        attempt.error = errorFields(output.error, secrets);
        attempt.refused = output.harnessError !== true && (output.error?.providerError ?? output.error)?.kind === 'Provider';
        if (attempt.disposition === 'timeout') recordTimeout(attempt, requests.at(-1), timeoutMs);
        else Object.assign(attempt, awaitingProvider(requests));
        break;
      }
      checking = true;
      assert.ok(requests.length >= 1, 'expected an upstream call per turn');
      const hosts = surface === 'gateway' ? [{ provider: output.servedProvider, deployment: output.servedDeployment }] : output.served;
      assert.ok(hosts?.length === 1 && hosts[0].provider === served.providerId && hosts[0].deployment === served.deploymentId,
        'the expected provider and deployment must serve the turn and say so once');
      const sentTurn = requests.at(-1);
      const raw = upstreamReply(sentTurn, false);
      assertAgentReply(served.dialect, raw, { upstream: true });
      assertAgentReply(dialect, output.result);
      const native = agentTurn(served.dialect, raw, values);
      const turn = agentTurn(dialect, output.result, values);
      assert.ok(native.text === turn.text, 'the caller must receive the provider’s text');
      assert.equal(turn.calls.length, native.calls.length, 'the caller must receive every tool call');
      for (const [offset, call] of native.calls.entries()) {
        const actual = turn.calls[offset];
        assert.ok(actual.name === call.name && isDeepStrictEqual(actual.input, call.input), 'the caller must receive the provider’s tool name and arguments');
        assert.ok(actual.id === call.id, 'the caller must receive the provider’s tool call ID');
      }
      if (cell.scenario === 'handoff') {
        const blocks = thinkingBlocks(raw.content);
        assert.ok(thinkingMatches(authority, served, blocks, thinkingBlocks(output.result.content)),
          'the caller must receive the provider’s signed thinking');
        if (!admitsSignedThinking(served) && thinkingByTurn.some((earlier) => earlier.length > 0)) assertThinkingDropped(surface === 'gateway' ? output.fidelityReport : output.decisions?.at(-1));
        // An early empty reply stays off the transcript when a lookup is still due.
        if (turn.calls.length > 0 || turn.text.trim()) thinkingByTurn.push(signedThinking(blocks));
        if (turn.calls.length > 0 && hop < cell.hops.length - 1 && signedThinking(blocks).length === 0) {
          // Thinking with no signature differs from a turn that skipped thinking, so the report says which.
          unsignedHandoffs.push({ providerId: served.providerId, deploymentId: served.deploymentId, hop: hop + 1,
            ...(blocks.length > 0 ? { unsignedThinking: true } : {}) });
        }
      }
      const providerReply = replyOutcome(served.dialect, false, raw, { upstream: true });
      const clientReply = replyOutcome(dialect, false, output.result);
      assert.equal(providerReply.terminals, 1, 'the provider response must finish exactly once');
      assert.equal(clientReply.terminals, 1, 'the response must finish exactly once');
      assertAccounting({ cell: { ...served, clientDialect: dialect }, raw, output });
      if (served.dialect === dialect && providerReply.reasoning) {
        assert.ok(providerReply.reasoning === clientReply.reasoning, 'the caller must receive the provider’s reasoning text');
      }
      if (cutOffAtLimit(served.dialect, raw, served.providerId)) {
        attempt.warning = `the provider cut off the tool exchange at the output limit on turn ${index + 1} ${replySummary(served.dialect, raw, max, native.text)}`;
        attempt.disposition = 'provider-unavailable';
        break;
      }
      if (turn.calls.some((call) => call.name !== 'lookup' || !agentKeys(cell).includes(call.input?.key))) {
        attempt.warning = 'the provider returned a tool call outside the requested lookup';
        attempt.disposition = 'provider-unavailable';
        break;
      }
      for (const call of turn.calls) called.add(call.input.key);
      if (turn.calls.length > 0) {
        history.push(native.calls);
        transcript = [...transcript, ...turn.append];
        if (explicitChat) transcript.push({ role: 'user', content: explicitLookupPrompt(agentReminderKey(cell, hop, called)) });
        hop++;
        continue;
      }
      attempt.outputTextLength = turn.text.length;
      const emptyAnswer = turn.text.trim() === '';
      // Give the model a reminder on the same host before reporting the exchange as unverified.
      const remind = agentReminderKey(cell, hop, called);
      if (remind !== undefined) {
        if (reminders >= AGENT_REMINDERS) {
          const missing = agentKeys(cell).filter((key) => !called.has(key));
          attempt.warning = missing.length > 0
            ? `the model left the tool exchange incomplete on turn ${index + 1}, missing lookup for ${missing.join(', ')}`
            : `the model ended the tool exchange before calling lookup to continue to hop ${hop + 2}`;
          attempt.disposition = 'provider-unavailable';
          break;
        }
        reminders++;
        // Omit an empty assistant turn, but still tell this host which lookup is due.
        const later = cell.scenario === 'handoff' ? agentKeys(cell).filter((key) => key !== remind && !called.has(key)) : [];
        transcript = [...transcript, ...(emptyAnswer ? [] : turn.reply), agentReminder(dialect, remind, later)];
        continue;
      }
      // The final request has now carried every result to its intended host.
      // A normal, faithfully delivered end needs no extra turn just to get prose.
      if (!agentAnswered(served.dialect, raw)) {
        attempt.warning = `the provider did not finish the tool exchange normally on turn ${index + 1}`;
        attempt.disposition = 'provider-unavailable';
        break;
      }
      if (reminders > 0) attempt.reminders = reminders;
      if (unsignedHandoffs.length > 0) attempt.unsignedHandoffs = unsignedHandoffs;
      attempt.disposition = 'passed';
      break;
    }
  } catch (error) {
    // A turn that went elsewhere than its deployment, past its dispatch bound, or on after a refusal its Group
    // does not retry in place is the engine's fault, whatever the provider answered: a hard failure. Any other
    // turn is judged by its last call, since those before it were refusals its Group retries in place.
    attempt.disposition = error.dispatchMiss ? 'qualification-failure'
      : classifyLiveFailure(error, requests.slice(-1), { successfulInvocation: checking });
    attempt.error = errorFields({ kind: error.kind ?? error.name, message: error.message }, secrets);
  }
  const ended = performance.now();
  attempt.seconds = Math.round(ended - started) / 1000;
  return attempt;
}

export function assertPromptSent(body, prompt) {
  const input = body.input ?? body.messages ?? body.contents;
  // Some hosts need an instruction, which the router puts before the prompt.
  const carries = (text) => text === prompt || (typeof text === 'string' && text.endsWith('\n\n' + prompt));
  const sent = carries(input) || (Array.isArray(input) && input.some((message) => {
    if (message.role !== 'user') return false;
    const content = message.content ?? message.parts;
    return carries(content) || (Array.isArray(content) && content.some((part) => carries(part.text)));
  }));
  assert.ok(sent, 'the provider request must carry the user prompt');
}

function upstreamReply(request, streamed) {
  assert.ok(request.nativeResponse?.complete, 'missing native response evidence');
  try {
    const frames = nativeFrames(request.nativeResponse, streamed);
    return streamed ? frames : frames[0];
  } catch {
    // JSON parser diagnostics may include fragments of provider content.
    throw new Error('the captured provider response did not parse');
  }
}

// Only a guarantee can be contradicted. Compliance on a lossy route can be incidental.
function observeControl(attempt, cell, raw, text, limit) {
  if (cell.scenario === 'json-schema') {
    const matched = honoursSchema(text);
    if (!matched && cutOffAtLimit(cell.dialect, raw, cell.providerId)) {
      attempt.observation = 'cut-off';
      if (!attempt.reasoningExhausted) attempt.warning ??= `the reply was cut off at the output limit, so it cannot show whether the host follows the JSON schema ${replySummary(cell.dialect, raw, limit, text)}`;
      return;
    }
    attempt.observation = attempt.warning ? 'inconclusive' : matched ? 'matched' : 'outside';
  } else {
    const budget = thinkingBudget(cell);
    const kept = keptToBudget(raw, budget);
    attempt.observation = kept === false ? 'exceeded' : kept && !attempt.warning ? 'within' : 'inconclusive';
    if (raw.usage?.output_tokens > limit) {
      const overBudget = kept === false ? ` and exceeded the thinking budget of ${budget}` : '';
      attempt.warning = `the provider reported more output tokens than requested${overBudget} ${replySummary(cell.dialect, raw, limit, text)}`;
    }
  }
  if (!guaranteedControl(cell) || attempt.observation === 'inconclusive') return;
  const violated = ['outside', 'exceeded'].includes(attempt.observation);
  attempt.fact = violated ? 'disagrees' : 'agrees';
  if (!violated) return;
  attempt.disposition = 'stale-fact';
  attempt.error = { kind: 'StaleFact', message: cell.scenario === 'json-schema'
    ? 'the host answered outside the JSON schema its reviewed fact says it honours'
    : 'the host thought well past a thinking budget its reviewed fact says it honours' };
}

/** The order of block types in a completed answer the client could not read: types only, never content. */
function refusedBlocks(attempt, cell, request, streamed) {
  if (attempt.disposition !== 'response-protocol-failure' || !request?.nativeResponse?.complete) return undefined;
  try {
    const types = blockTypes(cell.dialect, nativeFrames(request.nativeResponse, streamed), streamed);
    return types.length > 0 ? types : undefined;
  } catch { return undefined; } // An answer that does not parse has no blocks to name.
}

async function attemptCell(job, context) {
  if (job.operation === 'agent') return attemptAgent(job, context);
  const { surface, operation, cell } = job;
  const { authority, credentials, timeoutMs, maxOutputTokens } = context;
  const secrets = Object.values(credentials).filter((value) => typeof value === 'string' && value.length > 0);
  const streamed = operation === 'stream';
  const guaranteed = guaranteedControl(cell);
  const limit = cell.scenario === 'thinking-budget' ? budgetOutputLimit(cell, maxOutputTokens) : outputLimit(cell, maxOutputTokens);
  // `recorded` replays answers in place of providers (--replay and the tests).
  // A pinned cell calls its Group's address, pinned to the cell's provider: the SDKs take the
  // providers option, the gateway the x-tokedex-provider header (gateway-consumer.mjs).
  const command = { authority, credentials, operation: nativeOperation(cell, operation), input: nativeRequest(cell, operation, maxOutputTokens), timeoutMs, captureNativeResponse: true, observeAnswer: true,
    ...(cell.pin === undefined ? {} : { providers: cell.pin.providers }),
    // Offline consumers and the gateway (which signs separately) can use the dispatch clock.
    ...(cell.routingTimeMs !== undefined && (surface === 'gateway' || context.recorded !== undefined)
      ? { routingTimeMs: cell.routingTimeMs } : {}),
    // An ordered cell in the caller's order: the SDKs take the providerOrder option, the gateway the x-tokedex-provider-order header.
    ...(cell.order?.providers === undefined ? {} : { providerOrder: cell.order.providers }),
    ...(guaranteed !== undefined ? { observeFidelity: true } : {}),
    ...(guaranteed === false ? { fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' } } : {}),
    ...(context.recorded === undefined ? { live: true } : { live: false, fixtures: context.recorded(job) }) };
  const attempt = { startedAt: new Date().toISOString() };
  const started = performance.now();
  let output;
  let checking = false;
  try {
    // The gateway has no deadline of its own here; the SDK consumers do. Its
    // deadline aborts the request, which cancels the upstream call, so a
    // retry never overlaps an attempt still running.
    output = await callSurface(surface, command, context, attempt, cell);
    const sent = output.requests ?? [];
    const requests = dispatchesOf(cell, sent);
    attempt.requests = sent.map((request) => ({ url: redact(request.url, secrets), status: request.status, requestId: request.requestId,
      ...(retryHint(request.retryHintMs) === undefined ? {} : { retryHintMs: retryHint(request.retryHintMs) }) }));
    try {
      const selected = cell.order === undefined ? requests : requests.slice(0, 1);
      assertLiveDispatch(cell, selected, 1, streamed, credentials);
      for (const { body } of selected) {
        assertPromptSent(body, promptFor(cell));
        assertOutputLimit(cell, body, limit);
        if (streamed && cell.dialect === 'openai.chat-completions' && !openAiCompatibleHost(cell.providerId)?.omitStreamOptions) {
          assert.ok(body.stream_options?.include_usage === true, 'the provider request must ask for streamed usage');
        }
        if (cell.scenario === 'json-schema') assert.ok(sendsSchema(cell.dialect, body), 'the provider request must carry the JSON schema');
        if (cell.scenario === 'thinking-budget') {
          assert.equal(body.thinking?.type, 'enabled', 'the provider request must enable the manual thinking budget');
          assert.equal(body.thinking.budget_tokens, thinkingBudget(cell), 'the provider request must carry the thinking budget');
          assert.equal(body.output_config?.effort, undefined, 'the thinking budget probe must not add an effort');
        }
      }
      if (!output.ok || selected.length < requests.length) Object.assign(attempt, awaitingProvider(selected));
    } catch (error) { throw Object.assign(error, { dispatchMiss: true }); }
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
        const billing = head.status === 403 && (
          output.firstProviderBillingUnavailable === true
          || output.lifecycle?.some((event) => event.stage === 'error' && event.routeIndex === 0 && hasInsufficientBalance(event.error))
        );
        attempt.error = errorFields({ kind: 'Provider', status: head.status,
          ...(billing ? { code: 'insufficient_balance' } : {}),
          message: `the first member in the order answered ${head.status}, and the call moved to another`,
        }, secrets);
        attempt.providerSignal = providerSignal(cell.providerId, head, streamed, cell.upstreamModelId);
        attempt.refused = true;
      } else {
        // A live call records the status of any answer. A call without one gets an outage retry.
        attempt.disposition = 'network-unavailable';
        attempt.error = errorFields({ kind: 'Network', message: 'the first member in the order could not be reached, and the call moved to another' }, secrets);
      }
    } else if (!output.ok) {
      attempt.disposition = classifyLiveFailure(providerErrorOf(output.error), requests);
      if (attempt.disposition === 'timeout') recordTimeout(attempt, requests.at(-1), timeoutMs);
      attempt.blockTypes = refusedBlocks(attempt, cell, requests.at(-1), streamed);
      attempt.providerSignal = providerSignal(cell.providerId, requests.at(-1), streamed, cell.upstreamModelId);
      attempt.error = errorFields(output.error, secrets);
      // The provider's own refusal of a dispatch the checks above accepted, as the
      // gateway answered it or as an SDK raised it: only this can be capacity.
      attempt.refused = (output.error?.providerError ?? output.error)?.kind === 'Provider';
    } else {
      checking = true;
      assert.equal(requests.length, 1, 'expected exactly one upstream call');
      if (surface === 'gateway') assert.equal(output.servedDeployment, cell.deploymentId, 'the gateway must report the selected deployment');
      if (cell.pin !== undefined || cell.order !== undefined) {
        // The provider the call was pinned to, or the first in its order, served it, and said so: in the response header, or to onServed.
        const served = surface === 'gateway' ? [output.servedProvider] : (output.served ?? []).map((entry) => entry.provider);
        assert.deepEqual(served, [cell.providerId], `the ${cell.pin === undefined ? 'first provider in the order' : 'pinned provider'} must serve the call and say so once`);
      }
      if (guaranteed !== undefined) assertControlFidelity(authority, cell, surface === 'gateway' ? output.fidelityReport : output.decisions?.at(-1));
      const client = clientDialectOf(cell);
      const reply = replyOutcome(client, streamed, output.result);
      attempt.outputTextLength = reply.text.length;
      const raw = upstreamReply(requests[0], streamed);
      const native = replyOutcome(cell.dialect, streamed, raw, { upstream: true });
      assert.ok(reply.text === native.text, 'the caller must receive the provider’s text');
      const reasoningOnly = native.text === '' && native.cutOff && native.reasoning?.trim() && client !== 'google.generate-content'
        && onlyReasoningBlocks(cell.dialect, raw, streamed);
      if (reasoningOnly || cell.scenario === 'thinking-budget' || (cell.dialect === 'openai.chat-completions' && (client === cell.dialect || client === 'openai.responses'))) {
        if (native.reasoning) assert.ok(native.reasoning === reply.reasoning, 'the caller must receive the provider’s reasoning text');
        if (native.cutOff) assert.ok(reply.cutOff, 'the caller must receive the provider’s output limit stop');
      }
      assert.equal(reply.terminals, 1, 'the response must finish exactly once');
      assert.equal(native.terminals, 1, 'the provider response must finish exactly once');
      if (streamed && cell.dialect === 'openai.responses' && client === cell.dialect) {
        const events = unwrap(output.result);
        assert.ok(streamText(raw) === streamText(events), 'the caller must receive the provider’s text deltas');
        if (reasoningOnly) assert.ok(streamedReasoning(raw) === streamedReasoning(events), 'the caller must receive the provider’s reasoning deltas');
      }
      const { usage, nativeUsage } = assertAccounting({ cell, raw, output, streamed });
      if (usage.usageAfterFinish !== undefined) attempt.usageAfterFinish = usage.usageAfterFinish;
      let reasoningDelivered = false;
      if (cell.scenario === 'thinking-budget' && !streamed) {
        reasoningDelivered = budgetThinkingDelivered(authority, cell, raw, output.result, nativeUsage, limit);
      } else if (nativeUsage.usage && reasoningOnly && exhaustedByReasoning(nativeUsage, usage, limit)) {
        assert.ok(onlyReasoningBlocks(client, output.result, streamed), 'the caller must receive only the provider’s reasoning');
        reasoningDelivered = true;
      }
      if (reasoningDelivered && nativeUsage.outputTokens === limit) attempt.reasoningExhausted = true;
      if (streamed && !nativeUsage.usage) attempt.warning = 'the provider stream did not supply token usage';
      if (!native.text.trim() && !reasoningDelivered) {
        attempt.warning ??= `the provider supplied no visible text ${replySummary(cell.dialect, streamed ? unwrap(raw) : raw, limit, native.text)}`;
      }
      if (guaranteed !== undefined) {
        // A later provider finding can leave this cell unverified even though the call was faithful.
        attempt.integrationPassed = attempt.warning === undefined;
        observeControl(attempt, cell, raw, native.text, limit);
      }
      attempt.disposition ??= attempt.warning === undefined ? 'passed' : 'provider-unavailable';
    }
  } catch (error) {
    // A first call to any member but the first in the order is the bug an ordered cell exists to catch: a hard failure.
    attempt.disposition = error.dispatchMiss ? 'qualification-failure'
      : classifyLiveFailure(error, dispatchesOf(cell, output?.requests ?? []), { successfulInvocation: checking });
    attempt.error = errorFields({ kind: error.kind ?? error.name, message: error.message }, secrets);
  }
  const ended = performance.now();
  attempt.seconds = Math.round(ended - started) / 1000;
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

/** What one attempt settles for its cell. */
function outcomeOf(attempt) {
  const attributed = attempt.refused && !credentialFault(attempt.error)
    && (attempt.disposition === 'provider-rejection' || failedInStream(attempt.error));
  const warning = attempt.warning ?? (attributed ? attempt.providerSignal?.reason : undefined);
  const disposition = isCapacity(attempt) ? 'capacity' : warning ? 'provider-unavailable' : attempt.disposition;
  return { disposition, ...(warning === undefined ? {} : { warning }), ...(attempt.error === undefined ? {} : { error: attempt.error }) };
}

/** A failure on a repeat that is neither the host's evidence nor its availability: it fails the cell as it would on a first call. */
const failsOutright = (attempt) => !isTransient(attempt)
  && !['passed', 'stale-fact', 'capacity', 'provider-unavailable'].includes(outcomeOf(attempt).disposition);

/**
 * What the calls after a disagreeing reply settle. The fact is stale when at least
 * one repeat proved something and every one that did disagreed too. One that agreed
 * leaves the cell unverified, as do repeats that proved nothing, unless they failed.
 */
function repeatedFactOutcome(first, repeats) {
  const last = repeats.at(-1);
  const finding = first.error.message;
  if (failsOutright(last)) return outcomeOf(last);
  const disagreed = 1 + repeats.filter((attempt) => attempt.fact === 'disagrees').length;
  const calls = `${disagreed} of ${repeats.length + 1} calls`;
  if (last.fact === 'agrees') {
    return { disposition: 'provider-unavailable', mixedFact: true, warning: `mixed replies, with ${calls} against the reviewed fact: ${finding}` };
  }
  if (disagreed > 1) {
    return { disposition: 'stale-fact', error: { ...first.error, message: `${finding}, on ${calls}: review the fact` } };
  }
  const outcome = outcomeOf(last);
  if (!['passed', 'provider-unavailable'].includes(outcome.disposition)) return outcome;
  return { disposition: 'provider-unavailable', warning: `${finding}, on ${calls}, and no repeat could confirm it${outcome.warning ? `: ${outcome.warning}` : ''}` };
}

/**
 * Run a cell with one extra attempt for transient failures by default.
 * Keep the separate `capacityRetries` budget for rate limits and stream errors.
 * A reply that disagrees with a reviewed fact is asked for again, up to
 * `FACT_REPEATS` times and until one agrees; a repeat has no retries of its own.
 * Aborting `context.signal` rejects the cell: its call is cancelled and no other follows.
 */
export async function runLiveCell(job, context) {
  const { surface, operation, cell } = job;
  const guaranteed = guaranteedControl(cell);
  const record = { id: job.id, surface, operation, deploymentId: cell.deploymentId, providerId: cell.providerId, upstreamModelId: cell.upstreamModelId, dialect: cell.dialect,
    ...(guaranteed === undefined ? {} : { control: cell.scenario, guaranteed }),
    ...(cell.clientDialect === undefined ? {} : { clientDialect: cell.clientDialect }) };
  const missing = missingCredentials(cell, context.credentials);
  if (missing.length > 0) return { ...record, disposition: 'blocked-missing-credential', missingCredentials: missing, attempts: [] };
  if (context.packages !== undefined) {
    try { await assertPackagesUnchanged(context.packages, surface, context.environment, context.provenance); }
    catch (error) { return { ...record, disposition: 'interrupted', error: { message: error.message }, attempts: [] }; }
  }
  const authority = cell.routingTimeMs !== undefined && surface !== 'gateway' && context.recorded === undefined
    ? liveDispatchAuthority(context.authority, cell.routingTimeMs) : context.authority;
  const attempts = [];
  const attempt = async () => {
    const latest = await attemptCell(job, { ...context, authority, attempt: attempts.length });
    // Resolve account refusals before a 429 can enter either retry path.
    const account = accountWarning(latest);
    if (account) Object.assign(latest, { disposition: 'provider-unavailable', ...account });
    attempts.push(latest);
    // A call cut off proves nothing, whatever it reported.
    context.signal?.throwIfAborted();
    return latest;
  };
  const pause = (latest, index) => delay(retryDelay(latest, index, context.retryDelayMs), undefined, { signal: context.signal });
  let latest = await attempt();
  for (let index = 1; ; index++) {
    const capacity = isCapacity(latest);
    const budget = capacity ? context.capacityRetries ?? CAPACITY_RETRIES : context.retries ?? TRANSIENT_RETRIES;
    if (!(capacity || isTransient(latest)) || index > budget) break;
    await pause(latest, index);
    latest = await attempt();
  }
  if (latest.fact !== 'disagrees') return { ...record, ...outcomeOf(latest), attempts };
  const first = latest;
  const repeats = [];
  while (repeats.length < FACT_REPEATS) {
    if (isCapacity(latest) || isTransient(latest)) await pause(latest, repeats.length);
    latest = await attempt();
    repeats.push(latest);
    if (latest.fact === 'agrees' || (latest.refused && latest.disposition === 'provider-unavailable') || failsOutright(latest)) break;
  }
  return { ...record, ...repeatedFactOutcome(first, repeats), attempts };
}
