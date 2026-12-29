import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { BatchClientError, GatewayError, ProviderNotServedError, Router, type RouterNativeCallOptions, type Served } from './index.js';
import { expandCase, loadAuthority, loadCase, loadGolden, replayFetch, type JsonObject, type RecordedUpstreamRequest } from './parity.fixtures.js';

const GATEWAY = 'https://gateway.invalid';
const SERVED_HEADERS = {
  'content-type': 'application/json', 'x-tokedex-provider': 'beta', 'x-tokedex-model': 'beta-model',
  'x-tokedex-deployment': 'beta-deployment', 'x-tokedex-strategy': 'routing.ordered.v1',
};
const chat = { model: 'invented/model', messages: [{ role: 'user' as const, content: 'Hi' }] };

function gateway(answer: (request: Request) => Response | Promise<Response>, seen: Request[] = []): Router {
  return new Router({ baseUrl: GATEWAY, apiKey: 'fixture-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    seen.push(request);
    return answer(request);
  } });
}

describe('provider pin through a gateway', () => {
  it('sends the providers option as one header, narrowed by a header the call also sets', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture', choices: [] }), seen);
    await router.chat.completions.create(chat, { providers: ['beta', 'alpha'] });
    await router.chat.completions.create(chat, { providers: ['beta', 'alpha'], headers: { 'x-tokedex-provider': 'alpha, gamma' } });
    await router.chat.completions.create(chat, { headers: { 'X-Tokedex-Provider': 'gamma' } });
    assert.deepEqual(seen.map((request) => request.headers.get('x-tokedex-provider')), ['beta, alpha', 'alpha', 'gamma']);
  });

  it('refuses a malformed providers option, or one that shares no provider with the header, before sending', async () => {
    const router = gateway(() => assert.fail('a refused pin was sent'));
    await assert.rejects(router.chat.completions.create(chat, { providers: [] }), TypeError);
    await assert.rejects(router.chat.completions.create(chat, { providers: ['Not An Id'] }), TypeError);
    await assert.rejects(router.chat.completions.create(chat, { providers: ['alpha'], headers: { 'x-tokedex-provider': 'beta' } }), /no provider in common/u);
  });

  it('tells onServed the provider the gateway names, before the body or the first event, and not for a refusal', async () => {
    const served: Served[] = [];
    let streaming = false;
    const router = gateway(() => streaming
      ? new Response(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { ...SERVED_HEADERS, 'content-type': 'text/event-stream' } })
      : Response.json({ id: 'fixture', choices: [] }, { headers: SERVED_HEADERS }));
    await router.chat.completions.create(chat, { onServed: (value) => served.push(value) });
    streaming = true;
    for await (const _event of router.chat.completions.stream(chat, { onServed: (value) => served.push(value) })) assert.equal(served.length, 2);
    assert.deepEqual(served[0], { provider: 'beta', upstreamModel: 'beta-model', deployment: 'beta-deployment', strategy: 'routing.ordered.v1' });
    const refused = gateway(() => Response.json({ error: { code: 'provider_unavailable', message: 'down' } }, { status: 503, headers: SERVED_HEADERS }));
    await assert.rejects(refused.chat.completions.create(chat, { onServed: () => assert.fail('a refusal was served') }), /down/u);
  });

  it('raises ProviderNotServedError for a refused pin in each dialect envelope', async () => {
    const message = 'gamma does not serve this model on this API. Providers that can serve it here: alpha, beta.';
    const providers = ['alpha', 'beta'];
    const openAi = gateway(() => Response.json({ error: { code: 'provider_not_served', type: 'invalid_request_error', param: 'x-tokedex-provider', message, providers } }, { status: 422 }));
    const anthropic = gateway(() => Response.json({ type: 'error', error: { code: 'provider_not_served', type: 'invalid_request_error', message, providers } }, { status: 422 }));
    const gemini = gateway(() => Response.json({ error: { code: 422, status: 'FAILED_PRECONDITION', message,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'PROVIDER_NOT_SERVED', domain: 'tokedex', metadata: { providers: 'alpha,beta' } }] } }, { status: 422 }));
    const refused = (error: unknown) => error instanceof ProviderNotServedError && error.status === 422 && error.code === 'provider_not_served'
      && error.message === message && JSON.stringify(error.requested) === '["gamma"]' && JSON.stringify(error.providers) === JSON.stringify(providers);
    await assert.rejects(openAi.chat.completions.create(chat, { providers: ['gamma'] }), refused);
    await assert.rejects(anthropic.messages.create({ model: 'invented/model', max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] }, { providers: ['gamma'] }), refused);
    await assert.rejects(gemini.generateContent.create({ model: 'invented/model', contents: [{ parts: [{ text: 'Hi' }] }] }, { providers: ['gamma'] }), refused);
  });

  it('sends a Batch submission\'s pin as the header on create only', async () => {
    const seen: Request[] = [];
    const router = gateway(() => Response.json({ id: 'fixture-job', native: {} }, { status: 201 }), seen);
    await router.batches.create({ model: 'invented/model', operation: 'messages', items: [] }, { providers: ['alpha'] });
    await router.batches.retrieve('fixture-job');
    assert.deepEqual(seen.map((request) => request.headers.get('x-tokedex-provider')), ['alpha', null]);
  });

  it('raises ProviderNotServedError for a Batch submission the gateway refuses for its pin, and refuses a malformed one before sending', async () => {
    const providers = ['alpha', 'beta'];
    const router = gateway(() => Response.json({ error: { code: 'provider_not_served', param: 'x-tokedex-provider', message: 'gamma does not serve this model on this API.', providers } }, { status: 422 }));
    const submission = { model: 'invented/model', operation: 'messages' as const, items: [] };
    await assert.rejects(router.batches.create(submission, { providers: ['gamma'] }), (error: unknown) => error instanceof ProviderNotServedError
      && JSON.stringify(error.providers) === JSON.stringify(providers) && JSON.stringify(error.requested) === '["gamma"]');
    const unsent = gateway(() => assert.fail('a malformed pin was sent'));
    await assert.rejects(unsent.batches.create(submission, { providers: [] }), TypeError);
  });
});

describe('provider pin in an embedded Router', () => {
  function embedded(id: string) {
    const kase = expandCase(loadCase(id).kase);
    const step = kase.steps[0]!;
    const requests: RecordedUpstreamRequest[] = [];
    const router = new Router({ authority: loadAuthority(kase.authority), credentials: kase.credentials, fetch: replayFetch(kase.upstream, requests) });
    return { router, body: step.body as never, providers: step.providers!, golden: loadGolden(id), requests };
  }

  it('reports buffered omissions separately from admission in an embedded Router', async () => {
    for (const api of ['openai-chat-completions', 'anthropic-messages']) {
      const { router, body, requests } = embedded(`projection-report/${api}-buffered`);
      const steps: string[] = [];
      const options: RouterNativeCallOptions = {
        onFidelityDecision: () => steps.push('admission'),
        onResponseProjectionReport: (report) => {
          assert.equal(requests.length, 1);
          steps.push(...report.degradations.map((d) => d.code));
        },
      };
      if (api === 'anthropic-messages') await router.messages.create(body, options);
      else await router.chat.completions.create(body, options);
      assert.deepEqual(steps, ['admission', 'provider.degradation.response.encrypted_reasoning_omitted']);
    }
    const remote = gateway(() => assert.fail('a local observer reached the gateway'));
    await assert.rejects(remote.chat.completions.create(chat, {
      onResponseProjectionReport: () => assert.fail('no response was received'),
    }), /require an embedded Router/u);
  });

  it('tells onServed the provider the pin chose', async () => {
    const { router, body, providers, requests } = embedded('model-groups/fixture-pinnable-pinned-to-one-provider-serves-there-messages-create');
    const served: Served[] = [];
    await router.messages.create(body, { providers, onServed: (value) => served.push(value) });
    assert.equal(requests.length, 1);
    assert.equal(served.length, 1);
    assert.equal(served[0]!.provider, providers[0]);
    assert.ok(served[0]!.deployment !== undefined && served[0]!.upstreamModel.length > 0);
  });

  it('refuses a pin that names no provider as a BadRequest GatewayError, before any provider call', async () => {
    const { router, body, requests } = embedded('model-groups/fixture-pinnable-pinned-to-one-provider-serves-there-messages-create');
    await assert.rejects(router.messages.create(body, { providers: ['nowhere'] }), (error: unknown) => error instanceof GatewayError && error.kind === 'BadRequest' && /nowhere/u.test(error.message));
    assert.equal(requests.length, 0);
  });

  it('refuses a Batch submission\'s pin as any other call is: a malformed one locally, one no provider can serve as ProviderNotServedError', async () => {
    const { router, body, providers, golden } = embedded('model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create');
    const expected = golden.outcome.accepted ? assert.fail('a refused golden') : (golden.outcome.error as JsonObject);
    const model = (body as { model: string }).model;
    const submission = { model, operation: 'messages' as const, items: [{ customId: 'fixture-item', body }] };
    await assert.rejects(router.batches.create(submission, { providers: ['Not An Id'] }), TypeError);
    await assert.rejects(router.batches.create(submission, { providers: ['nowhere'] }), (error: unknown) => error instanceof BatchClientError && error.status === 400 && error.code === 'invalid_request');
    await assert.rejects(router.batches.create(submission, { providers }), (error: unknown) => error instanceof ProviderNotServedError
      && JSON.stringify(error.providers) === JSON.stringify(expected.providers));
  });

  it('raises ProviderNotServedError naming the providers with a key', async () => {
    const { router, body, providers, golden } = embedded('model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create');
    const expected = golden.outcome.accepted ? assert.fail('a refused golden') : (golden.outcome.error as JsonObject);
    await assert.rejects(router.messages.create(body, { providers }), (error: unknown) => error instanceof ProviderNotServedError
      && error.message === expected.message && JSON.stringify(error.providers) === JSON.stringify(expected.providers) && JSON.stringify(error.requested) === JSON.stringify(providers));
  });
});
