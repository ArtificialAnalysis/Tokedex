// Compare the two wire records for one exchange. Use the host's reviewed conventions,
// but never the decoder or the projection being tested to compute expected values.
import assert from 'node:assert/strict';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';

const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const MESSAGES = 'anthropic.messages';
const GEMINI = 'google.generate-content';

export function unwrap(events) {
  return (Array.isArray(events) ? events : []).map((event) => {
    if (event?.data === undefined || event?.event === undefined) return event;
    if (typeof event.data !== 'string') return event.data;
    try { return JSON.parse(event.data); }
    catch { throw new Error('the stream event did not parse'); }
  });
}

const finishedResponse = (event) => ['response.completed', 'response.incomplete'].includes(event?.type);

function terminal(dialect, frames, streamed) {
  if (dialect === CHAT) {
    const choices = frames.flatMap((frame) => frame?.choices ?? []);
    return { reason: choices.find((choice) => choice.finish_reason != null)?.finish_reason,
      calls: choices.some((choice) => (streamed ? choice.delta : choice.message)?.tool_calls?.length > 0) };
  }
  if (dialect === RESPONSES) {
    const event = streamed && frames.find(finishedResponse);
    const response = streamed ? event?.response : frames[0];
    const status = response?.status;
    assert.ok(['completed', 'incomplete'].includes(status) && (!streamed || event?.type === 'response.' + status),
      'the Responses terminal event and status must agree');
    const detail = response.incomplete_details?.reason;
    assert.ok(status === 'incomplete' ? typeof detail === 'string' && detail.length > 0 : detail == null,
      'the Responses terminal status must agree with its incomplete reason');
    return { reason: status, detail, calls: response.output?.some((item) => ['function_call', 'custom_tool_call'].includes(item.type)) };
  }
  if (dialect === MESSAGES) {
    const stops = streamed ? frames.filter((frame) => frame?.type === 'message_delta' && frame.delta?.stop_reason != null) : [];
    if (streamed) assert.ok(stops.length === 1 && frames.indexOf(stops[0]) < frames.findIndex((frame) => frame?.type === 'message_stop'),
      'a Messages stream must give one stop reason before message_stop');
    const end = streamed ? stops[0].delta : frames[0];
    const sequence = end.stop_sequence ?? undefined;
    assert.ok(end.stop_reason === 'stop_sequence' ? typeof sequence === 'string' && sequence.length > 0 : sequence === undefined,
      'the Messages stop reason must agree with the stop sequence');
    const blocks = streamed ? frames.map((frame) => frame.content_block) : end.content;
    return { reason: end.stop_reason, detail: sequence, calls: blocks?.some((block) => block?.type === 'tool_use') };
  }
  assert.equal(dialect, GEMINI);
  const candidates = frames.flatMap((frame) => frame?.candidates ?? []);
  return { reason: candidates.find((candidate) => candidate.finishReason != null)?.finishReason,
    calls: candidates.some((candidate) => candidate.content?.parts?.some((part) => part.functionCall != null)) };
}

const filters = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']);

// Native Messages and Gemini retain their own stop vocabulary. Chat names a
// call-bearing "stop" as tool_calls. Responses puts both kinds of normal
// completion under "completed" and distinguishes truncation by its detail.
function expectedTerminal(cell, client, native, losses) {
  const { reason, detail, calls } = native;
  assert.ok(typeof reason === 'string' && reason.trim().length > 0, 'the provider must supply a finish reason');
  if ((cell.dialect === CHAT && ['tool_calls', 'function_call'].includes(reason)) || (cell.dialect === MESSAGES && reason === 'tool_use')) {
    assert.ok(calls, 'a tool finish reason requires a tool call');
  }
  if (cell.dialect === client && client !== CHAT) return native;
  let length, filtered, replaced;
  if (cell.dialect === CHAT) {
    const documented = openAiCompatibleHost(cell.providerId)?.nativeFinishReasons;
    const alias = documented && Object.hasOwn(documented, reason) ? documented[reason] : undefined;
    assert.ok(alias !== 'error', 'the provider reported a failed generation');
    length = reason === 'length' || alias === 'length';
    filtered = reason === 'content_filter';
    replaced = !length && !filtered && !['stop', 'tool_calls', 'function_call'].includes(reason);
    if (client === CHAT && replaced) return native;
  } else if (cell.dialect === MESSAGES) {
    length = ['max_tokens', 'model_context_window_exceeded', 'schema_enforcement_failed'].includes(reason);
    filtered = reason === 'refusal';
    replaced = !length && !filtered && !['end_turn', 'stop_sequence', 'tool_use', 'pause_turn'].includes(reason);
  } else if (cell.dialect === RESPONSES) {
    filtered = detail === 'content_filter';
    length = reason === 'incomplete' && !filtered;
    replaced = length && detail !== 'max_output_tokens';
  } else {
    length = reason === 'MAX_TOKENS';
    filtered = filters.has(reason);
    replaced = !length && !filtered && reason !== 'STOP';
  }
  if (replaced) assertDisclosure(losses, 'stop_reason_replaced', length ? 'length' : calls ? 'tool_calls' : 'stop');
  if (client === RESPONSES) return length || filtered
    ? { reason: 'incomplete', detail: length ? 'max_output_tokens' : 'content_filter' }
    : { reason: 'completed' };
  if (client === MESSAGES) return { reason: length ? 'max_tokens' : filtered ? 'refusal' : calls ? 'tool_use' : 'end_turn' };
  assert.equal(client, CHAT);
  return { reason: length ? 'length' : filtered ? 'content_filter' : calls ? 'tool_calls' : 'stop' };
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
function sum(a, b) {
  assert.ok((a == null || count(a)) && (b == null || count(b)), 'invalid token usage');
  return a == null || b == null ? undefined : a + b;
}

// Chat may deliver cumulative counts in pieces, even inside a choice when
// there is no top-level usage. A server-orchestrated tool host reports each
// round separately. The public caller receives one complete snapshot.
function chatUsage(frames, streamed, upstream, host) {
  let counts = {};
  function apply(usage, add) {
    const fields = { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens,
      reasoningTokens: usage.completion_tokens_details?.reasoning_tokens, cachedTokens: usage.prompt_tokens_details?.cached_tokens,
      cacheWriteTokens: usage.prompt_tokens_details?.cache_write_tokens };
    if (!add && fields.totalTokens == null && (fields.inputTokens != null || fields.outputTokens != null)) delete counts.totalTokens;
    for (const [key, value] of Object.entries(fields)) {
      if (value == null) continue;
      assert.ok(count(value), 'invalid Chat token usage');
      counts[key] = add ? (counts[key] ?? 0) + value : value;
    }
  }
  const snapshots = frames.filter((frame) => frame?.usage != null);
  if (!upstream) assert.ok(snapshots.length <= 1, 'the caller must receive one Chat usage snapshot');
  for (const frame of snapshots) apply(frame.usage, host?.webSearchTool === 'orchestrated');
  if (streamed && upstream && (counts.inputTokens == null || counts.outputTokens == null)) {
    const choices = frames.flatMap((frame) => frame?.choices ?? []).filter((choice) => choice.usage != null);
    if (choices.length > 0) {
      counts = {};
      for (const choice of choices) apply(choice.usage, false);
    }
  }
  const { inputTokens, outputTokens, totalTokens, reasoningTokens } = counts;
  // Only the reported total can prove that reasoning was counted separately.
  if (upstream && reasoningTokens > 0 && count(inputTokens) && count(outputTokens) && totalTokens != null && totalTokens !== inputTokens + outputTokens) {
    assert.ok(totalTokens === inputTokens + outputTokens + reasoningTokens, 'provider token counts must reconcile with the total');
    counts.outputTokens += reasoningTokens;
  }
  if (streamed) {
    const finish = frames.findIndex((frame) => frame?.choices?.[0]?.finish_reason != null);
    counts.usageAfterFinish = finish !== -1 && frames.findLastIndex((frame) => frame?.usage != null) > finish;
  }
  return counts;
}

function messageUsage(frames, streamed, alias) {
  const start = streamed ? frames.find((frame) => frame?.type === 'message_start')?.message : frames[0];
  const deltas = streamed ? frames.filter((frame) => frame?.type === 'message_delta' && frame.usage?.output_tokens != null) : [];
  // message_start is provisional. Its output count cannot prove final usage.
  if (streamed && !deltas.length) return {};
  const usage = Object.create(null);
  for (const snapshot of [start, ...deltas]) {
    for (const [key, value] of Object.entries(snapshot?.usage ?? {})) if (value != null) usage[key] = value;
  }
  const { cache_read_input_tokens: cachedTokens, cache_creation_input_tokens: cacheWriteTokens } = usage;
  const inputTokens = sum(usage.input_tokens, sum(cachedTokens ?? 0, cacheWriteTokens ?? 0));
  const details = usage.output_tokens_details;
  return { inputTokens, outputTokens: usage.output_tokens, cachedTokens, cacheWriteTokens,
    reasoningTokens: details?.thinking_tokens ?? (alias && details?.[alias]) };
}

function geminiUsage(frames, translate) {
  const metadata = Object.create(null);
  const fields = ['promptTokenCount', 'toolUsePromptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount'];
  for (const frame of frames) {
    const next = frame.usageMetadata;
    if (!next) continue;
    // A total is local to its frame. Never join it to contributors it predates or omits.
    const stale = fields.some((key) => next.totalTokenCount == null
      ? next[key] != null && next[key] !== (metadata[key] ?? 0)
      : next[key] == null && metadata[key] != null);
    Object.assign(metadata, next);
    if (stale) delete metadata.totalTokenCount;
  }
  const { promptTokenCount, toolUsePromptTokenCount: toolTokens, candidatesTokenCount, thoughtsTokenCount: reasoningTokens,
    cachedContentTokenCount: cachedTokens, totalTokenCount: totalTokens } = metadata;
  let inputTokens = sum(promptTokenCount, toolTokens ?? 0);
  let outputTokens = sum(candidatesTokenCount, reasoningTokens ?? 0);
  if (translate && totalTokens != null) {
    if (inputTokens != null) outputTokens ??= totalTokens - inputTokens;
    else if (outputTokens != null) inputTokens = totalTokens - outputTokens;
    else if (totalTokens === (toolTokens ?? 0) + (reasoningTokens ?? 0)) {
      inputTokens = toolTokens ?? 0;
      outputTokens = reasoningTokens ?? 0;
    }
  }
  return { inputTokens, outputTokens, totalTokens, reasoningTokens, cachedTokens, toolTokens };
}

export function usageOutcome(dialect, streamed, result, { upstream = false, cell } = {}) {
  const frames = streamed ? unwrap(result) : [result];
  const translate = upstream && cell?.clientDialect != null && cell.clientDialect !== dialect;
  let counts;
  if (dialect === CHAT) {
    counts = chatUsage(frames, streamed, upstream, upstream ? openAiCompatibleHost(cell?.providerId) : undefined);
  } else if (dialect === RESPONSES) {
    const usage = (streamed ? frames.findLast(finishedResponse)?.response : result)?.usage;
    counts = { inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, totalTokens: usage?.total_tokens,
      reasoningTokens: usage?.output_tokens_details?.reasoning_tokens, cachedTokens: usage?.input_tokens_details?.cached_tokens,
      cacheWriteTokens: usage?.input_tokens_details?.cache_write_tokens };
  } else if (dialect === MESSAGES) {
    const alias = upstream && streamed ? MESSAGES_HOSTS.find((host) => host.providerId === cell?.providerId)?.streamReasoningTokenField : undefined;
    counts = messageUsage(frames, streamed, alias);
  } else {
    assert.equal(dialect, GEMINI);
    counts = geminiUsage(frames, translate);
  }
  if (dialect === MESSAGES || (upstream && (dialect !== GEMINI || translate))) counts.totalTokens ??= sum(counts.inputTokens, counts.outputTokens);
  const usage = count(counts.inputTokens) && count(counts.outputTokens) && count(counts.totalTokens);
  for (const [key, value] of Object.entries(counts)) {
    if (key === 'usageAfterFinish' || value == null) continue;
    assert.ok(count(value), 'invalid token usage');
  }
  if (upstream && usage) assert.ok(counts.totalTokens === counts.inputTokens + counts.outputTokens, 'provider token counts must reconcile with the total');
  return { ...counts, usage };
}

// The admission decision precedes the provider response. Check the later
// disclosure on the SDK observer, gateway header, or the stream itself.
function assertDisclosure(losses, code, target) {
  assert.ok(losses.some((loss) => loss.code === 'provider.degradation.answer.' + code && loss.action === 'approximate' && loss.target === target),
    'the caller must receive the disclosure for ' + code);
}

export function assertAccounting({ cell, raw, output, streamed = false }) {
  const { result } = output;
  const delivered = streamed ? unwrap(result) : [result];
  const losses = streamed ? delivered.flatMap((frame) => frame['x-tokedex-fidelity-v1']?.degradations ?? [])
    : output.answerLosses ?? output.fidelityReport?.degradations ?? [];
  const client = cell.clientDialect ?? cell.dialect;
  const native = terminal(cell.dialect, streamed ? unwrap(raw) : [raw], streamed);
  const expected = expectedTerminal(cell, client, native, losses);
  const actual = terminal(client, delivered, streamed);
  assert.ok(actual.reason === expected.reason && actual.detail === expected.detail,
    'the caller must receive the provider’s finish reason');

  const nativeUsage = usageOutcome(cell.dialect, streamed, raw, { upstream: true, cell });
  const usage = usageOutcome(client, streamed, result);
  if (!usage.usage && client !== GEMINI) {
    assert.ok(!Object.values(usage).some(count), 'the caller must receive complete token usage');
  }
  // Messages requires counts even when the provider gave none. Responses
  // likewise has required detail fields which default to zero.
  if (client === MESSAGES && !nativeUsage.usage) {
    assert.ok(usage.inputTokens === 0 && usage.outputTokens === 0 && usage.cachedTokens == null && usage.cacheWriteTokens == null
      && usage.reasoningTokens == null, 'unknown usage must be reported as zero on Messages');
    assertDisclosure(losses, 'usage_unknown', '0');
  } else assert.ok(nativeUsage.usage === usage.usage, 'the caller must receive token usage');
  if (nativeUsage.usage || client === GEMINI) {
    assert.ok(usage.inputTokens === nativeUsage.inputTokens, 'the caller must receive input token usage');
    assert.ok(usage.outputTokens === nativeUsage.outputTokens, 'the caller must receive generated token usage');
    assert.ok(usage.totalTokens === nativeUsage.totalTokens, 'the caller must receive total token usage');
    // A reported reasoning overcount is clamped to output on the public wire.
    // Keep the raw count for the separate reasoning-exhaustion proof.
    const reasoning = nativeUsage.reasoningTokens;
    const matches = (actualCount, expectedCount) => actualCount === expectedCount ||
      (client === RESPONSES && expectedCount == null && actualCount === 0);
    assert.ok(matches(usage.reasoningTokens, reasoning > nativeUsage.outputTokens ? nativeUsage.outputTokens : reasoning),
      'the caller must receive reasoning token usage');
    assert.ok(matches(usage.cachedTokens, nativeUsage.cachedTokens), 'the caller must receive cached token usage');
    if (client === GEMINI) assert.ok(usage.toolTokens === nativeUsage.toolTokens, 'the caller must receive tool prompt token usage');
    else assert.ok(matches(usage.cacheWriteTokens, nativeUsage.cacheWriteTokens), 'the caller must receive cache write token usage');
  }
  return { usage, nativeUsage };
}
