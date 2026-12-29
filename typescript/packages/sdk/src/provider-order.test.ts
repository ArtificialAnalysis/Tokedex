import assert from 'node:assert/strict';
import { describe, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import { GatewayError, NetworkError, Router, runTools, streamTools, tool, type RunResult, type Served } from './index.js';
import { expandCase, loadAuthority, loadCase, replayFetch, type RecordedUpstreamRequest } from './parity.fixtures.js';

const GATEWAY = 'https://gateway.invalid';
const ORDER = 'x-tokedex-provider-order';
const chat = { model: 'invented/model', messages: [{ role: 'user' as const, content: 'Hi' }] };
/** Router configs that are objects but not records of provider id lists. */
class OrderConfig { readonly 'invented/model' = ['alpha']; }
const MALFORMED_ROUTER_ORDERS: readonly unknown[] = [
  new Map([['invented/model', ['alpha']]]), [['invented/model', ['alpha']]], new OrderConfig(),
  { 'invented/model': 'alpha' }, { 'invented/model': new Set(['alpha']) },
];

function gateway(answer: (request: Request) => Response | Promise<Response>, seen: Request[] = [], options: { readonly headers?: Record<string, string>; readonly providerOrder?: Record<string, string[]> } = {}): Router {
  return new Router({ baseUrl: GATEWAY, apiKey: 'fixture-key', ...options, fetch: async (input, init) => {
    const request = new Request(input, init);
    seen.push(request);
    return answer(request);
  } });
}

/** Requests that a gateway or provider which never answers holds open, as a server's socket would. */
const unanswered = new Set<Request>();

/**
 * An answer that never comes: it fails with the request's abort reason once
 * the call's signal cuts the request, and holds the request until then. A
 * Request follows the signal it was built from only through a weak reference,
 * so a request nothing held could be garbage collected, with the listener
 * below, before the call's timeout fired, and the call would never end.
 */
function neverAnswer(request: Request): Promise<Response> {
  unanswered.add(request);
  return new Promise((_resolve, reject) => {
    const cut = () => {
      unanswered.delete(request);
      reject(request.signal.reason as Error);
    };
    if (request.signal.aborted) cut();
    else request.signal.addEventListener('abort', cut, { once: true });
  });
}

/** A callback that holds the thread for `ms`, so no timer can fire until it returns. */
function holdThread(ms: number): () => void {
  return () => {
    const end = performance.now() + ms;
    while (performance.now() < end) { /* hold the thread */ }
  };
}

/**
 * Stops the clocks behind a call's `timeoutMs` for the rest of the test, so a
 * slow machine never ends a call the test did not expire: the time a call has
 * left and the timer that ends it both move only when `advance` is called.
 */
function stopCallClock(): { advance(ms: number): void } {
  let now = performance.now();
  const timers: { readonly at: number; readonly controller: AbortController }[] = [];
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    timers.push({ at: now + ms, controller });
    return controller.signal;
  });
  onTestFinished(() => { clock.mockRestore(); timeout.mockRestore(); });
  return {
    advance(ms) {
      now += ms;
      for (const { at, controller } of timers) if (at <= now) controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    },
  };
}

/** `call`, or a failure saying it had not ended when `limitMs` ran out, so a call that never ends fails in seconds, not at the test timeout. */
async function endsWithin<T>(limitMs: number, call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the call had not ended ${limitMs} ms after it started`)), limitMs);
  });
  try { return await Promise.race([call, late]); } finally { clearTimeout(timer); }
}

describe('provider order through a gateway', () => {
  it('sends the providerOrder option as x-tokedex-provider-order', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen);
    await router.chat.completions.create(chat, { providerOrder: ['beta', 'alpha', 'beta'] });
    await router.chat.completions.create(chat, { providerOrder: ['beta', 'alpha'], headers: { 'X-Tokedex-Provider-Order': 'beta ,alpha' } });
    await router.chat.completions.create(chat, { headers: { [ORDER]: 'gamma' } });
    await router.chat.completions.create(chat);
    assert.deepEqual(seen.map((request) => request.headers.get(ORDER)), ['beta, alpha', 'beta, alpha', 'gamma', null]);
  });

  it('refuses a malformed providerOrder, or one that disagrees with the call\'s header, before sending', async () => {
    const router = gateway(() => assert.fail('a refused order was sent'));
    await assert.rejects(router.chat.completions.create(chat, { providerOrder: [] }), TypeError);
    await assert.rejects(router.chat.completions.create(chat, { providerOrder: ['Not An Id'] }), TypeError);
    await assert.rejects(router.chat.completions.create(chat, { providerOrder: ['alpha', 'beta'], headers: { [ORDER]: 'beta, alpha' } }), /different orders/u);
    await assert.rejects(router.chat.completions.create(chat, { providerOrder: ['alpha'], headers: { [ORDER]: 'alpha;beta' } }), TypeError);
  });

  it('sends the Router\'s order for the request\'s model, and a per-call order in its place', async () => {
    const seen: Request[] = [];
    const router = gateway((request) => Response.json(request.method === 'GET' ? { object: 'list', data: [], models: [] } : { id: 'fixture', choices: [] }), seen, { providerOrder: { 'invented/model': ['beta', 'alpha'] } });
    await router.chat.completions.create(chat);
    await router.chat.completions.create(chat, { providerOrder: ['alpha'] });
    await router.chat.completions.create(chat, { headers: { [ORDER]: 'gamma' } });
    await router.chat.completions.create({ ...chat, model: 'invented/other' });
    await router.models.list();
    assert.deepEqual(seen.map((request) => request.headers.get(ORDER)), ['beta, alpha', 'alpha', 'gamma', null, null]);
  });

  it('a Router order for the model replaces a default header; a model without one sends the default as written', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen, { headers: { [ORDER]: 'gamma,delta' }, providerOrder: { 'invented/model': ['beta'] } });
    await router.chat.completions.create(chat);
    await router.chat.completions.create({ ...chat, model: 'invented/other' });
    // A call's option is held only to the call's own header, never to the Router's default.
    await router.chat.completions.create({ ...chat, model: 'invented/other' }, { providerOrder: ['alpha'] });
    assert.deepEqual(seen.map((request) => request.headers.get(ORDER)), ['beta', 'gamma,delta', 'alpha']);
  });

  it('sends a Batch submission\'s order as the header on create only', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture-job', native: {} }, { status: 201 }), seen, { providerOrder: { 'invented/batch': ['gamma'] } });
    await router.batches.create({ model: 'invented/model', operation: 'messages', items: [] }, { providerOrder: ['alpha', 'beta'] });
    await router.batches.create({ model: 'invented/batch', operation: 'messages', items: [] });
    await router.batches.retrieve('fixture-job');
    assert.deepEqual(seen.map((request) => request.headers.get(ORDER)), ['alpha, beta', 'gamma', null]);
    await assert.rejects(router.batches.create({ model: 'invented/model', operation: 'messages', items: [] }, { providerOrder: [] }), TypeError);
  });

  it('reads a Gemini call\'s model from its path for the Router order', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ candidates: [] }), seen, { providerOrder: { 'invented/gemini': ['beta'] } });
    await router.generateContent.create({ model: 'invented/gemini', contents: [{ parts: [{ text: 'Hi' }] }] });
    assert.equal(seen[0]!.headers.get(ORDER), 'beta');
  });

  it('refuses a malformed Router providerOrder at construction', () => {
    assert.throws(() => gateway(() => Response.json({}), [], { providerOrder: { 'invented/model': [] } }), TypeError);
    assert.throws(() => gateway(() => Response.json({}), [], { providerOrder: { 'invented/model': ['Not An Id'] } }), TypeError);
  });

  it('refuses a Router providerOrder that is not a plain object of provider id lists at construction, and reads one without a prototype', async () => {
    for (const providerOrder of MALFORMED_ROUTER_ORDERS) {
      assert.throws(() => gateway(() => assert.fail('a refused config was sent'), [], { providerOrder: providerOrder as never }), TypeError);
    }
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen, { providerOrder: Object.assign(Object.create(null) as Record<string, string[]>, { 'invented/model': ['beta'] }) });
    await router.chat.completions.create(chat);
    assert.equal(seen[0]!.headers.get(ORDER), 'beta');
  });

  it('joins call header entries whose names differ only in case, in order, and holds the option to the joined list', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen, { headers: { [ORDER]: 'gamma' } });
    const headers = { 'X-Tokedex-Provider-Order': 'beta', [ORDER]: 'alpha', 'X-Tokedex-Provider': 'beta', 'x-tokedex-provider': 'alpha' };
    await router.chat.completions.create(chat, { headers });
    await router.chat.completions.create(chat, { headers, providerOrder: ['beta', 'alpha'] });
    await router.chat.completions.create(chat, { headers, providers: ['alpha'] });
    assert.deepEqual(seen.map((request) => request.headers.get(ORDER)), ['beta, alpha', 'beta, alpha', 'beta, alpha']);
    assert.deepEqual(seen.map((request) => request.headers.get('x-tokedex-provider')), ['beta, alpha', 'beta, alpha', 'alpha']);
    await assert.rejects(router.chat.completions.create(chat, { headers, providerOrder: ['alpha', 'beta'] }), /different orders/u);
  });

  it('ends a call at its timeoutMs on this client, and tells the gateway no deadline', async () => {
    const seen: Request[] = [];
    // A gateway that never answers: only the client's timeout ends the call.
    const router = gateway(neverAnswer, seen);
    const timedOut = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';
    const endsAtTimeout = async (options: { readonly signal?: AbortSignal }) => {
      await assert.rejects(endsWithin(5_000, router.chat.completions.create(chat, { ...options, timeoutMs: 100 })), timedOut);
    };
    await endsAtTimeout({});
    await endsAtTimeout({ signal: new AbortController().signal });
    assert.equal(seen.length, 2);
    for (const request of seen) {
      // The timeout cut the request the gateway was sent, which named no deadline.
      assert.equal(request.signal.aborted, true);
      assert.equal((request.signal.reason as Error).name, 'TimeoutError');
      assert.deepEqual([...request.headers.keys()].filter((name) => /timeout|deadline/u.test(name)), []);
    }
    for (const timeoutMs of [-1, 1.5, Number.NaN, 2 ** 31]) {
      await assert.rejects(router.chat.completions.create(chat, { timeoutMs }), TypeError, String(timeoutMs));
    }
    assert.equal(seen.length, 2);
  });

  it('sends the gateway nothing once a call\'s timeoutMs has run out, though its timer has yet to fire', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen);
    // A call sent first, so nothing left to set up yields to the timer before the next call is sent.
    await router.chat.completions.create(chat);
    seen.length = 0;
    const timedOut = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';
    await assert.rejects(router.chat.completions.create(chat, { timeoutMs: 0 }), timedOut);
    await assert.rejects(router.messages.create({ model: chat.model, max_tokens: 16, messages: chat.messages }, { timeoutMs: 0 }), timedOut);
    assert.deepEqual(seen, [], 'the gateway was sent no call');
  });

  it('sends the gateway nothing when a call\'s timeoutMs runs out while its body is serialized or its tool run lists models', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen);
    await router.chat.completions.create(chat);
    seen.length = 0;
    const timedOut = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';
    // A message slow to serialize, as a large body is: it holds the thread past the deadline, so the timer cannot fire.
    const slow = { role: 'user' as const, content: 'Hi', toJSON: () => (holdThread(30)(), { role: 'user', content: 'Hi' }) };
    await assert.rejects(router.chat.completions.create({ ...chat, messages: [slow] }, { timeoutMs: 10 }), timedOut);
    // A tool run with no dialect named lists the gateway's models first, and sends not even that once its timeoutMs has run out.
    await assert.rejects(runTools(router, 'Is it ready?', { model: chat.model, tools: [], timeoutMs: 0 }), timedOut);
    await assert.rejects((async () => { for await (const _event of streamTools(router, 'Is it ready?', { model: chat.model, tools: [], timeoutMs: 0 })) { /* drain */ } })(), timedOut);
    assert.deepEqual(seen, [], 'the gateway was sent no call');
  });
});

describe('provider order in an embedded Router', () => {
  const CASE = 'model-groups/fixture-ordered-pinned-by-no-pin-serves-in-the-authored-order-messages-create';

  function embedded(providerOrder?: Record<string, string[]>) {
    const kase = expandCase(loadCase(CASE).kase);
    const step = kase.steps[0]!;
    const requests: RecordedUpstreamRequest[] = [];
    // Every call is answered from the case's one upstream response, whichever provider it reaches.
    const upstream = Array.from({ length: 8 }, () => kase.upstream[0]!);
    const router = new Router({ authority: loadAuthority(kase.authority), credentials: kase.credentials, fetch: replayFetch(upstream, requests), ...(providerOrder === undefined ? {} : { providerOrder }) });
    const body = step.body as { readonly model: string };
    return { router, body: body as never, model: body.model, requests };
  }

  async function baseOrder(): Promise<readonly string[]> {
    const { router, model } = embedded();
    const order = (await router.models.retrieve(model)).routing?.order;
    assert.ok(order !== undefined && order.length >= 2, 'the fixture Group has at least two providers in order');
    return order;
  }

  it('serves from the first provider of the call\'s order', async () => {
    const order = await baseOrder();
    const { router, body } = embedded();
    const served: Served[] = [];
    await router.messages.create(body, { onServed: (value) => served.push(value) });
    await router.messages.create(body, { providerOrder: [order[1]!], onServed: (value) => served.push(value) });
    await router.messages.create(body, { headers: { [ORDER]: `${order[1]!}` }, onServed: (value) => served.push(value) });
    assert.deepEqual(served.map((value) => value.provider), [order[0], order[1], order[1]]);
  });

  it('serves from the Router\'s order for the model unless the call names its own', async () => {
    const order = await baseOrder();
    // An order configured for another model does not apply.
    const { router, body, model } = embedded({ 'invented/other': [order[1]!] });
    const served: Served[] = [];
    await router.messages.create(body, { onServed: (value) => served.push(value) });
    const configured = embedded({ [model]: [order[1]!] });
    await configured.router.messages.create(configured.body, { onServed: (value) => served.push(value) });
    await configured.router.messages.create(configured.body, { providerOrder: [order[0]!], onServed: (value) => served.push(value) });
    assert.deepEqual(served.map((value) => value.provider), [order[0], order[1], order[0]]);
  });

  it('refuses an order naming no provider as a BadRequest GatewayError, before any provider call', async () => {
    const { router, body, requests } = embedded();
    await assert.rejects(router.messages.create(body, { providerOrder: ['nowhere'] }), (error: unknown) => error instanceof GatewayError && error.kind === 'BadRequest' && /x-tokedex-provider-order/u.test(error.message));
    await assert.rejects(router.messages.create(body, { headers: { [ORDER]: 'Not An Id' } }), (error: unknown) => error instanceof GatewayError && error.kind === 'BadRequest');
    await assert.rejects(router.messages.create(body, { providerOrder: ['alpha'], headers: { [ORDER]: 'beta' } }), TypeError);
    assert.equal(requests.length, 0);
  });

  it('refuses a malformed Router providerOrder at construction', () => {
    assert.throws(() => new Router({ providerOrder: { 'invented/model': [] } }), TypeError);
    assert.throws(() => new Router({ providerOrder: { 'invented/model': ['Not An Id'] } }), TypeError);
  });

  it('refuses a Router providerOrder that is not a plain object of provider id lists at construction', () => {
    for (const providerOrder of MALFORMED_ROUTER_ORDERS) assert.throws(() => new Router({ providerOrder: providerOrder as never }), TypeError);
  });

  it('reads call header entries whose names differ only in case as one order, joined in order', async () => {
    const order = await baseOrder();
    const { router, body, requests } = embedded();
    const served: Served[] = [];
    const headers = { 'X-Tokedex-Provider-Order': order[1]!, [ORDER]: order[0]! };
    await router.messages.create(body, { headers, onServed: (value) => served.push(value) });
    await router.messages.create(body, { headers, providerOrder: [order[1]!, order[0]!], onServed: (value) => served.push(value) });
    assert.deepEqual(served.map((value) => value.provider), [order[1], order[1]]);
    await assert.rejects(router.messages.create(body, { headers, providerOrder: [order[0]!, order[1]!] }), /different orders/u);
    assert.equal(requests.length, 2);
  });
});

describe('a call\'s timeoutMs in an embedded Router', () => {
  // A follow-up turn (user, assistant, user) on an invented model whose Group retries follow-ups in place.
  const CASE = 'provider-order/fixture-ordered-a-follow-up-whose-retry-after-exceeds-the-cap-moves-on-messages-create';
  // A Chat Completions model of several providers whose Group retries follow-ups in place, for tool runs.
  const CHAT_CASE = 'routing/a-chat-call-in-the-caller-s-provider-order-serves-its-first-named-provider';
  const COUNT_CASE = 'count/messages-token-count-over-google-generate-content';

  /** A Router over the case's authority whose providers answer as `upstream` says, given each request and the hosts called so far. */
  function fixtureRouter(upstream: (request: Request, hosts: readonly string[], answer: Response) => Response | Promise<Response>, id = CASE, onCredential?: () => void) {
    const kase = expandCase(loadCase(id).kase);
    const reply = kase.upstream.find((exchange) => exchange.status === undefined)!;
    const hosts: string[] = [];
    const stored = kase.credentials as Readonly<Record<string, string>>;
    const credentials = onCredential === undefined ? kase.credentials : (name: string) => { onCredential(); return stored[name]; };
    const router = new Router({ authority: loadAuthority(kase.authority), credentials, fetch: async (input, init) => {
      const request = new Request(input, init);
      hosts.push(new URL(request.url).host);
      const answer = reply.json === undefined ? new Response(reply.text, { headers: reply.headers ?? {} }) : Response.json(reply.json);
      return upstream(request, hosts, answer);
    } });
    const body = kase.steps[0]!.body as { readonly model: string };
    return { router, body: body as never, model: body.model, hosts };
  }

  it('moves a follow-up to the next provider at once when the first one\'s Retry-After outlasts the timeout', async () => {
    stopCallClock();
    // The first provider called is busy for 5 s, which the retry rule would wait out with no deadline to read.
    const { router, body, model, hosts } = fixtureRouter((_request, called, answer) => called.at(-1) === called[0]
      ? Response.json({ error: { message: 'fixture unavailable' } }, { status: 503, headers: { 'retry-after': '5' } })
      : answer);
    const order = (await router.models.retrieve(model)).routing?.order;
    assert.ok(order !== undefined && order.length >= 2, 'the fixture Group has at least two providers in order');
    const served: Served[] = [];
    await router.messages.create(body, { providerOrder: [order[1]!, order[0]!], timeoutMs: 1_200, onServed: (value) => served.push(value) });
    assert.equal(hosts.length, 2);
    assert.notEqual(hosts[1], hosts[0]);
    assert.deepEqual(served.map((value) => value.provider), [order[0]]);
  });

  it('ends a call that outlasts its timeoutMs as a Timeout, buffered or streamed, and a signal beside it still cancels', async () => {
    // Providers that never answer: only the timeout or the signal ends the call.
    const { router, body } = fixtureRouter(neverAnswer);
    const ended = (subkind: string) => (error: unknown) => error instanceof NetworkError && error.data.subkind === subkind;
    await assert.rejects(endsWithin(5_000, router.messages.create(body, { timeoutMs: 100 })), ended('Timeout'));
    await assert.rejects(endsWithin(5_000, (async () => { for await (const _event of router.messages.stream(body, { timeoutMs: 100 })) { /* drain */ } })()), ended('Timeout'));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(endsWithin(5_000, router.messages.create(body, { timeoutMs: 30_000, signal: controller.signal })), ended('Abort'));
  });

  it('starts no provider call once a call\'s timeoutMs has run out, though its timer has yet to fire', async () => {
    const { router, body, hosts } = fixtureRouter((_request, _called, answer) => answer);
    // A call served first, so nothing left to set up yields to the timer before the next call is dispatched.
    await router.messages.create(body);
    hosts.length = 0;
    const timedOut = (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Timeout';
    const drained = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
    await assert.rejects(router.messages.create(body, { timeoutMs: 0 }), timedOut);
    await assert.rejects(drained(router.messages.stream(body, { timeoutMs: 0 })), timedOut);
    // A deadline that passes while the call is admitted, with no turn of the event loop for its timer to fire in.
    await assert.rejects(router.messages.create(body, { timeoutMs: 10, onFidelityDecision: holdThread(30) }), timedOut);
    await assert.rejects(drained(router.messages.stream(body, { timeoutMs: 10, onFidelityDecision: holdThread(30) })), timedOut);
    // A token count is a native call of its own, dispatched past the same check.
    const { max_tokens: _maxTokens, ...countBody } = body as { readonly max_tokens?: number; readonly model: string };
    await assert.rejects(router.messages.countTokens(countBody as never, { timeoutMs: 0 }), timedOut);
    await assert.rejects(router.messages.countTokens(countBody as never, { timeoutMs: 10, onFidelityDecision: holdThread(30) }), timedOut);
    assert.deepEqual(hosts, [], 'no provider was sent a call');
  });

  it('sends the provider nothing when a call\'s timeoutMs runs out while its credential is read', async () => {
    // Credentials are also read while the route is planned; only a read after admission is held.
    let admitted = false;
    const { router, body, hosts } = fixtureRouter((_request, _called, answer) => answer, CASE, () => { if (admitted) holdThread(30)(); });
    await router.messages.create(body);
    hosts.length = 0;
    // The read for the request's authorization, once the router has handed the call to the provider client, outlasts the call's budget.
    const admit = () => { admitted = true; };
    const timedOut = (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Timeout';
    await assert.rejects(router.messages.create(body, { timeoutMs: 10, onFidelityDecision: admit }), timedOut);
    admitted = false;
    await assert.rejects((async () => { for await (const _event of router.messages.stream(body, { timeoutMs: 10, onFidelityDecision: admit })) { /* drain */ } })(), timedOut);
    assert.deepEqual(hosts, [], 'no provider was sent a call');
    // A provider's own token count reads its credential the same way, and the
    // count ends as a Timeout rather than falling back to an estimate.
    admitted = false;
    const counting = fixtureRouter((_request, _called, answer) => answer, COUNT_CASE, () => { if (admitted) holdThread(30)(); });
    assert.equal((await counting.router.messages.countTokens(counting.body)).estimated, false, 'the provider counts the request itself');
    counting.hosts.length = 0;
    await assert.rejects(counting.router.messages.countTokens(counting.body, { timeoutMs: 10, onFidelityDecision: admit }), timedOut);
    assert.deepEqual(counting.hosts, [], 'no provider was sent a count');
  });

  /** An OpenAI-compatible reply with the given text, streamed when the request asked. */
  async function textReply(request: Request, content: string): Promise<Response> {
    const { stream } = await request.json() as { readonly stream?: boolean };
    const native = { id: 'fixture-native', object: 'chat.completion', created: 1, model: 'fixture-upstream' };
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    if (stream !== true) return Response.json({ ...native, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage });
    const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    return new Response([
      frame({ ...native, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }),
      frame({ ...native, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }),
      'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  }

  /** The result a streamed tool run completes with. */
  async function streamedResult(events: AsyncIterable<{ readonly type: string; readonly result?: unknown }>): Promise<RunResult<unknown>> {
    const seen: { readonly type: string; readonly result?: unknown }[] = [];
    for await (const event of events) seen.push(event);
    const completed = seen.find((event) => event.type === 'run.completed');
    assert.ok(completed !== undefined, JSON.stringify(seen));
    return completed.result as RunResult<unknown>;
  }

  for (const streamed of [false, true]) it(`moves a ${streamed ? 'streamed' : 'buffered'} tool run's follow-up model call to the next provider at once when its Retry-After outlasts the run's timeoutMs`, async () => {
    stopCallClock();
    // The run's second model call asks for its typed output: a follow-up that
    // carries the first answer, and may move to another provider. (One that
    // carries tool calls stays on the provider that made them.) The provider
    // that served the first call is busy for 5 s, which the retry rule would
    // wait out with no deadline to read.
    let calls = 0;
    const { router, model, hosts } = fixtureRouter((request) => {
      calls++;
      if (calls === 2) return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503, headers: { 'retry-after': '5' } });
      return textReply(request, calls === 1 ? 'It is ready.' : '{"ready":true}');
    }, CHAT_CASE);
    const order = (await router.models.retrieve(model)).routing?.order;
    assert.ok(order !== undefined && order.length >= 2, 'the fixture Group has at least two providers in order');
    const served: Served[] = [];
    const lookup = tool({ name: 'lookup', description: 'Look up the answer.', parameters: z.object({}), execute: () => 'found' });
    const options = {
      model, tools: [lookup], outputSchema: z.object({ ready: z.boolean() }),
      providerOrder: [order[1]!, order[0]!], timeoutMs: 1_200, onServed: (value: Served) => served.push(value),
    };
    const result = streamed ? await streamedResult(streamTools(router, 'Is it ready?', options)) : await runTools(router, 'Is it ready?', options);
    assert.deepEqual(result.terminationReason === 'completed' ? result.output : undefined, { ready: true });
    assert.equal(hosts.length, 3);
    assert.equal(hosts[1], hosts[0], 'the follow-up first tried the provider that served the first call');
    assert.notEqual(hosts[2], hosts[0]);
    assert.deepEqual(served.map((value) => value.provider), [order[1], order[0]]);
  });

  it('starts a streamed tool run\'s timeoutMs at its first read, and refuses a malformed one when a run is called', async () => {
    const clock = stopCallClock();
    const { router, model, hosts } = fixtureRouter((request) => textReply(request, 'Ready.'), CHAT_CASE);
    const stream = streamTools(router, 'Is it ready?', { model, tools: [], timeoutMs: 100 });
    // Longer than the timeout: a run that started it when called would end before its first model call.
    clock.advance(150);
    assert.equal((await streamedResult(stream)).finalResponse.text, 'Ready.');
    for (const timeoutMs of [-1, 1.5, Number.NaN, 2 ** 31]) {
      assert.throws(() => streamTools(router, 'Is it ready?', { model, tools: [], timeoutMs }), TypeError, String(timeoutMs));
      assert.throws(() => runTools(router, 'Is it ready?', { model, tools: [], timeoutMs }), TypeError, String(timeoutMs));
    }
    assert.equal(hosts.length, 1);
  });
});
