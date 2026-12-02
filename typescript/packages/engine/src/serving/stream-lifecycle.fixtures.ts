// Stream lifecycle conformance: the scenarios every compiled host must pass,
// whether it is the SDK Router, the self-host gateway or the managed Worker.
// Each host's tests supply a `LifecycleHost` over its own public surface and
// run these scenarios on catalogue models chosen by trait, with a fetch stub
// answering every upstream call. Only node:assert is imported at run time, so
// the Worker's tests and the installed-SDK consumer load this file as it is.

import assert from 'node:assert/strict';

/** What the caller of one streamed call sees, whatever its host and dialect. */
export type Seen =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'completed'; readonly responseId?: string }
  /** The call's one terminal failure: an error frame, a refused request or a thrown error. */
  | { readonly kind: 'error' }
  | { readonly kind: 'event' };

export interface LifecycleCall {
  readonly dialect: 'chat' | 'responses';
  readonly model: string;
  readonly input: string;
  readonly previousResponseId?: string;
  readonly signal?: AbortSignal;
}

/** The parts of a reservable response-continuation store the scenarios read and count. */
export interface ReservableStore {
  get(responseId: string, ownerKey: string): Promise<unknown>;
  reserveWrite(request: never): Promise<{ commit(record: never): Promise<void>; release(): Promise<void> }>;
}

/** The stores two instances share, as replicas of one deployment do. */
export interface LifecycleStores {
  readonly responses: ReservableStore;
}

export interface LifecycleInstance {
  /**
   * One streamed call, yielding what its caller sees. A failure ends it with
   * one `error`, never a throw. Returning early abandons the call as its
   * caller would: an SDK caller breaking out, an HTTP client disconnecting.
   */
  stream(call: LifecycleCall): AsyncGenerator<Seen, void, void>;
  /** The failures the host has recorded so far, where it exposes a record of them. */
  readonly failuresRecorded?: () => number;
}

export interface LifecycleHost<Stores extends LifecycleStores = LifecycleStores> {
  createStores(): Stores;
  /** One instance on its own upstream, credentials and stores. */
  instance(options: { readonly fetch: typeof fetch; readonly credentials: Readonly<Record<string, string>>; readonly stores: Stores }): LifecycleInstance;
  /** Whose stored turns the instances read and write. */
  readonly ownerKey: string;
}

/** A served model and the credential names its deployments read. */
export interface LifecycleModel {
  readonly model: string;
  readonly credentials: readonly string[];
}

export interface LifecycleFixtures {
  /** A Chat Group with two or more deployments, each on its own credential. */
  readonly fallbackChat: LifecycleModel | undefined;
  /** A Responses Group keeping provider-native state over OpenAI Responses. */
  readonly nativeResponses: LifecycleModel | undefined;
  /** A Responses Group keeping canonical history over Chat Completions. */
  readonly canonicalResponses: LifecycleModel | undefined;
  /** Chat served on the Responses native wire. */
  readonly responsesChat: LifecycleModel | undefined;
}

interface AuthorityShape {
  readonly deploymentGroups: readonly {
    readonly enabled: boolean;
    readonly publicModelId: string;
    readonly clientDialectId: string;
    readonly deploymentIds: readonly string[];
    readonly operation: { readonly continuationPolicyId: string };
  }[];
  readonly deployments: readonly {
    readonly deploymentId: string;
    readonly credentialResolverRef: { readonly kind: string; readonly reference: string };
    readonly operations: readonly { readonly providerDialectId: string }[];
    readonly slotResolverRefs?: Readonly<Record<string, unknown>> | undefined;
  }[];
}

/** Picks each scenario's model by the traits it exercises, never by name. */
export function lifecycleFixtures(authority: AuthorityShape): LifecycleFixtures {
  const deployments = new Map(authority.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const pick = (
    admits: (group: AuthorityShape['deploymentGroups'][number]) => boolean,
    providerDialectId: string,
    minimum = 1,
  ): LifecycleModel | undefined => {
    for (const group of authority.deploymentGroups) {
      if (!group.enabled || group.deploymentIds.length < minimum || !admits(group)) continue;
      const served = group.deploymentIds.map((id) => deployments.get(id));
      if (!served.every((deployment) => deployment !== undefined
        && deployment.credentialResolverRef.kind === 'environment'
        && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
        && deployment.operations.every((operation) => operation.providerDialectId === providerDialectId))) continue;
      const credentials = [...new Set(served.map((deployment) => deployment!.credentialResolverRef.reference))];
      if (credentials.length !== served.length) continue;
      return { model: group.publicModelId, credentials };
    }
    return undefined;
  };
  return {
    fallbackChat: pick((group) => group.clientDialectId === 'openai.chat-completions', 'openai.chat-completions', 2),
    nativeResponses: pick((group) => group.clientDialectId === 'openai.responses'
      && group.operation.continuationPolicyId === 'preserve-provider-state', 'openai.responses'),
    canonicalResponses: pick((group) => group.clientDialectId === 'openai.responses'
      && group.operation.continuationPolicyId === 'canonical-history' && group.deploymentIds.length === 1, 'openai.chat-completions'),
    responsesChat: pick((group) => group.clientDialectId === 'openai.chat-completions'
      && authority.deploymentGroups.filter((candidate) => candidate.enabled && candidate.publicModelId === group.publicModelId && candidate.clientDialectId === group.clientDialectId)
        .every((candidate) => candidate.deploymentIds.every((id) => deployments.get(id)?.operations.every((operation) => operation.providerDialectId === 'openai.responses'))), 'openai.responses'),
  };
}

/** Fake keys for every credential `model` reads; nothing leaves the process. */
export function lifecycleCredentials(model: LifecycleModel): Record<string, string> {
  return Object.fromEntries(model.credentials.map((name, index) => [name, `fixture-key-${index}`]));
}

// ---------------------------------------------------------------- upstream

interface Sent {
  /** Which deployment was called: its credential, origin and upstream model. */
  readonly identity: string;
  readonly body: Record<string, unknown>;
}

export interface Upstream {
  readonly fetch: typeof fetch;
  readonly sent: Sent[];
  /** Upstream connections the client tore down before their bodies ended: a cancelled body or an aborted request. */
  readonly cancelled: () => number;
}

type Reply = (sent: Sent, sentBefore: readonly Sent[]) => ReadableStream<Uint8Array>;

export function upstream(reply: Reply): Upstream {
  const sent: Sent[] = [];
  let cancelled = 0;
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const credential = request.headers.get('authorization') ?? request.headers.get('x-api-key') ?? request.headers.get('x-goog-api-key');
    const call = { identity: `${credential} ${new URL(request.url).origin} ${String(body['model'])}`, body };
    const reader = reply(call, [...sent]).getReader();
    sent.push(call);
    let ended = false;
    let torn = false;
    const tearDown = () => {
      if (ended || torn) return;
      torn = true;
      cancelled += 1;
    };
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // A real fetch tears the connection down when its request is aborted.
        request.signal.addEventListener('abort', () => {
          tearDown();
          controller.error(request.signal.reason);
          void reader.cancel().catch(() => undefined);
        }, { once: true });
      },
      async pull(controller) {
        try {
          const step = await reader.read();
          if (step.done) {
            ended = true;
            controller.close();
          } else controller.enqueue(step.value);
        } catch (error) {
          ended = true;
          controller.error(error);
        }
      },
      cancel(reason) {
        tearDown();
        return reader.cancel(reason);
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  return { fetch: fetchStub, sent, cancelled: () => cancelled };
}

const encoder = new TextEncoder();
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

/**
 * How a dropped connection reaches the client: the body ends early, or its
 * read fails as a fetch body's does when the socket resets.
 */
type Drop = 'close' | 'error';

/** Sends `prefix`, then the connection drops before the stream's terminal event. */
export function dropped(prefix: string, drop: Drop): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        if (drop === 'close') controller.close();
        else controller.error(new TypeError('terminated', { cause: new Error('read ECONNRESET') }));
        return;
      }
      sent = true;
      controller.enqueue(encoder.encode(prefix));
    },
  });
}

/** Sends `prefix`, then stays open: an upstream that never reaches its terminal event. */
export function stalled(prefix: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(encoder.encode(prefix)) });
}

export function complete(body: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
}

export function chatChunk(id: string, delta: Record<string, unknown>, finishReason: string | null = null): string {
  return frame({ id, object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [{ index: 0, delta, finish_reason: finishReason }] });
}

export function chatStream(id: string, texts: readonly string[]): string {
  return [
    chatChunk(id, { role: 'assistant' }),
    ...texts.map((text, index) => chatChunk(id, { content: text }, index === texts.length - 1 ? 'stop' : null)),
    frame({ id, object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    'data: [DONE]\n\n',
  ].join('');
}

/** An OpenAI Responses stream: created, one text delta, then `tail`. */
export function responsesStream(id: string, text: string, tail: 'completed' | 'error' | 'open'): string {
  const created = { id, object: 'response', created_at: 1, model: 'fixture-upstream', status: 'in_progress', output: [] };
  const message = { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  return [
    frame({ type: 'response.created', sequence_number: 0, response: created }),
    frame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } }),
    frame({ type: 'response.output_text.delta', sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, delta: text, logprobs: [] }),
    ...(tail === 'completed' ? [
      frame({ type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: message }),
      frame({ type: 'response.completed', sequence_number: 4, response: { ...created, status: 'completed', output: [message], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }),
      'data: [DONE]\n\n',
    ] : tail === 'error' ? [
      frame({ type: 'error', sequence_number: 3, code: 'server_error', message: 'fixture upstream failure', param: null }),
    ] : []),
  ].join('');
}

// ---------------------------------------------------------------- reading

/**
 * What an HTTP host's caller sees in a streamed response: Chat Completions
 * chunks or Responses events. A refused request is its one error. Returning
 * early cancels the body, as a client that disconnects does.
 */
export async function* seenOverHttp(response: Response, dialect: LifecycleCall['dialect'], signal?: AbortSignal): AsyncGenerator<Seen, void, void> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    yield { kind: 'error' };
    return;
  }
  const reader = response.body.getReader();
  // An in-process HTTP handler returns a Response without fetch's automatic
  // coupling between request abort and response-body cancellation.
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  let ended = false;
  try {
    while (true) {
      if (signal?.aborted) { yield { kind: 'error' }; return; }
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch {
        // A body that fails after it started is the host breaking off the call.
        ended = true;
        yield { kind: 'error' };
        return;
      }
      if (step.done) {
        ended = true;
        if (signal?.aborted) yield { kind: 'error' };
        return;
      }
      buffer += decoder.decode(step.value, { stream: true });
      const records = buffer.replace(/\r\n/g, '\n').split('\n\n');
      buffer = records.pop() ?? '';
      for (const record of records) {
        const data = record.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (data === '' || data === '[DONE]') continue;
        yield seenIn(JSON.parse(data) as Record<string, unknown>, dialect);
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!ended) await reader.cancel().catch(() => undefined);
  }
}

function seenIn(payload: Record<string, unknown>, dialect: LifecycleCall['dialect']): Seen {
  if (dialect === 'chat') {
    if (payload['error'] !== undefined && payload['error'] !== null) return { kind: 'error' };
    const choice = (payload['choices'] as readonly Record<string, unknown>[] | undefined)?.[0];
    const content = (choice?.['delta'] as Record<string, unknown> | undefined)?.['content'];
    if (choice?.['finish_reason'] !== undefined && choice['finish_reason'] !== null) return { kind: 'completed', responseId: String(payload['id']) };
    return typeof content === 'string' && content !== '' ? { kind: 'text', text: content } : { kind: 'event' };
  }
  switch (payload['type']) {
    case 'response.output_text.delta':
      return { kind: 'text', text: String(payload['delta']) };
    case 'response.completed':
    case 'response.incomplete':
      return { kind: 'completed', responseId: String((payload['response'] as Record<string, unknown>)['id']) };
    case 'error':
    case 'response.failed':
      return { kind: 'error' };
    default:
      return { kind: 'event' };
  }
}

export const textOf = (seen: readonly Seen[]): string => seen.map((value) => (value.kind === 'text' ? value.text : '')).join('');
const count = (seen: readonly Seen[], kind: Seen['kind']): number => seen.filter((value) => value.kind === kind).length;

export async function collect(source: AsyncIterable<Seen>): Promise<Seen[]> {
  const seen: Seen[] = [];
  for await (const value of source) seen.push(value);
  return seen;
}

/** Waits for `done` while the host finishes its cleanup, without moving any clock it reads. */
export async function eventually(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(what);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function counted<Stores extends LifecycleStores>(stores: Stores): { readonly stores: Stores; readonly counts: { reserved: number; released: number; committed: number } } {
  const counts = { reserved: 0, released: 0, committed: 0 };
  const store = stores.responses;
  const responses = new Proxy(store, {
    get(target, key) {
      if (key === 'reserveWrite') {
        return async (request: never) => {
          const reservation = await target.reserveWrite(request);
          counts.reserved += 1;
          return {
            async commit(record: never) {
              await reservation.commit(record);
              counts.committed += 1;
            },
            async release() {
              counts.released += 1;
              await reservation.release();
            },
          };
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { stores: { ...stores, responses } as Stores, counts };
}

// ---------------------------------------------------------------- scenarios

/** Cancel at the host's request boundary while its upstream has sent no body. */
export async function releasesPendingHttpCallOnAbort(
  open: (fetch: typeof globalThis.fetch, signal: AbortSignal) => Promise<Response | undefined>,
  beforeAbort?: () => void,
): Promise<void> {
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const server = upstream(() => new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
  const abort = new AbortController();
  let settled = false;
  const pending = open(server.fetch, abort.signal)
    .then(async (response) => { await response?.arrayBuffer(); })
    .catch(() => undefined)
    .finally(() => { settled = true; });
  try {
    await eventually(() => server.sent.length === 1, 'the HTTP call reached its upstream');
    beforeAbort?.();
    abort.abort();
    await eventually(() => server.cancelled() === 1, 'client cancellation tears down the pending upstream exactly once');
    await eventually(() => settled, 'the cancelled HTTP call settles');
    assert.equal(server.sent.length, 1, 'cancellation does not retry');
  } finally {
    abort.abort();
    try { body?.close(); } catch { /* Already cancelled. */ }
    await pending;
  }
}

/** Cancel the actual HTTP response body, unread or after its first visible output. */
export async function releasesHttpStreamBody(
  open: (fetch: typeof globalThis.fetch) => Promise<Response>,
  consume: boolean,
  beforeCancel?: () => void,
): Promise<void> {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const server = upstream(() => new ReadableStream<Uint8Array>({ start(controller) {
    source = controller;
    controller.enqueue(encoder.encode(chatChunk('synthetic-held', { content: 'partial' })));
  } }));
  const response = await open(server.fetch);
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  try {
    if (consume) {
      const decoder = new TextDecoder();
      let seen = '';
      while (!seen.includes('partial')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        seen += decoder.decode(chunk.value, { stream: true });
      }
    }
    beforeCancel?.();
    await reader.cancel();
    await eventually(() => server.cancelled() === 1, 'HTTP body cancellation tears down its upstream exactly once');
    assert.equal(server.sent.length, 1);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    try { source?.close(); } catch { /* Already cancelled. */ }
  }
}

/** Exercise the public iterator directly: a mapping generator would queue return itself. */
export async function releasesPendingPublicStream(
  open: (fetch: typeof globalThis.fetch, signal: AbortSignal) => AsyncIterator<unknown>,
  cancellation: 'return' | 'abort' = 'return',
): Promise<void> {
  const server = upstream(() => stalled(''));
  const abort = new AbortController();
  const iterator = open(server.fetch, abort.signal);
  const pending = iterator.next().catch(() => undefined);
  let returned: Promise<unknown> | undefined;
  let returnSettled = false;
  try {
    await eventually(() => server.sent.length === 1, 'the public stream reached its upstream');
    assert.equal(server.cancelled(), 0);
    assert.ok(iterator.return !== undefined);
    if (cancellation === 'abort') {
      abort.abort();
      await eventually(() => server.cancelled() === 1, 'abort before the first chunk cancels the upstream');
      await pending;
    }
    returned = iterator.return().then(() => { returnSettled = true; });
    try {
      await eventually(() => returnSettled && server.cancelled() === 1,
        'return before the first chunk must settle and cancel the upstream without an external abort');
    } catch {
      assert.deepEqual({ returnSettled, cancelled: server.cancelled() }, { returnSettled: true, cancelled: 1 },
        'return before the first chunk must settle and cancel the upstream without an external abort');
    }
  } finally {
    // Teardown is not the proof: only the explicit abort below releases a stuck run.
    abort.abort();
    await pending;
    await returned;
    assert.equal(server.cancelled(), 1, 'explicit abort tears down the upstream during test cleanup');
  }
}

/**
 * The first deployment's connection drops before it sends anything: the
 * body ends, or its read fails. The call falls back, and only the second
 * deployment's answer reaches the caller. (What counts as visible output
 * differs by host: an HTTP Chat client sees the role frame, an SDK caller
 * does not, so the SDK's tests also drop after a role-only frame.)
 */
export async function fallsBackBeforeVisibleOutput<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel): Promise<void> {
  for (const drop of ['close', 'error'] as const) {
    const server = upstream((call, before) => before.length === 0 || call.identity === before[0]!.identity
      ? dropped('', drop)
      : complete(chatStream('chatcmpl_served', ['from the ', 'second deployment'])));
    const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores: host.createStores() });
    const seen = await collect(instance.stream({ dialect: 'chat', model: model.model, input: 'hi' }));
    assert.equal(textOf(seen), 'from the second deployment', `after a ${drop} drop`);
    assert.equal(count(seen, 'completed'), 1);
    assert.equal(count(seen, 'error'), 0);
    assert.ok(server.sent.length >= 2, 'the call reached another deployment');
    assert.notEqual(server.sent.at(-1)!.identity, server.sent[0]!.identity, 'the answer came from another deployment');
  }
}

/** Once output is visible, a dropped connection ends the call on that deployment with one error. */
export async function keepsDeploymentAfterVisibleOutput<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel): Promise<void> {
  const server = upstream((_call, before) => before.length === 0
    ? dropped(chatChunk('chatcmpl_partial', { role: 'assistant', content: 'partial' }), 'close')
    : complete(chatStream('chatcmpl_unexpected', ['unexpected'])));
  const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores: host.createStores() });
  const seen = await collect(instance.stream({ dialect: 'chat', model: model.model, input: 'hi' }));
  assert.equal(textOf(seen), 'partial');
  assert.equal(count(seen, 'completed'), 0);
  assert.equal(count(seen, 'error'), 1, 'the call ends with one error');
  assert.equal(server.sent.length, 1, 'a call that has shown output never switches deployment');
  if (instance.failuresRecorded !== undefined) assert.equal(instance.failuresRecorded(), 1, 'the failure is recorded once');
}

/** A provider's in-band error after visible output is the call's one terminal error. */
export async function endsCommittedInBandErrorOnce<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel): Promise<void> {
  const server = upstream(() => complete(responsesStream('resp_failing', 'partial', 'error')));
  const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores: host.createStores() });
  const seen = await collect(instance.stream({ dialect: 'responses', model: model.model, input: 'hi' }));
  assert.equal(textOf(seen), 'partial');
  assert.equal(count(seen, 'completed'), 0);
  assert.equal(count(seen, 'error'), 1, 'the call ends with exactly one error');
  assert.equal(server.sent.length, 1);
  if (instance.failuresRecorded !== undefined) assert.equal(instance.failuresRecorded(), 1, 'the failure is recorded once');
}

/**
 * A caller that stops after the first visible output gives back the stored
 * turn's reservation and closes the upstream body promptly: no clock moves,
 * no lease expires, and the upstream never sends its terminal event.
 */
export async function releasesOnEarlyReturn<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel): Promise<void> {
  const { stores, counts } = counted(host.createStores());
  const server = upstream(() => stalled(responsesStream('resp_stalled', 'partial', 'open')));
  const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores });
  let texts = 0;
  for await (const seen of instance.stream({ dialect: 'responses', model: model.model, input: 'hi' })) {
    if (seen.kind !== 'text') continue;
    texts += 1;
    assert.deepEqual(counts, { reserved: 1, released: 0, committed: 0 }, 'the turn holds its reservation while it streams');
    break;
  }
  assert.equal(texts, 1);
  await eventually(() => counts.released === 1, 'the abandoned call released its reservation');
  assert.deepEqual(counts, { reserved: 1, released: 1, committed: 0 });
  await eventually(() => server.cancelled() === 1, 'the abandoned call cancelled the upstream body');
  assert.equal(server.sent.length, 1);
}

/** Explicit cancellation gives back a stored turn without publishing completion. */
export async function releasesOnAbort<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel): Promise<void> {
  const { stores, counts } = counted(host.createStores());
  const server = upstream(() => stalled(responsesStream('resp_aborted', 'partial', 'open')));
  const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores });
  const controller = new AbortController();
  const seen: Seen[] = [];
  for await (const event of instance.stream({ dialect: 'responses', model: model.model, input: 'hi', signal: controller.signal })) {
    seen.push(event);
    if (event.kind === 'text') controller.abort();
  }
  assert.equal(textOf(seen), 'partial');
  assert.equal(count(seen, 'completed'), 0);
  assert.equal(count(seen, 'error'), 1);
  await eventually(() => counts.released === 1, 'the aborted call released its reservation');
  assert.deepEqual(counts, { reserved: 1, released: 1, committed: 0 });
  await eventually(() => server.cancelled() === 1, 'the aborted call cancelled the upstream body');
  assert.equal(server.sent.length, 1, 'cancellation never retries or falls back');
}

/**
 * A completed Responses stream stores its turn before the terminal event
 * reaches the caller, and another instance sharing the owner and stores
 * resumes it by id: forwarding the provider's handle for a native turn, or
 * replaying the canonical history otherwise.
 */
export async function storesBeforeTerminalAndResumes<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel, policy: 'native' | 'canonical'): Promise<void> {
  const server = upstream((_call, before) => {
    const turn = before.length === 0 ? 'first' : 'second';
    return complete(policy === 'native'
      ? responsesStream(`resp_upstream_${turn}`, `${turn} answer`, 'completed')
      : chatStream(`chatcmpl_${turn}`, [`${turn} answer`]));
  });
  const stores = host.createStores();
  const options = { fetch: server.fetch, credentials: lifecycleCredentials(model), stores };
  let completedId: string | undefined;
  for await (const seen of host.instance(options).stream({ dialect: 'responses', model: model.model, input: 'first question' })) {
    assert.notEqual(seen.kind, 'error');
    if (seen.kind !== 'completed') continue;
    completedId = seen.responseId;
    assert.ok(completedId !== undefined && await stores.responses.get(completedId, host.ownerKey), 'the turn is stored before its terminal event reaches the caller');
  }
  assert.ok(completedId !== undefined);

  const second = await collect(host.instance(options).stream({ dialect: 'responses', model: model.model, input: 'second question', previousResponseId: completedId }));
  assert.equal(count(second, 'error'), 0);
  assert.equal(count(second, 'completed'), 1);
  assert.equal(server.sent.length, 2);
  const followUp = server.sent[1]!.body;
  if (policy === 'native') {
    assert.equal(followUp['previous_response_id'], 'resp_upstream_first', 'the provider handle is forwarded');
    assert.ok(!JSON.stringify(followUp['input']).includes('first question'), 'native continuation replays no history');
  } else {
    assert.equal(followUp['previous_response_id'], undefined);
    const replayed = JSON.stringify(followUp['messages']);
    for (const part of ['first question', 'first answer', 'second question']) assert.ok(replayed.includes(part), `the replayed history carries ${part}`);
  }
}

/** Late opaque state must not delay the first visible answer or destroy the native SDK replay view. */
async function streamsBeforeLateReasoning<Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel, outcome: 'completed' | 'failed' | 'eof' = 'completed'): Promise<void> {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const id = 'resp_invented_late';
  const message = { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'early answer', annotations: [] }] };
  const reasoning = { type: 'reasoning', id: 'rs_invented_late', summary: [], encrypted_content: 'invented-late-state' };
  const server = upstream(() => new ReadableStream<Uint8Array>({ start(source) {
    controller = source;
    source.enqueue(encoder.encode([
      frame({ type: 'response.created', sequence_number: 0, response: { id, object: 'response', created_at: 1, model: 'invented-upstream', status: 'in_progress', output: [] } }),
      frame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'reasoning', id: reasoning.id, summary: [] } }),
      frame({ type: 'response.output_item.added', sequence_number: 2, output_index: 1, item: { ...message, status: 'in_progress', content: [] } }),
      frame({ type: 'response.content_part.added', sequence_number: 3, output_index: 1, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
      frame({ type: 'response.output_text.delta', sequence_number: 4, output_index: 1, item_id: message.id, content_index: 0, delta: 'early answer', logprobs: [] }),
    ].join('')));
  } }));
  const instance = host.instance({ fetch: server.fetch, credentials: lifecycleCredentials(model), stores: host.createStores() });
  const seen: Seen[] = [];
  const pending = (async () => {
    for await (const event of instance.stream({ dialect: 'chat', model: model.model, input: 'hi' })) seen.push(event);
  })();
  let closed = false;
  try {
    await eventually(() => textOf(seen).includes('early answer') || count(seen, 'error') > 0, 'text reaches the client while the provider terminal is still held');
    assert.equal(textOf(seen), 'early answer', JSON.stringify({ model, seen, sent: server.sent }));
    assert.equal(count(seen, 'completed'), 0);
    controller!.enqueue(encoder.encode([
      frame({ type: 'response.output_text.done', sequence_number: 5, output_index: 1, item_id: message.id, content_index: 0, text: 'early answer', logprobs: [] }),
      frame({ type: 'response.content_part.done', sequence_number: 6, output_index: 1, item_id: message.id, content_index: 0, part: message.content[0] }),
      frame({ type: 'response.output_item.done', sequence_number: 7, output_index: 1, item: message }),
      frame({ type: 'response.output_item.done', sequence_number: 8, output_index: 0, item: reasoning }),
      ...(outcome === 'eof' ? [] : [frame({ type: outcome === 'failed' ? 'response.failed' : 'response.completed', sequence_number: 9, response: { id, object: 'response', created_at: 1, model: 'invented-upstream', status: outcome, output: [reasoning, message], ...(outcome === 'failed' ? { error: { code: 'server_error', message: 'Invented provider failure.' } } : {}), usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } })]),
    ].join('')));
    controller!.close();
    closed = true;
    await pending;
    assert.equal(count(seen, 'error'), outcome === 'completed' ? 0 : 1);
    assert.equal(count(seen, 'completed'), outcome === 'completed' ? 1 : 0);
    assert.equal(server.sent.length, 1);
  } finally {
    if (!closed) controller?.error(new Error('fixture cleanup'));
    await pending.catch(() => undefined);
  }
}

/** Every scenario, by the fixture it needs. */
export const LIFECYCLE_SCENARIOS = [
  { name: 'streams text before late encrypted reasoning reaches its terminal', fixture: 'responsesChat', run: streamsBeforeLateReasoning },
  { name: 'ends late encrypted reasoning with one provider failure', fixture: 'responsesChat', run: <Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel) => streamsBeforeLateReasoning(host, model, 'failed') },
  { name: 'ends late encrypted reasoning with one premature EOF error', fixture: 'responsesChat', run: <Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel) => streamsBeforeLateReasoning(host, model, 'eof') },
  { name: 'falls back to another deployment before any output is visible', fixture: 'fallbackChat', run: fallsBackBeforeVisibleOutput },
  { name: 'keeps the deployment once output is visible, ending with one error', fixture: 'fallbackChat', run: keepsDeploymentAfterVisibleOutput },
  { name: 'ends a committed in-band provider error with exactly one error', fixture: 'nativeResponses', run: endsCommittedInBandErrorOnce },
  { name: 'releases the reservation and the upstream body when the caller stops early', fixture: 'nativeResponses', run: releasesOnEarlyReturn },
  { name: 'releases a cancelled stored stream without publishing completion', fixture: 'nativeResponses', run: releasesOnAbort },
  { name: 'stores a native turn before its terminal event and resumes it on another instance', fixture: 'nativeResponses', run: <Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel) => storesBeforeTerminalAndResumes(host, model, 'native') },
  { name: 'stores a canonical turn before its terminal event and resumes it on another instance', fixture: 'canonicalResponses', run: <Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel) => storesBeforeTerminalAndResumes(host, model, 'canonical') },
] as const satisfies readonly {
  readonly name: string;
  readonly fixture: keyof LifecycleFixtures;
  readonly run: <Stores extends LifecycleStores>(host: LifecycleHost<Stores>, model: LifecycleModel) => Promise<void>;
}[];

export type LifecycleScenarioName = (typeof LIFECYCLE_SCENARIOS)[number]['name'];

type Register = (name: string, options: { readonly skip: string | false; readonly todo: string | false }, run: () => Promise<void>) => unknown;

/**
 * Registers every scenario on `host` with a node:test `it`. A scenario this
 * host is known to fail is a todo carrying its reason, so it keeps running
 * and reports when it starts to pass; a catalogue without its model skips it.
 */
export function registerLifecycleScenarios<Stores extends LifecycleStores>(
  register: Register,
  host: LifecycleHost<Stores>,
  fixtures: LifecycleFixtures,
  known: Partial<Record<LifecycleScenarioName, string>> = {},
): void {
  for (const scenario of LIFECYCLE_SCENARIOS) {
    const model = fixtures[scenario.fixture];
    register(scenario.name, {
      skip: model === undefined ? `no ${scenario.fixture} model in this catalogue` : false,
      todo: known[scenario.name] ?? false,
    }, () => scenario.run(host, model!));
  }
}
