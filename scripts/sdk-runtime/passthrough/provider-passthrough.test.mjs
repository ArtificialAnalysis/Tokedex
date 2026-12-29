import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { installedProviderHostedShadow, installedProviderHostedTemplate, providerHostedProtocols, providerHostedTemplate } from '@tokedex/custom-models';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { nativeFixture } from '../fixtures.mjs';
import { replyOutcome, usageOutcome } from '../live-cell.mjs';
import { closeConsumers, consume } from '../parity.mjs';

const live = process.env.TOKEDEX_LIVE === 'live';
const chat = 'openai.chat-completions';
const responses = 'openai.responses';
const messages = 'anthropic.messages';
const prompt = 'Reply with exactly OK.';
const maxOutputTokens = 512;
const fireworksModel = live
  ? process.env.TOKEDEX_PASSTHROUGH_FIREWORKS_MODEL ?? 'accounts/fireworks/routers/glm-5p3-fast'
  : 'accounts/fireworks/routers/fixture-passthrough';
const messagesModel = live
  ? process.env.TOKEDEX_PASSTHROUGH_MINIMAX_MODEL ?? 'MiniMax-M2.7'
  : 'fixture-passthrough';
const languages = ['typescript', 'python', 'rust'];
const rawTest = live ? 'live raw model' : 'replay raw model';
const { deployments, deploymentGroups, modelGroups = [] } = getInstalledRuntime().compiled;
const catalogueClaims = new Set([...deploymentGroups, ...modelGroups].map((group) => group.publicModelId));

afterAll(closeConsumers);

function assertUnlisted(provider, model) {
  assert.ok(!catalogueClaims.has(model), 'fixture must exercise an unlisted public model ID');
  assert.equal(installedProviderHostedShadow(provider, model), undefined, 'fixture must exercise an unlisted provider model ID');
}

function providerRoute(provider, upstreamDialect) {
  const { deployment } = installedProviderHostedTemplate(provider, upstreamDialect);
  const credentialName = deployment.credentialResolverRef.reference;
  const path = {
    [chat]: provider === 'groq' ? '/openai/v1/chat/completions' : '/v1/chat/completions',
    [responses]: '/v1/responses',
    [messages]: '/v1/messages',
  }[upstreamDialect];
  return { credentialName, url: `${deployment.providerApiOrigin.replace(/\/$/u, '')}${path}` };
}

async function verify(language, { provider, upstreamModelId, upstreamDialect, clientDialect, operation, input, maxTokens, dropsMetadata, source = 'request' }) {
  assertUnlisted(provider, upstreamModelId);
  const { credentialName, url } = providerRoute(provider, upstreamDialect);
  const credential = live ? process.env[credentialName] : 'replay-placeholder-key';
  assert.ok(credential, `${credentialName} is required for the local live passthrough test`);
  const streamed = operation.endsWith('.stream');
  const result = await consume(language, {
    credentials: { [credentialName]: credential },
    live,
    observeFidelity: true,
    operation,
    input: { model: upstreamModelId, ...input },
    ...(source === 'router' ? { routerProviders: [provider] } : { providers: [provider] }),
    fixtures: live ? [] : [nativeFixture({ dialect: upstreamDialect, upstreamModelId }, streamed, 'OK')],
    timeoutMs: 30_000,
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.requests.length, 1, 'the SDK dispatches once to the selected provider');
  const [request] = result.requests;
  assert.equal(request.url, url);
  assert.equal(request.body.model, upstreamModelId);
  assert.ok(request.headerNames.includes(upstreamDialect === messages ? 'x-api-key' : 'authorization'));
  if (live) assert.equal(request.status, 200);
  if (maxTokens !== undefined) assert.equal(request.body.max_tokens, maxTokens);
  assert.deepEqual(result.served.map((served) => [served.provider, served.upstreamModel]), [[provider, upstreamModelId]]);
  if (dropsMetadata) {
    assert.equal(request.body.metadata, undefined);
    assert.ok(result.decisions.some((decision) => decision.degradations.some(({ code }) => code.includes('metadata'))), 'SDK reports the reviewed omission');
  }
  const answer = replyOutcome(clientDialect, streamed, result.result);
  assert.equal(answer.terminals, 1, `response status ${JSON.stringify(result.result?.status)} with usage ${JSON.stringify(usageOutcome(clientDialect, streamed, result.result))}`);
  assert.match(answer.text.trim(), /^OK[.!]?$/iu, `visible reply ${JSON.stringify(answer.text)} with usage ${JSON.stringify(usageOutcome(clientDialect, streamed, result.result))}`);
}

const fireworksCases = [
  ['typescript', chat, 'native.chat.completions.create', { messages: [{ role: 'user', content: prompt }], max_completion_tokens: maxOutputTokens }],
  ['python', responses, 'native.responses.create', { input: prompt, max_output_tokens: maxOutputTokens }],
  ['rust', messages, 'native.messages.stream', { messages: [{ role: 'user', content: prompt }], max_tokens: maxOutputTokens, metadata: { user_id: 'fixture-user' } }],
];

for (const [language, clientDialect, operation, input] of fireworksCases) {
  for (const source of ['request', 'router']) {
    test(`${rawTest} through Fireworks in ${language} with the ${source} provider list`, async () => {
      await verify(language, { provider: 'fireworks', upstreamModelId: fireworksModel, upstreamDialect: chat, clientDialect, operation, input, dropsMetadata: clientDialect === messages, source });
    });
  }
}

test(`${rawTest} through the matching MiniMax Messages API in typescript`, async () => {
  await verify('typescript', {
    provider: 'minimax',
    upstreamModelId: messagesModel,
    upstreamDialect: messages,
    clientDialect: messages,
    operation: 'native.messages.create',
    input: { messages: [{ role: 'user', content: prompt }], max_tokens: 4096 },
    maxTokens: 4096,
  });
});

const rawModel = 'fixtures/shared/unlisted';
const chatInput = { model: rawModel, messages: [{ role: 'user', content: prompt }] };
const chatSuccess = (streamed = false) => nativeFixture({ dialect: chat, upstreamModelId: rawModel }, streamed, 'OK');
const failure = (status) => ({ status, json: { error: { message: 'fixture refuses this attempt' } } });

function replayChat(language, options, fixtures, providers = ['fireworks', 'groq']) {
  const credentials = Object.fromEntries(providers.map((provider) => {
    assertUnlisted(provider, rawModel);
    return [providerRoute(provider, chat).credentialName, 'replay-placeholder-key'];
  }));
  return consume(language, { credentials, input: chatInput, operation: 'native.chat.completions.create', fixtures, ...options });
}

function assertChatAttempts(result, providers, model = rawModel) {
  assert.deepEqual(result.requests.map(({ url, body }) => [url, body.model]), providers.map((provider) => [providerRoute(provider, chat).url, model]));
}

for (const language of live ? [] : languages) {
  test(`${language} supplies the default output limit to the translated Messages API`, async () => {
    await verify(language, {
      provider: 'anthropic',
      upstreamModelId: messagesModel,
      upstreamDialect: messages,
      clientDialect: chat,
      operation: 'native.chat.completions.create',
      input: { messages: [{ role: 'user', content: prompt }] },
      maxTokens: 4096,
    });
  });

  test(`${language} prefers a matching reviewed API over translation`, async () => {
    await verify(language, {
      provider: 'openai',
      upstreamModelId: rawModel,
      upstreamDialect: responses,
      clientDialect: responses,
      operation: 'native.responses.create',
      input: { input: prompt, store: false },
    });
  });

  test(`${language} refuses an ambiguous translated provider API before dispatch`, async () => {
    const provider = [...new Set(deployments.map(({ providerId }) => providerId))].find((id) => {
      const protocols = providerHostedProtocols(deployments, id, 'passthrough');
      return protocols.includes(chat) && protocols.includes(responses) && !protocols.includes(messages);
    });
    assert.ok(provider, 'a passthrough provider with Chat and Responses but no native Messages API');
    assertUnlisted(provider, rawModel);
    const credentials = Object.fromEntries([chat, responses].map((protocol) => {
      const { deployment } = providerHostedTemplate(deployments, provider, protocol, 'passthrough');
      return [deployment.credentialResolverRef.reference, 'replay-placeholder-key'];
    }));
    const result = await consume(language, {
      credentials,
      providers: [provider],
      operation: 'native.messages.create',
      input: { ...chatInput, max_tokens: 64 },
      fixtures: [],
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.requests, []);
  });

  test(`${language} uses the request list in place of the Router default`, async () => {
    const step = { operation: 'native.chat.completions.create', input: chatInput };
    const result = await replayChat(language, {
      routerProviders: ['groq'],
      calls: [step, { ...step, providers: ['fireworks'] }, step],
    }, [chatSuccess(), chatSuccess(), chatSuccess()]);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assertChatAttempts(result, ['groq', 'fireworks', 'groq']);
  });

  test(`${language} intersects the pin header with the effective list`, async () => {
    const result = await replayChat(language, { routerProviders: ['fireworks', 'groq'], nativeHeaders: { 'x-tokedex-provider': 'groq' } }, [chatSuccess()]);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assertChatAttempts(result, ['groq']);
  });

  test(`${language} selects an unlisted route with the pin header alone`, async () => {
    const result = await replayChat(language, { nativeHeaders: { 'x-tokedex-provider': 'groq' } }, [chatSuccess()]);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assertChatAttempts(result, ['groq']);
  });

  test(`${language} refuses to send an unlisted ID without an effective list`, async () => {
    for (const options of [
      {},
      { providers: [] },
      { providers: ['fireworks'], nativeHeaders: { 'x-tokedex-provider': 'groq' } },
    ]) {
      const result = await replayChat(language, options, []);
      assert.equal(result.ok, false);
      assert.deepEqual(result.requests, []);
    }
  });

  test(`${language} preserves catalogue claims when the provider pin cannot serve them`, async () => {
    const selected = new Set(deployments.filter((deployment) => deployment.providerId === 'fireworks').map((deployment) => deployment.deploymentId));
    const claim = deploymentGroups.find((group) => group.enabled && group.clientDialectId === chat && !group.deploymentIds.some((id) => selected.has(id)));
    assert.ok(claim, 'choose a catalogue model that the requested provider cannot serve');
    const result = await replayChat(language, { routerProviders: ['fireworks'], input: { ...chatInput, model: claim.publicModelId } }, []);
    assert.equal(result.ok, false);
    assert.deepEqual(result.requests, []);
  });

  test(`${language} omits a provider whose raw ID has a different catalogue name`, async () => {
    const shadow = deployments.find((deployment) => deployment.providerId === 'fireworks'
      && !catalogueClaims.has(deployment.upstreamModelId)
      && installedProviderHostedShadow('groq', deployment.upstreamModelId) === undefined);
    assert.ok(shadow, 'choose a Fireworks upstream ID that has a different catalogue name');
    assert.ok(installedProviderHostedShadow('fireworks', shadow.upstreamModelId));
    const input = { ...chatInput, model: shadow.upstreamModelId };
    const refused = await replayChat(language, { providers: ['fireworks'], input }, []);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.requests, []);
    const fallback = await replayChat(language, { providers: ['fireworks', 'groq'], input }, [
      nativeFixture({ dialect: chat, upstreamModelId: shadow.upstreamModelId }, false, 'OK'),
    ]);
    assert.equal(fallback.ok, true, JSON.stringify(fallback.error));
    assertChatAttempts(fallback, ['groq'], shadow.upstreamModelId);
  });

  test(`${language} follows the supplied list and its provider order preference`, async () => {
    for (const [providers, providerOrder, expected] of [
      [['groq', 'fireworks'], undefined, 'groq'],
      [['groq', 'fireworks'], ['cerebras', 'fireworks'], 'fireworks'],
    ]) {
      const result = await replayChat(language, { providers, providerOrder }, [chatSuccess()]);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assertChatAttempts(result, [expected]);
      assert.deepEqual(result.served.map(({ provider, upstreamModel }) => [provider, upstreamModel]), [[expected, rawModel]]);
    }
  });

  test(`${language} moves to the next allowed provider after a retryable response`, async () => {
    for (const status of [404, 429, 503]) {
      const result = await replayChat(language, { providers: ['fireworks', 'groq'] }, [failure(status), chatSuccess()]);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assertChatAttempts(result, ['fireworks', 'groq']);
      assert.deepEqual(result.served.map(({ provider }) => provider), ['groq']);
      assert.equal(replyOutcome(chat, false, result.result).text.trim(), 'OK');
    }
  });

  test(`${language} stops after two provider visits for an unlisted ID`, async () => {
    const providers = ['fireworks', 'groq', 'cerebras'];
    const missing = { status: 404, json: { error: { message: `Model not found: ${rawModel}` } } };
    for (const refusal of [failure(503), missing]) {
      const result = await replayChat(language, { providers }, [refusal, refusal, chatSuccess()], providers);
      assert.equal(result.ok, false);
      assertChatAttempts(result, ['fireworks', 'groq']);
      if (refusal.status === 404) assert.equal(result.error.upstreamMessage, missing.json.error.message);
    }
  });

  test(`${language} keeps a generic 404 on the only allowed provider`, async () => {
    const result = await replayChat(language, { providers: ['fireworks'] }, [failure(404), chatSuccess()]);
    assert.equal(result.ok, false);
    assertChatAttempts(result, ['fireworks']);
  });

  test(`${language} does not change providers after public stream output`, async () => {
    const stream = chatSuccess(true).text;
    const firstFrameEnd = stream.indexOf('\n\n') + 2;
    const errorFrame = `data: ${JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'fixture stream rate limit' } })}\n\n`;
    const result = await replayChat(language, { operation: 'native.chat.completions.stream', providers: ['fireworks', 'groq'] }, [
      { text: stream.slice(0, firstFrameEnd) + errorFrame }, chatSuccess(true),
    ]);
    assertChatAttempts(result, ['fireworks']);
  });

  test(`${language} keeps a stored turn on its serving provider after the list changes`, async () => {
    const operation = 'native.responses.create';
    const first = { operation, input: { model: rawModel, input: 'first question', store: true } };
    const follow = { operation, input: { model: rawModel, input: 'next question', previous_response_id: '$previous' } };
    const routerProviders = ['fireworks', 'groq'];
    const continued = await replayChat(language, { routerProviders, calls: [first, { ...follow, providers: ['groq', 'fireworks'] }] }, [chatSuccess(), chatSuccess()]);
    assert.equal(continued.ok, true, JSON.stringify(continued.error));
    assertChatAttempts(continued, ['fireworks', 'fireworks']);
    const history = JSON.stringify(continued.requests[1].body.messages);
    assert.ok(history.includes('first question') && history.includes('next question'));
    const refused = await replayChat(language, { routerProviders, calls: [first, { ...follow, providers: ['groq'] }] }, [chatSuccess()]);
    assert.equal(refused.ok, false);
    assertChatAttempts(refused, ['fireworks']);
    const unavailable = await replayChat(language, { routerProviders, calls: [first, follow] }, [chatSuccess(), failure(503), chatSuccess()]);
    assert.equal(unavailable.ok, false);
    assertChatAttempts(unavailable, ['fireworks', 'fireworks']);
  });
}
