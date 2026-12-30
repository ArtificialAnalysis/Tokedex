import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { PROVIDER_DESCRIPTORS } from '@tokedex/engine';
import { repositoryRoot } from './authority.mjs';
import { chatContent } from './live-agent.mjs';
import { packageProvenance } from './provenance.mjs';

import { awsEventStreamString, decodeAwsEventStream } from '@tokedex/core/provider-utils';

const hosts = JSON.parse(readFileSync(new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url), 'utf8')).openAiCompatibleHosts;

/** The installed origin with its tenant slots (Azure's `{resource}`) filled from the credentials. */
export function resolvedOrigin(cell, credentials = {}) {
  return cell.providerApiOrigin.replace(/\{([a-z][a-zA-Z0-9]*)\}/gu, (_template, slot) => {
    const reference = cell.slotResolverRefs?.[slot]?.reference;
    assert.ok(reference !== undefined, `origin slot ${slot} has no resolver`);
    const value = credentials[reference];
    assert.ok(typeof value === 'string' && new RegExp(cell.slots[slot].pattern, 'u').test(value), `${reference} must satisfy the ${slot} slot grammar`);
    return value;
  });
}

function operationPath(cell, streamed, origin = cell.providerApiOrigin) {
  const base = new URL(origin).pathname.replace(/\/$/u, '');
  const model = (cell.modelPathSegments ?? [cell.upstreamModelId]).map(encodeURIComponent).join('/');
  // A reviewed path may carry its query (Vertex streams with `?alt=sse`); a dispatch is checked by its path.
  if (cell.nativeTransport) return base + cell.nativeTransport.basePath + (streamed ? cell.nativeTransport.streamPath ?? cell.nativeTransport.requestPath : cell.nativeTransport.requestPath).replaceAll('{model}', model).replace(/\?.*$/u, '');
  if (cell.dialect === 'google.generate-content') return `${base}/v1beta/models/${model}:${streamed ? 'streamGenerateContent' : 'generateContent'}`;
  if (cell.dialect === 'anthropic.messages') return `${base}/v1/messages`;
  if (cell.dialect === 'cohere.chat') return `${base}/v2/chat`;
  const prefix = hosts.find((host) => host.providerId === cell.providerId)?.pathPrefix ?? '/v1';
  assert.ok(['openai.responses', 'openai.chat-completions'].includes(cell.dialect), 'qualification requires a reviewed native operation');
  return base + prefix + (cell.dialect === 'openai.responses' ? '/responses' : '/chat/completions');
}

/** Save the attempted cell before dispatch, and stop when its frozen package moved. */
export async function checkpointLiveInvocation(report, record, language, persist, environment = process.env) {
  record.disposition = 'in-progress';
  await persist();
  const current = await packageProvenance([language], environment, report.packages?.rust?.consumerSurface ?? 'sdk');
  const changed = (language === 'typescript' ? ['typescript'] : [language, 'catalogue'])
    .filter((name) => JSON.stringify(current[name]) !== JSON.stringify(report.packages?.[name]));
  if (changed.length === 0) return;
  const interruption = { at: new Date().toISOString(), reason: 'frozen-package-changed', language, packages: changed };
  record.disposition = 'interrupted';
  record.interruption = interruption;
  report.interruption = interruption;
  report.passed = false;
  await persist();
  throw new Error(`qualification stopped: frozen ${changed.join(', ')} package changed`);
}

/**
 * The requests that dispatched the cell: a token exchange at its reviewed token
 * endpoint, which precedes a dispatch to a host that exchanges its key
 * (Vertex), is none.
 */
export const dispatchesOf = (cell, requests) => cell.tokenEndpoint === undefined ? requests : requests.filter((request) => request.url !== cell.tokenEndpoint);

/** Attribute successful and rejected dispatches to the same reviewed definition. */
export function assertLiveDispatch(cell, allRequests, maximum = 1, streamed = false, credentials = {}) {
  const requests = dispatchesOf(cell, allRequests);
  assert.ok(requests.length <= maximum, 'qualification exceeded its dispatch bound');
  const origin = requests.length === 0 ? undefined : resolvedOrigin(cell, credentials);
  for (const request of requests) {
    assert.equal(new URL(request.url).origin, new URL(origin).origin, 'dispatch must use the selected installed origin');
    assert.equal(new URL(request.url).pathname, operationPath(cell, streamed, origin), 'dispatch must use the selected installed operation path');
    if (cell.dialect === 'google.generate-content') assert.ok(decodeURIComponent(request.url).includes(`/models/${cell.upstreamModelId}:`));
    // A host that takes the model in the path (Bedrock's InvokeModel and Converse) carries none in the body; the path check above names it.
    else if (cell.nativeTransport?.messagesEnvelope?.model === 'path' || cell.dialect === 'bedrock.converse') assert.equal(request.body.model, undefined, 'a path-addressed host must not repeat the model in the body');
    else assert.equal(request.body.model, cell.upstreamModelId, 'dispatch must use the selected installed deployment');
    // On a shared endpoint the path alone cannot prove which mode was sent.
    // Check before attributing a deadline or refusal to the provider.
    const stream = request.body.stream;
    if (cell.dialect === 'google.generate-content' || cell.dialect === 'bedrock.converse' || cell.nativeTransport?.messagesEnvelope?.stream === 'path') {
      assert.ok(stream === undefined, 'a path-addressed stream must not repeat the stream flag in the body');
    } else if (streamed) assert.ok(stream === true, 'the provider was not asked to stream');
    else assert.ok(stream === undefined || stream === false, 'a buffered dispatch must omit stream or set it to false');
  }
  return requests.length === 0 ? undefined : cell.deploymentId;
}

/** Distinguish observed HTTP refusals from failures after a successful transport. */
export function classifyLiveFailure(error, requests = [], { successfulInvocation = false } = {}) {
  const statuses = requests.map((request) => request.status).filter(Number.isInteger);
  if (statuses.some((status) => status >= 400)) return 'provider-rejection';
  if (successfulInvocation) return 'qualification-failure';
  // A call past its deadline timed out whether or not its response had begun, as the gateway's own deadline reports it.
  if (error?.kind === 'Network' && error.subkind === 'Timeout') return 'timeout';
  if (error?.kind === 'Network' && ['ConnectionRefused', 'DnsFailure'].includes(error.subkind)
    && !Number.isInteger(requests.at(-1)?.status)) return 'network-unavailable';
  if (statuses.some((status) => status >= 200 && status < 300)) return 'response-protocol-failure';
  return 'sdk-failure';
}

export function selectedSecrets(source, names) {
  const result = {};
  for (const line of source.split(/\r?\n/u)) {
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line.trim());
    if (match === null || !names.has(match[1])) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value); }
      catch { throw new Error('selected credential has invalid quoted encoding'); }
    } else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

export function redact(value, secrets) {
  if (typeof value === 'string') {
    for (const secret of secrets) if (secret.length > 0) value = value.replaceAll(secret, '<redacted>');
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, secrets), redact(item, secrets)]));
  return value;
}

export function nativeFrames(captured, streamed) {
  assert.equal(captured.complete, true, 'native capture must reach EOF within its byte limit');
  if (!streamed) return [JSON.parse(captured.text)];
  if (captured.base64 !== undefined) {
    return decodeAwsEventStream(Buffer.from(captured.base64, 'base64')).map((message) => {
      const exception = awsEventStreamString(message, ':exception-type');
      if (exception !== undefined) return { error: { type: exception } };
      const type = awsEventStreamString(message, ':event-type');
      const payload = JSON.parse(Buffer.from(message.payload).toString('utf8'));
      // InvokeModel wraps each Messages event in a chunk; Converse names its own events.
      return type === 'chunk' ? JSON.parse(Buffer.from(payload.bytes, 'base64').toString('utf8')) : { [type]: payload };
    });
  }
  return captured.text.split(/\r?\n\r?\n/u).flatMap((frame) => {
    const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    return data === '' || data === '[DONE]' ? [] : [JSON.parse(data)];
  });
}

const parsedArguments = (value) => {
  if (typeof value !== 'string') return value;
  try { return value === '' ? {} : JSON.parse(value); }
  catch { return value; }
};
const toolCall = (id, name, argumentsValue) => ({ ...(typeof id === 'string' ? { id } : {}), name, arguments: parsedArguments(argumentsValue) });
const compact = (value) => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

/** Independent, selected native fields; opaque thinking/replay bytes never enter evidence. */
function nativeResponseFields(captured, dialect, streamed) {
  const events = nativeFrames(captured, streamed);
  let id, model, text = '', usage, toolCalls = [], finishReason, terminal = false;
  if (dialect === 'openai.chat-completions') {
    const fragments = new Map();
    for (const event of events) {
      id ??= event.id;
      model ??= event.model;
      const choice = event.choices?.[0];
      const message = streamed ? choice?.delta : choice?.message;
      text += chatContent(message?.content).text;
      for (const [offset, call] of (message?.tool_calls ?? []).entries()) {
        const index = call.index ?? offset;
        const prior = fragments.get(index) ?? { id: '', name: '', arguments: '' };
        fragments.set(index, { id: prior.id + (call.id ?? ''), name: prior.name + (call.function?.name ?? ''), arguments: prior.arguments + (call.function?.arguments ?? '') });
      }
      if (choice?.finish_reason != null) { finishReason = choice.finish_reason; terminal = true; }
      if (event.usage != null) usage = compact({ inputTokens: event.usage.prompt_tokens, outputTokens: event.usage.total_tokens !== undefined && event.usage.prompt_tokens !== undefined ? event.usage.total_tokens - event.usage.prompt_tokens : event.usage.completion_tokens, totalTokens: event.usage.total_tokens, cachedInputTokens: event.usage.prompt_tokens_details?.cached_tokens, reasoningOutputTokens: event.usage.completion_tokens_details?.reasoning_tokens });
    }
    toolCalls = [...fragments.entries()].sort(([left], [right]) => left - right).map(([, call]) => toolCall(call.id || undefined, call.name, call.arguments));
  } else if (dialect === 'openai.responses') {
    const response = streamed ? events.findLast((event) => ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type))?.response : events[0];
    id = response?.id;
    model = response?.model;
    const output = response?.output ?? [];
    text = output.flatMap((item) => item.type === 'message' ? (item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text) : []).join('');
    if (response === undefined) text = events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join('');
    toolCalls = output.filter((item) => item.type === 'function_call').map((item) => toolCall(item.call_id, item.name, item.arguments));
    terminal = ['completed', 'incomplete', 'failed'].includes(response?.status);
    finishReason = response?.status === 'failed' ? 'error' : response?.incomplete_details?.reason === 'max_output_tokens' ? 'length' : response?.incomplete_details?.reason === 'content_filter' ? 'content_filter' : toolCalls.length > 0 ? 'tool_calls' : 'stop';
    if (response?.usage != null) usage = compact({ inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens, totalTokens: response.usage.total_tokens, cachedInputTokens: response.usage.input_tokens_details?.cached_tokens, reasoningOutputTokens: response.usage.output_tokens_details?.reasoning_tokens });
  } else if (dialect === 'anthropic.messages') {
    const blocks = new Map();
    let nativeUsage = {}, stopReason;
    for (const event of events) {
      const message = streamed ? event.message : event;
      id ??= message?.id;
      model ??= message?.model;
      nativeUsage = { ...nativeUsage, ...message?.usage, ...event.usage };
      stopReason = event.delta?.stop_reason ?? message?.stop_reason ?? stopReason;
      if (streamed) {
        if (event.type === 'content_block_start') blocks.set(event.index, { ...event.content_block, argumentText: '' });
        if (event.type === 'content_block_delta') {
          const block = blocks.get(event.index);
          if (block?.type === 'text' && event.delta?.type === 'text_delta') block.text += event.delta.text;
          if (block?.type === 'tool_use' && event.delta?.type === 'input_json_delta') block.argumentText += event.delta.partial_json;
        }
      } else for (const [index, block] of (message.content ?? []).entries()) blocks.set(index, block);
      terminal ||= streamed ? event.type === 'message_stop' : message.type === 'message' && message.stop_reason != null;
    }
    if (streamed) assert.equal(terminal, true, 'native Messages stream did not complete');
    const ordered = [...blocks.entries()].sort(([left], [right]) => left - right).map(([, block]) => block);
    text = ordered.filter((block) => block.type === 'text').map((block) => block.text).join('');
    toolCalls = ordered.filter((block) => block.type === 'tool_use').map((block) => toolCall(block.id, block.name, block.argumentText || block.input));
    if (nativeUsage.input_tokens !== undefined && nativeUsage.output_tokens !== undefined) {
      const inputTokens = nativeUsage.input_tokens + (nativeUsage.cache_read_input_tokens ?? 0) + (nativeUsage.cache_creation_input_tokens ?? 0);
      usage = compact({ inputTokens, outputTokens: nativeUsage.output_tokens, totalTokens: inputTokens + nativeUsage.output_tokens, cachedInputTokens: nativeUsage.cache_read_input_tokens, cacheCreationInputTokens: nativeUsage.cache_creation_input_tokens, reasoningOutputTokens: nativeUsage.output_tokens_details?.thinking_tokens });
    }
    finishReason = ['max_tokens', 'model_context_window_exceeded', 'schema_enforcement_failed'].includes(stopReason) ? 'length' : stopReason === 'tool_use' ? 'tool_calls' : stopReason === 'refusal' ? 'content_filter' : 'stop';
  } else {
    assert.equal(dialect, 'google.generate-content', 'answer capture requires an explicit native dialect');
    let nativeUsage;
    for (const event of events) {
      id ??= event.responseId;
      model ??= event.modelVersion;
      const candidate = event.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (!part.thought && typeof part.text === 'string') text += part.text;
        if (part.functionCall) toolCalls.push(toolCall(part.functionCall.id, part.functionCall.name, part.functionCall.args));
      }
      if (candidate?.finishReason !== undefined) { finishReason = candidate.finishReason; terminal = true; }
      if (event.usageMetadata) nativeUsage = event.usageMetadata;
    }
    if (nativeUsage) {
      let inputTokens = nativeUsage.promptTokenCount === undefined ? undefined : nativeUsage.promptTokenCount + (nativeUsage.toolUsePromptTokenCount ?? 0);
      let outputTokens = nativeUsage.candidatesTokenCount === undefined ? undefined : nativeUsage.candidatesTokenCount + (nativeUsage.thoughtsTokenCount ?? 0);
      if (nativeUsage.totalTokenCount !== undefined) {
        if (inputTokens === undefined && outputTokens !== undefined) inputTokens = nativeUsage.totalTokenCount - outputTokens;
        if (outputTokens === undefined && inputTokens !== undefined) outputTokens = nativeUsage.totalTokenCount - inputTokens;
      }
      usage = compact({ inputTokens, outputTokens, totalTokens: nativeUsage.totalTokenCount ?? (inputTokens === undefined || outputTokens === undefined ? undefined : inputTokens + outputTokens), cachedInputTokens: nativeUsage.cachedContentTokenCount, reasoningOutputTokens: nativeUsage.thoughtsTokenCount });
    }
    if (finishReason === 'MAX_TOKENS') finishReason = 'length';
    else if (finishReason === 'STOP') finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
    else if (['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION'].includes(finishReason)) finishReason = 'content_filter';
    else finishReason = 'error';
  }
  assert.equal(typeof text, 'string', 'native answer must be text');
  return { id, model, text, usage, toolCalls, finishReason, terminal };
}

/** Public evidence contains the visible answer; opaque native state stays private. */
export function nativeResponseEvidence(captured, dialect, streamed, sdkText, secrets = []) {
  const native = nativeResponseFields(captured, dialect, streamed);
  const digest = (text) => createHash('sha256').update(text).digest('hex');
  const body = captured.base64 === undefined ? Buffer.from(captured.text) : Buffer.from(captured.base64, 'base64');
  return { captureMode: 'buffered-after-http-content-decoding', streamTimingQualified: false, status: captured.status, headers: captured.headers, bodySha256: digest(body), bodyBytes: body.length, answerText: redact(native.text, secrets), answerSha256: digest(native.text), answerLength: native.text.length, sdkTextSha256: digest(sdkText), exactSdkTextMatch: native.text === sdkText };
}

/** Compare a public Chat response with its own upstream response, never another sample. */
export function assertNativeChatResponse(captured, dialect, streamed, response, secrets = [], { identity = true } = {}) {
  const native = nativeResponseFields(captured, dialect, streamed);
  assert.equal(native.terminal, true, 'native response must have a terminal reason');
  assert.equal(response.text, native.text, 'SDK text differs from the same native response');
  if (identity && native.id !== undefined) assert.equal(response.id, native.id, 'SDK id differs from the same native response');
  if (identity && native.model !== undefined) assert.equal(response.model, native.model, 'SDK model differs from the same native response');
  assert.ok(native.usage !== undefined, 'native response must report usage for this qualification');
  for (const [field, value] of Object.entries(native.usage)) assert.equal(response.usage?.[field], value, `SDK usage.${field} differs from the same native response`);
  assert.equal(response.finishReason, native.finishReason, 'SDK terminal reason differs from the same native response');
  assert.equal(response.toolCalls.length, native.toolCalls.length, 'SDK tool calls differ from the same native response');
  for (const [index, call] of native.toolCalls.entries()) {
    const actual = response.toolCalls[index];
    if (call.id !== undefined) assert.equal(actual.id, call.id, 'SDK tool id differs from the same native response');
    assert.equal(actual.name, call.name, 'SDK tool name differs from the same native response');
    assert.deepEqual(actual.arguments, call.arguments, 'SDK tool arguments differ from the same native response');
  }
  return { ...nativeResponseEvidence(captured, dialect, streamed, response.text, secrets), exactSdkIdMatch: !identity || native.id === undefined ? null : true, exactSdkModelMatch: !identity || native.model === undefined ? null : true, exactSdkUsageMatch: true, exactSdkToolCallsMatch: true, exactSdkTerminalMatch: true };
}

/** Preserve a bounded operator diagnosis without retaining arbitrary body fields. */
export function uploadFailureEvidence(text, secrets = []) {
  let body;
  try { body = JSON.parse(text); }
  catch { return { format: 'non-json' }; }
  const selected = {};
  for (const name of ['code', 'error', 'message']) {
    if (typeof body?.[name] === 'string') selected[name] = redact(body[name], secrets).slice(0, 2000);
  }
  if (body?.error !== null && typeof body?.error === 'object') {
    selected.error = Object.fromEntries(['type', 'code', 'message'].flatMap((name) => typeof body.error[name] === 'string' ? [[name, redact(body.error[name], secrets).slice(0, 2000)]] : []));
  }
  return { format: 'json', ...selected };
}

/** The variables live calls of these cells may read: each key, its companions and aliases, and each tenant slot. */
export function liveCredentialNames(cells) {
  const names = new Set(cells.flatMap((cell) => [cell.credential, ...(cell.companions?.required ?? []), ...(cell.companions?.optional ?? []),
    ...Object.values(cell.slotResolverRefs ?? {}).map((ref) => ref.reference)]));
  for (const descriptor of Object.values(PROVIDER_DESCRIPTORS).filter((entry) => names.has(entry.defaultEnvVar)))
    for (const alias of descriptor.defaultEnvVarAliases ?? []) names.add(alias);
  return names;
}

export async function liveCredentials(cells, file, base = process.env) {
  const names = liveCredentialNames(cells);
  const descriptors = Object.values(PROVIDER_DESCRIPTORS).filter((descriptor) => names.has(descriptor.defaultEnvVar));
  const environment = { ...base };
  if (file !== undefined) {
    for (const [name, value] of Object.entries(selectedSecrets(await readFile(file, 'utf8'), names))) if (!environment[name]) environment[name] = value;
  }
  for (const descriptor of descriptors) {
    if (!environment[descriptor.defaultEnvVar]) {
      const alias = descriptor.defaultEnvVarAliases?.find((alias) => environment[alias]);
      if (alias !== undefined) environment[descriptor.defaultEnvVar] = environment[alias];
    }
  }
  return { environment, credentials: Object.fromEntries([...names].map((name) => [name, environment[name]])) };
}

export async function sourceProvenance() {
  const run = promisify(execFile);
  const sourceRevision = (await run('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' })).stdout.trim();
  const sourceDiff = (await run('git', ['diff', '--binary', 'HEAD'], { cwd: repositoryRoot, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })).stdout;
  const untracked = (await run('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: repositoryRoot, encoding: 'utf8' })).stdout.split('\0').filter(Boolean).sort();
  const untrackedHash = createHash('sha256');
  for (const path of untracked) {
    untrackedHash.update(path).update('\0').update(await readFile(join(repositoryRoot, path))).update('\0');
  }
  return { sourceRevision, workingDiffDigest: createHash('sha256').update(sourceDiff).digest('hex'), untrackedSourceDigest: untrackedHash.digest('hex') };
}

export function opaqueDigests(value, key = '') {
  const opaque = (text) => ({ sha256: createHash('sha256').update(text).digest('hex'), length: text.length });
  if (typeof value === 'string' && /^(?:encrypted_content|encryptedContent|signature|thoughtSignature|thought_signature|reasoningSignature|reasoning_signature)$/u.test(key)) return opaque(value);
  if (Array.isArray(value)) return value.map((item) => opaqueDigests(item));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
    name === 'data' && typeof item === 'string' && ['anthropic.redacted_thinking', 'redacted_thinking'].includes(value.type)
      ? opaque(item) : opaqueDigests(item, name),
  ]));
  return value;
}
