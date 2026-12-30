import { z } from '../../typescript/node_modules/zod/index.js';
import { ProviderError, isCredentialFault, tool } from '@tokedex/core';
import { nativeCallIds, substituteNativeCallId } from './native-history.mjs';

function restate(value) {
  if (Array.isArray(value)) return value.map(restate);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, restate(child)]));
  return value;
}

/** Transport and observations shared by internal and public qualification commands. */
export function createScenarioConsumer(configuration, createClient) {
  if (configuration.manualClock === true && configuration.live === true) throw new Error('manual clock requires recorded transport');
  let current;
  let client;
  let constructorError;
  const transport = async (source, init) => {
    const { input, requests } = current;
    return dispatch(source, init, input, requests, () => current.fixtureIndex++);
  };
  try {
    client = createClient({ ...configuration, fetch: transport, observer(event) {
      current.lifecycle.push({ stage: event.stage, provider: event.providerName, model: event.model, attempt: event.attempt, routeIndex: event.routeIndex, routeTags: event.routeTags,
        ...(event.route?.deploymentId === undefined ? {} : { deploymentId: event.route.deploymentId }),
        ...(event.error === undefined ? {} : { error: { kind: event.error.kind, subkind: event.error.subkind,
          ...(event.error.kind === 'Provider' && hasInsufficientBalance(event.error) ? { insufficientBalance: true } : {}) } }),
      });
    } });
  } catch (error) { constructorError = error; }
  return async (input) => {
  const requests = [];
  const lifecycle = [];
  const decisions = [];
  const answerLosses = [];
  const admissions = [];
  const served = [];
  let toolExecutions = 0;
  current = { input, requests, lifecycle, fixtureIndex: 0 };
  try {
    if (constructorError !== undefined) throw constructorError;
    let previous;
    let previousNativeCallId;
    let previousOutput = [];
    const invoke = async (step) => {
      const value = substituteNativeCallId(step.input ?? {}, previousNativeCallId);
      if (value.previousResponseId === '$previous') value.previousResponseId = previous;
      if (value.previous_response_id === '$previous') value.previous_response_id = previous;
      if (Array.isArray(value.input)) value.input = value.input.flatMap((item) => item === '$transcript' ? previousOutput : [item]);
      if (Array.isArray(value.input)) value.input = value.input.map((item) => {
        if (item !== '$unsignedCall') return item;
        const { providerState: _providerState, ...call } = previousOutput.find((output) => output.type === 'function_call');
        return call;
      });
      if (Array.isArray(value.input)) value.input = value.input.map((item) => item?.callId === '$callId' ? { ...item, callId: previousOutput.find((output) => output.type === 'function_call')?.callId } : item);
      const admission = step.admission ?? input.admission;
      const manualDeadline = input.manualClock === true ? new AbortController() : undefined;
      let elapsedMs = 0;
      const deadline = manualDeadline?.signal ?? AbortSignal.timeout(step.timeoutMs ?? input.timeoutMs ?? 120_000);
      const options = {
        ...(input.coreProvider === undefined ? {} : {promptCacheScope: step.promptCacheScope ?? input.promptCacheScope}),
        ...((step.nativeHeaders ?? input.nativeHeaders) === undefined ? {} : { headers: step.nativeHeaders ?? input.nativeHeaders }),
        signal: step.cancel === true || input.cancel === true ? AbortSignal.abort() : input.signal === undefined ? deadline : AbortSignal.any([deadline, input.signal]),
        ...((step.fidelity ?? input.fidelity) === undefined ? {} : { fidelity: step.fidelity ?? input.fidelity }),
        ...((step.providers ?? input.providers) === undefined ? {} : { providers: step.providers ?? input.providers }),
        ...((step.providerOrder ?? input.providerOrder) === undefined ? {} : { providerOrder: step.providerOrder ?? input.providerOrder }),
        onServed: ({ provider, upstreamModel, deployment }) => served.push({ provider, upstreamModel, deployment }),
        ...(step.observeFidelity === true || input.observeFidelity === true ? { onFidelityDecision: (decision) => decisions.push(structuredClone(decision)) } : {}),
        ...(input.observeAnswer === true ? { onResponseProjectionReport: ({ degradations }) => {
          for (const { code, action, target } of degradations) {
            if (code.startsWith('provider.degradation.answer.')) answerLosses.push({ code, action, target });
          }
        } } : {}),
        ...(admission === undefined ? {} : { admitFidelity: async (offered) => {
          const observation = { decision: structuredClone(offered), dispatches: requests.length };
          admissions.push(observation);
          if (admission.mode === 'async-accept') {
            await new Promise((resolve) => setTimeout(resolve, admission.delayMs ?? 5));
            observation.dispatchesBeforeResolve = requests.length;
          }
          if (admission.mode === 'veto' && admissions.length >= (admission.vetoAt ?? 1)) {
            throw admission.retryableVeto === true
              ? new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', message: 'fixture admission veto', provider: 'fixture-provider', model: 'fixture-model' })
              : new Error('fixture admission veto');
          }
          if (admission.mode === 'raise-strict') return { ...offered, policy: 'strict' };
          if (admission.mode === 'weaken') return { ...offered, policy: 'best_effort' };
          if (admission.mode === 'erase-losses') return { ...offered, degradations: [], issues: [], fidelity: 'native' };
          if (admission.mode === 'mutate') { offered.degradations.length = 0; return; }
          if (admission.mode === 'restated') return restate(offered);
        } }),
      };
      if (configuration.coreProvider !== undefined && admission === undefined && (step.observeFidelity === true || input.observeFidelity === true)) {
        options.admitFidelity = (decision) => { decisions.push(structuredClone(decision)); };
      }
      const lookup = () => tool({ name:'lookup', description:'Look up one fixture key.', parameters:z.object({key:z.string()}), execute:async ()=> {
        toolExecutions++;
        if (manualDeadline !== undefined) {
          elapsedMs += value.toolDelayMs ?? 0;
          if (elapsedMs >= (step.timeoutMs ?? input.timeoutMs)) manualDeadline.abort(new DOMException('fixture deadline', 'TimeoutError'));
        } else if (value.toolDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, value.toolDelayMs));
        return 'fixture answer';
      } });
      if (value.tools === '$lookup') value.tools = [lookup()];
      const result = await client(step.operation, value, options, lookup);
      const response = result?.responses?.[0] ?? result;
      const terminal = Array.isArray(result) ? result.map((event) => event.event ?? event).findLast((event) => event.response)?.response : undefined;
      previous = response?.id ?? terminal?.id ?? previous;
      previousOutput = response?.output ?? terminal?.output ?? previousOutput;
      if (step.operation.startsWith('native.')) previousNativeCallId = nativeCallIds(step.operation, result).length > 0 ? nativeCallIds(step.operation, result) : previousNativeCallId;
      return result;
    };
    const result = input.calls === undefined ? await invoke(input) : await (async () => { const results = []; for (const step of input.calls) results.push(await invoke(step)); return results; })();
    return { ok: true, result, requests, lifecycle, decisions, admissions, toolExecutions, served,
      ...(input.observeAnswer === true ? { answerLosses } : {}) };
  } catch (error) {
    const data = error.data ?? error;
    const projectionReport = error.responseProjectionReport ?? error.body?.['x-tokedex-fidelity-v1'];
    return { ok: false, error: { kind: error.kind ?? data.kind ?? error.name,
      ...((error.subkind ?? data.subkind) === undefined ? {} : { subkind: error.subkind ?? data.subkind }),
      ...(error.code === undefined ? {} : { code: error.code }), message: error.message,
      ...(typeof error.status === 'number' ? { status: error.status } : {}),
      ...(projectionReport === undefined ? {} : { projectionReport }),
      ...(error.phase === undefined ? {} : { phase: error.phase }), ...(error.issues === undefined ? {} : { issues: error.issues }),
      ...(data.kind !== 'Provider' ? {} : { isCredentialFault: isCredentialFault(data), ...(data.credentialFault === undefined ? {} : { credentialFault: data.credentialFault }), ...(data.clientSafeDetail === undefined ? {} : { clientSafeDetail: data.clientSafeDetail }) }), ...(data.retryAfterMs === undefined ? {} : { retryAfterMs: data.retryAfterMs }),
      // Google's RetryInfo, from the upstream body the SDK already read within its own bound.
      ...(retryInfoMs(data.upstream?.body) === undefined ? {} : { retryHintMs: retryInfoMs(data.upstream?.body) }),
      // The provider's own message, as every SDK keeps it, whatever the SDK's own message says.
      ...(typeof data.upstream?.message === 'string' ? { upstreamMessage: data.upstream.message } : {}) }, requests, lifecycle, decisions, admissions, toolExecutions };
  }
  };
}

/** The longest wait a retry hint may name: an hour. */
export const RETRY_HINT_MAX_MS = 3_600_000;
const bounded = (ms) => Number.isFinite(ms) && ms >= 0 ? Math.min(Math.round(ms), RETRY_HINT_MAX_MS) : undefined;
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

/** A Retry-After header (delay seconds, or an HTTP date) in ms from `now`, bounded; undefined when it is neither. */
export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (/^\d{1,7}$/u.test(text)) return bounded(Number(text) * 1_000);
  if (IMF_FIXDATE.test(text)) return bounded(Math.max(0, Date.parse(text) - now));
  return undefined;
}

/** Google's `google.rpc.RetryInfo.retryDelay` (`"37s"`) in an error body, in ms and bounded, or undefined. */
export function retryInfoMs(text) {
  if (typeof text !== 'string') return undefined;
  let body;
  try { body = JSON.parse(text); } catch { return undefined; }
  const errors = (Array.isArray(body) ? body : [body]).map((entry) => entry?.error).filter((error) => error !== null && typeof error === 'object');
  for (const error of errors) {
    for (const detail of Array.isArray(error.details) ? error.details : []) {
      const delay = typeof detail?.retryDelay === 'string' ? /^(\d{1,7}(?:\.\d{1,9})?)s$/u.exec(detail.retryDelay) : null;
      if (typeof detail?.['@type'] === 'string' && detail['@type'].endsWith('google.rpc.RetryInfo') && delay !== null) return bounded(Number(delay[1]) * 1_000);
    }
  }
  return undefined;
}

export function hasInsufficientBalance(error) {
  return error?.insufficientBalance === true || error?.code === 'insufficient_balance'
    || [error?.message, error?.upstreamMessage].some((text) => /\binsufficient[ _-]+balance\b/iu.test(text ?? ''));
}

export async function dispatch(source, init, input, requests, nextFixture) {
    const request = source instanceof Request ? source : new Request(source, init);
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0].toLowerCase();
    const body = mediaType === 'application/json' && request.body !== null ? await request.clone().json() : null;
    const fields = input.live ? ['anthropic-beta', 'content-type'] : ['anthropic-beta', 'content-type', 'x-session-affinity', 'x-grok-conv-id'];
    const recorded = { method: request.method, url: request.url, body, headerNames: [...request.headers.keys()].sort(), headers: Object.fromEntries(fields.flatMap((key) => request.headers.has(key) ? [[key, request.headers.get(key)]] : [])) };
    const index = requests.push(recorded) - 1;
    const progress = input.captureNativeResponse === true ? input.onTransport : undefined;
    progress?.('dispatch', index);
    const response = await dispatchResponse(request, input, recorded, nextFixture);
    if (input.captureNativeResponse !== true) return response;
    progress?.('response', index);
    const captured = { status: response.status, headers: Object.fromEntries(['content-type', 'x-request-id', 'request-id'].flatMap((name) => response.headers.has(name) ? [[name, response.headers.get(name)]] : [])), text: '', complete: false };
    recorded.nativeResponse = captured;
    const chunks = [];
    let size = 0;
    // Capture buffers the whole body before returning it to the caller. Only
    // this loop waits on upstream bytes, even when the caller is streaming.
    if (response.body !== null) {
      progress?.('waiting', index);
      try {
        for await (const chunk of response.body) {
          if (chunk.byteLength) progress?.('progress', index);
          size += chunk.byteLength;
          if (size > 16 * 1024 * 1024) throw new Error('native capture exceeds byte limit');
          chunks.push(chunk);
          progress?.('waiting', index);
        }
      } catch (error) {
        progress?.('interrupted', index);
        throw error;
      }
    }
    progress?.('complete', index);
    const bytes = Buffer.concat(chunks);
    if (response.headers.get('content-type')?.includes('application/vnd.amazon.eventstream')) captured.base64 = bytes.toString('base64');
    else captured.text = bytes.toString('utf8');
    captured.complete = true;
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function dispatchResponse(request, input, recorded, nextFixture) {
    if (input.live === true) {
      const response = await fetch(request);
      recorded.status = response.status;
      recorded.requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
      // How long a refusing provider asked to wait, for live-cell.mjs retryDelay:
      // only a parsed, bounded number, never the header's text, and no body read.
      const retryHintMs = retryAfterMs(response.headers.get('retry-after'));
      if (retryHintMs !== undefined) recorded.retryHintMs = retryHintMs;
      if (input.recordUpstream !== true) return response;
      // A recording (agentic-record.mjs) keeps the provider's answer: its status, media type and bytes.
      const bytes = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type') ?? '';
      recorded.upstreamAnswer = { status: response.status, contentType, bytes };
      return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    const fixture = input.fixtures?.[nextFixture()];
    if (fixture === undefined) throw new Error('offline SDK consumer refuses unrecorded egress');
    // A connection that failed before any answer, as fetch rejects it.
    if (fixture.connectionFailed === true) throw new TypeError('fetch failed');
    if (fixture.wallDelayMs !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fixture.wallDelayMs);
    if (fixture.delayMs !== undefined) await abortableDelay(fixture.delayMs, request.signal);
    const headers = new Headers(fixture.headers);
    if (fixture.base64 !== undefined) return new Response(Buffer.from(fixture.base64, 'base64'), { status: fixture.status ?? 200, headers });
    if (fixture.json !== undefined) {
      headers.set('content-type', 'application/json');
      return new Response(JSON.stringify(fixture.json), { status: fixture.status ?? 200, headers });
    }
    if (!headers.has('content-type')) headers.set('content-type', 'text/event-stream');
    // Deliberately split inside UTF-8 characters and SSE records. An opening
    // connection is not evidence that the decoder handles byte boundaries.
    const bytes = new TextEncoder().encode(fixture.text ?? '');
    let offset = 0;
    const boundary = fixture.disconnectAtByte ?? fixture.stallAtByte;
    let stalled = boundary === undefined;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (!stalled && offset >= boundary) {
          if (fixture.disconnectAtByte !== undefined) throw new Error('fixture body disconnected');
          stalled = true;
          await abortableDelay(fixture.stallMs, request.signal);
        }
        if (offset >= bytes.length) { controller.close(); return; }
        const end = Math.min(offset + 7, stalled ? bytes.length : boundary, bytes.length);
        controller.enqueue(bytes.slice(offset, end));
        offset = end;
      },
    }), { status: fixture.status ?? 200, headers });
}

// A real fetch rejects, and its body errors, as soon as its signal aborts.
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
