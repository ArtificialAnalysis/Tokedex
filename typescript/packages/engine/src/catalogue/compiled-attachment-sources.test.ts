import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { DocumentInputError, type ChatRequest, } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { FidelityError, createInvocationSecretRegistry, type InputContentPart } from '@tokedex/core/ir';
import { OPENAI_COMPATIBLE_HOSTS, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { getCompiledProviderConfiguration } from '../../../provider-runtime-assets/src/compiled-runtime-authority.js';
import { createEngineClient, type EngineCallOptions, type EngineClient } from '../serving/client.fixtures.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();

// What the in-process EngineClient sends for each attachment source, read from the
// upstream wire: a data URL is inline bytes, a PDF never rides an image-only
// carrier, an inline-only image reader is sent fetched bytes, a reviewed host
// reads audio and video in its own parts, and Google thinking levels keep
// their meaning through Chat. Every upstream is a fetch stub; models are
// chosen by their reviewed properties, not by name.

const C = COMPILED_PROVIDER_CONFIGURATION;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PDF = 'JVBERi0xLjQKJcOkw7zDtsOf';
const WAV = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';
const MP4 = 'AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t';

type Deployment = (typeof C.deployments)[number];
type Group = (typeof C.deploymentGroups)[number];
const deployments = new Map(C.deployments.map((deployment) => [deployment.deploymentId, deployment]));
const modelGroupAddresses = new Set((C.modelGroups ?? []).flatMap((modelGroup) => modelGroup.clientDialects.map((dialect) => `${dialect.clientDialectId} ${modelGroup.publicModelId}`)));
const binds = (bindings: readonly { readonly behaviorContractId: string }[], contractId: string) => bindings.some((binding) => binding.behaviorContractId === contractId);

/** A Group served by one environment-credentialed deployment, at an address no ModelGroup shares. */
function single(group: Group): Deployment | undefined {
  const deployment = group.enabled && group.deploymentIds.length === 1 && !modelGroupAddresses.has(`${group.clientDialectId} ${group.publicModelId}`)
    ? deployments.get(group.deploymentIds[0]!) : undefined;
  return deployment !== undefined && deployment.credentialResolverRef.kind === 'environment' && Object.keys(deployment.slotResolverRefs ?? {}).length === 0 ? deployment : undefined;
}

function served(predicate: (group: Group, deployment: Deployment) => boolean) {
  for (const group of C.deploymentGroups) {
    const deployment = single(group);
    if (deployment !== undefined && predicate(group, deployment)) return { group, deployment, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-key' } };
  }
  return undefined;
}

/** A member of an enabled Group at an address no ModelGroup shares, on environment credentials, with only that member's key. */
function servedThrough(predicate: (group: Group, deployment: Deployment) => boolean) {
  for (const group of C.deploymentGroups) {
    if (!group.enabled || modelGroupAddresses.has(`${group.clientDialectId} ${group.publicModelId}`)) continue;
    for (const deployment of group.deploymentIds.map((id) => deployments.get(id))) {
      if (deployment === undefined || deployment.credentialResolverRef.kind !== 'environment' || Object.keys(deployment.slotResolverRefs ?? {}).length > 0) continue;
      if (predicate(group, deployment)) return { group, deployment, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-key' } };
    }
  }
  return undefined;
}

const dispatches = (deployment: Deployment, dialect: string) => deployment.operations.every((operation) => operation.providerDialectId === dialect);
const servedOn = (clientDialectId: string, dialect: string, predicate: (group: Group, deployment: Deployment) => boolean = () => true) =>
  served((group, deployment) => group.clientDialectId === clientDialectId && dispatches(deployment, dialect) && predicate(group, deployment));

const chatCompletion = () => Response.json({
  id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const responsesResult = () => Response.json({
  id: 'resp_fixture', object: 'response', created_at: 1, status: 'completed', model: 'fixture',
  output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});
const geminiResult = () => Response.json({
  candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
});

/** Records every provider request body and answers it as `reply` says; GETs are image fetches. */
function upstream(reply: () => Response, images: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {}) {
  const sent: Record<string, unknown>[] = [];
  const fetchedImages: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method === 'GET') {
      fetchedImages.push(request.url);
      const bytes = images[request.url];
      return bytes === undefined ? new Response('missing', { status: 404 }) : new Response(bytes, { headers: { 'content-type': 'image/png' } });
    }
    sent.push(JSON.parse(await request.text()) as Record<string, unknown>);
    return reply();
  }) as typeof fetch;
  return { fetch: fetchStub, sent, fetchedImages };
}

const chatAsk = (model: string, content: ChatRequest['messages'][number]['content']): ChatRequest => ({ model, messages: [{ role: 'user', content } as ChatRequest['messages'][number]] });
const responsesAsk = (model: string, ...content: InputContentPart[]): CanonicalResponseRequest => ({ model, input: [{ type: 'message', role: 'user', content: [...content, { type: 'input_text', text: 'describe it' }] }] });

describe('EngineClient image data URLs', () => {
  const chat = servedOn('openai.chat-completions', 'google.generate-content', (group) => binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.chat.image-input.v1'));
  const responses = chat === undefined ? undefined : served((group, deployment) => group.publicModelId === chat.group.publicModelId && group.clientDialectId === 'openai.responses' && dispatches(deployment, 'google.generate-content'));
  const skip = chat === undefined || responses === undefined ? 'no Google-dispatched model with image input on both Chat and Responses' : false;
  const partsSent = (sent: Record<string, unknown>) => (sent['contents'] as { parts: Record<string, unknown>[] }[]).flatMap((content) => content.parts);

  it.skipIf(skip)('sends an SDK Chat image URL source holding a data URL as inline bytes, and an https URL as a URL', async () => {
    const server = upstream(geminiResult);
    const router = createEngineClient({ fetch: server.fetch, credentials: chat!.credentials });
    await router.chat(chatAsk(chat!.group.publicModelId, [
      { type: 'image', source: { type: 'url', url: `data:image/png;base64,${PNG}` } },
      { type: 'text', text: 'describe it' },
    ]));
    await router.chat(chatAsk(chat!.group.publicModelId, [
      { type: 'image', source: { type: 'url', url: 'https://images.test/cat.png', mediaType: 'image/png' } },
      { type: 'text', text: 'describe it' },
    ]));
    assert.deepEqual(partsSent(server.sent[0]!)[0], { inlineData: { mimeType: 'image/png', data: PNG } });
    assert.deepEqual(partsSent(server.sent[1]!)[0], { fileData: { mimeType: 'image/png', fileUri: 'https://images.test/cat.png' } });
  });

  it.skipIf(skip)('sends an SDK Responses image URL source holding a data URL as inline bytes, buffered and streamed', async () => {
    const server = upstream(geminiResult);
    const router = createEngineClient({ fetch: server.fetch, credentials: responses!.credentials });
    const ask = responsesAsk(responses!.group.publicModelId, { type: 'input_image', source: { type: 'url', url: `data:image/png;base64,${PNG}` } });
    await router.respond(ask);
    assert.deepEqual(partsSent(server.sent[0]!)[0], { inlineData: { mimeType: 'image/png', data: PNG } });
  });
});

describe('EngineClient PDF in an image-only carrier', () => {
  const imageAndFile = (bindings: readonly { readonly behaviorContractId: string }[]) => binds(bindings, 'behavior.chat.image-input.v1') && binds(bindings, 'behavior.chat.file-input.v1');
  // The member that reads both may share its Group with hosts that do not, so only its key is supplied.
  const chat = servedThrough((group, deployment) => group.clientDialectId === 'openai.chat-completions' && dispatches(deployment, 'openai.chat-completions')
    && imageAndFile(singleWireOperation(group).effectiveBehaviorBindings) && imageAndFile(deployment.operations.find((operation) => operation.operationId === singleWireOperation(group).operationId)?.effectiveBehaviorBindings ?? []));
  const responses = served((group, deployment) => group.clientDialectId === 'openai.responses' && dispatches(deployment, 'openai.responses') && deployment.providerId === 'openai'
    && binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.canonical.responses.image-input.v1') && binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.canonical.responses.file-input.v1'));
  const gemini = servedOn('openai.chat-completions', 'google.generate-content', (group) => binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.chat.image-input.v1') && binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.chat.file-input.v1'));
  const documentInImage = (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.document_input.in_image_url');

  it.skipIf(chat === undefined ? 'no native Chat member with image and file input' : false)('refuses a PDF in a Chat image part before dispatch, and sends it in a file part', async () => {
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, credentials: chat!.credentials });
    for (const source of [{ type: 'base64', mediaType: 'application/pdf', data: PDF }, { type: 'url', url: `data:application/pdf;base64,${PDF}` }, { type: 'base64', mediaType: 'image/png', data: PDF }] as const) {
      await assert.rejects(router.chat(chatAsk(chat!.group.publicModelId, [{ type: 'image', source }, { type: 'text', text: 'read it' }])), documentInImage);
      await assert.rejects(router.respond(responsesAsk(chat!.group.publicModelId, { type: 'input_image', source })), documentInImage);
    }
    assert.equal(server.sent.length, 0);
    await router.chat(chatAsk(chat!.group.publicModelId, [{ type: 'file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } }, { type: 'text', text: 'read it' }]));
    assert.deepEqual((server.sent[0]!['messages'] as { content: unknown[] }[])[0]!.content[0], { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF}` } });
  });

  it.skipIf(responses === undefined ? 'no native OpenAI Responses model with image and file input' : false)('refuses a PDF in a Responses image part before dispatch, and sends it as an input_file', async () => {
    const server = upstream(responsesResult);
    const router = createEngineClient({ fetch: server.fetch, credentials: responses!.credentials });
    await assert.rejects(router.respond(responsesAsk(responses!.group.publicModelId, { type: 'input_image', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } })), documentInImage);
    await assert.rejects(router.chat(chatAsk(responses!.group.publicModelId, [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PDF } }, { type: 'text', text: 'read it' }])), documentInImage);
    assert.equal(server.sent.length, 0);
    await router.respond(responsesAsk(responses!.group.publicModelId, { type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } }));
    assert.deepEqual((server.sent[0]!['input'] as { content: unknown[] }[])[0]!.content[0], { type: 'input_file', file_data: `data:application/pdf;base64,${PDF}`, filename: 'report.pdf' });
  });

  it.skipIf(gemini === undefined ? 'no Google-dispatched Chat model with image and file input' : false)('keeps a PDF in a Gemini binary part', async () => {
    const server = upstream(geminiResult);
    const router = createEngineClient({ fetch: server.fetch, credentials: gemini!.credentials });
    await router.chat(chatAsk(gemini!.group.publicModelId, [{ type: 'image', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } }, { type: 'text', text: 'read it' }]));
    assert.deepEqual((server.sent[0]!['contents'] as { parts: unknown[] }[])[0]!.parts[0], { inlineData: { mimeType: 'application/pdf', data: PDF } });
  });
});

describe('EngineClient inline-only image readers', () => {
  const kimi = servedOn('openai.chat-completions', 'openai.chat-completions', (_group, deployment) => deployment.operations.every((operation) => binds(operation.effectiveBehaviorBindings, 'behavior.chat.inline-image-only.v1')));
  const skip = kimi === undefined ? 'no deployment reviewed to read images only inline' : false;
  const PIXEL = Uint8Array.from(Buffer.from(PNG, 'base64'));
  const imageSent = (body: Record<string, unknown>) => (body['messages'] as { content: { type: string; image_url?: { url: string } }[] }[])[0]!.content[0];

  it.skipIf(skip)('fetches a public image URL and sends its bytes inline', async () => {
    const server = upstream(chatCompletion, { 'https://images.test/cat.png': PIXEL });
    const router = createEngineClient({ fetch: server.fetch, documentFetch: server.fetch, credentials: kimi!.credentials });
    await router.chat(chatAsk(kimi!.group.publicModelId, [{ type: 'image', source: { type: 'url', url: 'https://images.test/cat.png' } }, { type: 'text', text: 'describe it' }]));
    await router.respond(responsesAsk(kimi!.group.publicModelId, { type: 'input_image', source: { type: 'url', url: 'https://images.test/cat.png' } }));
    for (const body of server.sent) assert.deepEqual(imageSent(body), { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } });
    assert.deepEqual(server.fetchedImages, ['https://images.test/cat.png', 'https://images.test/cat.png']);
  });

  it.skipIf(skip)('sends inline bytes as they are', async () => {
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, credentials: kimi!.credentials });
    await router.chat(chatAsk(kimi!.group.publicModelId, [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PNG } }, { type: 'text', text: 'describe it' }]));
    assert.deepEqual(imageSent(server.sent[0]!), { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } });
    assert.deepEqual(server.fetchedImages, []);
  });

  it.skipIf(skip)('refuses before dispatch an image it cannot fetch, or a URL scheme it cannot send', async () => {
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, documentFetch: server.fetch, credentials: kimi!.credentials });
    for (const url of ['https://images.test/missing.png', 'ftp://images.test/cat.png', 'http://127.0.0.1/cat.png']) {
      await assert.rejects(router.chat(chatAsk(kimi!.group.publicModelId, [{ type: 'image', source: { type: 'url', url } }, { type: 'text', text: 'describe it' }])),
        (error: unknown) => error instanceof DocumentInputError && error.data.attachment === 'image');
    }
    assert.equal(server.sent.length, 0);
  });

  it.skipIf(skip)('holds a documentFetch of the application\'s to the same URL checks, one call per redirect hop', async () => {
    const hops: string[] = [];
    const server = upstream(chatCompletion);
    const documentFetch = (async (input: RequestInfo | URL) => {
      hops.push(String(input));
      return hops.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://localhost./secret.png' } })
        : new Response(PIXEL, { headers: { 'content-type': 'image/png' } });
    }) as typeof fetch;
    const router = createEngineClient({ fetch: server.fetch, documentFetch, credentials: kimi!.credentials });
    await assert.rejects(router.chat(chatAsk(kimi!.group.publicModelId, [{ type: 'image', source: { type: 'url', url: 'https://images.test/cat.png' } }, { type: 'text', text: 'describe it' }])), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError);
      assert.equal(error.data.reason, 'url-refused');
      return true;
    });
    assert.deepEqual(hops, ['https://images.test/cat.png']);
    assert.equal(server.sent.length, 0);
  });
});

describe('EngineClient audio and video on reviewed Chat hosts', () => {
  const shapes = new Map<string, { readonly audio?: string; readonly video?: string } | undefined>(OPENAI_COMPATIBLE_HOSTS.map((host: OpenAiCompatibleHost) => [host.providerId, host.mediaInput]));
  const reads = (contractId: string) => servedOn('openai.chat-completions', 'openai.chat-completions', (group, deployment) => binds(singleWireOperation(group).effectiveBehaviorBindings, contractId)
    && deployment.operations.every((operation) => binds(operation.effectiveBehaviorBindings, contractId)));
  const audio = reads('behavior.chat.audio-input.v1');
  const video = reads('behavior.chat.video-input.v1');
  const firstPart = (body: Record<string, unknown>) => (body['messages'] as { content: unknown[] }[])[0]!.content[0];

  it.skipIf(audio === undefined ? 'no OpenAI-compatible Chat deployment reviewed to read audio' : false)('sends audio in the host\'s documented part', async () => {
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, credentials: audio!.credentials });
    await router.chat(chatAsk(audio!.group.publicModelId, [{ type: 'audio', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } }, { type: 'text', text: 'transcribe it' }]));
    const expected = {
      'input-audio': { type: 'input_audio', input_audio: { data: WAV, format: 'wav' } },
      'input-audio-data-url': { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${WAV}` } },
      'audio-url': { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${WAV}` } },
    }[shapes.get(audio!.deployment.providerId)?.audio ?? ''];
    assert.ok(expected !== undefined, 'a deployment reviewed to read audio is on a host with a documented audio part');
    assert.deepEqual(firstPart(server.sent[0]!), expected);
  });

  it.skipIf(video === undefined ? 'no OpenAI-compatible Chat deployment reviewed to read video' : false)('sends video in the host\'s documented part', async () => {
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, credentials: video!.credentials });
    await router.chat(chatAsk(video!.group.publicModelId, [{ type: 'video', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } }, { type: 'text', text: 'describe it' }]));
    assert.equal(shapes.get(video!.deployment.providerId)?.video, 'video-url');
    assert.deepEqual(firstPart(server.sent[0]!), { type: 'video_url', video_url: { url: `data:video/mp4;base64,${MP4}` } });
  });

  it('refuses audio before dispatch to a Chat host deployment not reviewed to read it', async () => {
    const unreviewed = reads('behavior.chat.history.v1') === undefined ? undefined : servedOn('openai.chat-completions', 'openai.chat-completions', (group, deployment) => deployment.providerId !== 'openai'
      && !binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.chat.audio-input.v1'));
    if (unreviewed === undefined) return;
    const server = upstream(chatCompletion);
    const router = createEngineClient({ fetch: server.fetch, credentials: unreviewed.credentials });
    await assert.rejects(router.chat(chatAsk(unreviewed.group.publicModelId, [{ type: 'audio', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } }, { type: 'text', text: 'transcribe it' }])));
    assert.equal(server.sent.length, 0);
  });
});

describe('EngineClient audio and video file parts on reviewed Chat hosts', () => {
  // A Responses input_file holding audio or video is that medium: each
  // reviewed host is sent its own media part, on every Responses entry point.
  // Only the member on the host under test has a credential, so it alone serves.
  type Entry = (router: EngineClient, request: CanonicalResponseRequest, options?: EngineCallOptions) => Promise<unknown>;
  const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
  const withSecrets = async <T>(call: (secrets: ReturnType<typeof createInvocationSecretRegistry>) => Promise<T>): Promise<T> => {
    const secrets = createInvocationSecretRegistry();
    try { return await call(secrets); } finally { secrets.dispose(); }
  };
  const ENTRIES: readonly (readonly [string, Entry])[] = [
    ['create', (router, request) => router.respond(request as CanonicalResponseRequest)],
    ['stream', (router, request) => drain(router.streamResponse(request as CanonicalResponseRequest))],
  ];
  const AUDIO_SHAPES: Readonly<Record<string, unknown>> = {
    'input-audio': { type: 'input_audio', input_audio: { data: WAV, format: 'wav' } },
    'input-audio-data-url': { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${WAV}` } },
    'audio-url': { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${WAV}` } },
  };
  const VIDEO_SHAPES: Readonly<Record<string, unknown>> = { 'video-url': { type: 'video_url', video_url: { url: `data:video/mp4;base64,${MP4}` } } };
  const AUDIO_FILE: InputContentPart = { type: 'input_file', filename: 'call.wav', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } };
  const VIDEO_FILE: InputContentPart = { type: 'input_file', filename: 'clip.mp4', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } };
  const fileAsk = (model: string, part: InputContentPart): CanonicalResponseRequest => ({ model, input: [{ type: 'message', role: 'user', content: [part, { type: 'input_text', text: 'what is it?' }] }] });
  const chunked = (body: Record<string, unknown>) => body['stream'] === true
    ? new Response(`data: ${JSON.stringify({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: ${JSON.stringify({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    : chatCompletion();
  function chatHost() {
    const sent: Record<string, unknown>[] = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(await (input instanceof Request ? input : new Request(input, init)).text()) as Record<string, unknown>;
      sent.push(body);
      return chunked(body);
    }) as typeof fetch;
    return { fetch: fetchStub, sent };
  }
  /** The member on `providerId` of a Responses Group reviewed for audio, by whether it reads `contractId` too. */
  function memberOn(providerId: string, contractId: string, reads: boolean) {
    for (const group of C.deploymentGroups) {
      if (!group.enabled || group.clientDialectId !== 'openai.responses' || modelGroupAddresses.has(`${group.clientDialectId} ${group.publicModelId}`)
        || !binds(singleWireOperation(group).effectiveBehaviorBindings, 'behavior.chat.audio-input.v1')) continue;
      const member = group.deploymentIds.map((id) => deployments.get(id)!).find((deployment) => deployment.providerId === providerId
        && deployment.credentialResolverRef.kind === 'environment' && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
        && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions' && binds(operation.effectiveBehaviorBindings, contractId) === reads));
      if (member !== undefined) return { model: group.publicModelId, credentials: { [member.credentialResolverRef.reference]: 'fixture-key' } };
    }
    return undefined;
  }
  const hosts: readonly OpenAiCompatibleHost[] = OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host.mediaInput !== undefined);
  const firstPart = (body: Record<string, unknown>) => (body['messages'] as { content: unknown[] }[])[0]!.content[0];

  it('covers at least one reviewed host for each medium', () => {
    assert.ok(hosts.some((host) => memberOn(host.providerId, 'behavior.chat.audio-input.v1', true) !== undefined));
    assert.ok(hosts.some((host) => memberOn(host.providerId, 'behavior.chat.video-input.v1', true) !== undefined));
  });

  for (const host of hosts) for (const [medium, contractId, part, shapes] of [
    ['audio', 'behavior.chat.audio-input.v1', AUDIO_FILE, AUDIO_SHAPES],
    ['video', 'behavior.chat.video-input.v1', VIDEO_FILE, VIDEO_SHAPES],
  ] as const) {
    const reviewed = memberOn(host.providerId, contractId, true);
    if (reviewed !== undefined) it(`sends ${medium === 'audio' ? 'an' : 'a'} ${medium} file part to a ${host.providerId} deployment reviewed for ${medium} in its own ${medium} part, on every Responses entry point`, async () => {
      const expected = shapes[host.mediaInput![medium] ?? ''];
      assert.ok(expected !== undefined, `${host.providerId} has a documented ${medium} part`);
      for (const [name, entry] of ENTRIES) {
        const server = chatHost();
        await entry(createEngineClient({ fetch: server.fetch, credentials: reviewed.credentials }), fileAsk(reviewed.model, part));
        assert.equal(server.sent.length, 1, name);
        assert.deepEqual(firstPart(server.sent[0]!), expected, name);
      }
    });

    // An audio-reviewed deployment on this host that is not reviewed for video.
    const unreviewed = memberOn(host.providerId, contractId, false);
    if (unreviewed !== undefined) it(`refuses a ${medium} file part before dispatch to a ${host.providerId} deployment not reviewed for ${medium}, on every Responses entry point`, async () => {
      for (const [name, entry] of ENTRIES) {
        const server = chatHost();
        await assert.rejects(entry(createEngineClient({ fetch: server.fetch, credentials: unreviewed.credentials }), fileAsk(unreviewed.model, part)), Error, name);
        assert.equal(server.sent.length, 0, name);
      }
    });
  }

  it.skipIf(hosts.every((host) => memberOn(host.providerId, 'behavior.chat.video-input.v1', true) === undefined) ? 'no host reviewed for audio and video' : false)('refuses a media file it cannot send inline, and a carrier holding another medium, before dispatch', async () => {
    const both = hosts.map((host) => memberOn(host.providerId, 'behavior.chat.video-input.v1', true)).find((member) => member !== undefined)!;
    for (const part of [
      { type: 'input_file', source: { type: 'url', url: 'https://media.test/call.wav', mediaType: 'audio/wav' } },
      { type: 'input_audio', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } },
      { type: 'input_video', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } },
    ] satisfies InputContentPart[]) for (const [name, entry] of ENTRIES) {
      const server = chatHost();
      await assert.rejects(entry(createEngineClient({ fetch: server.fetch, credentials: both.credentials }), fileAsk(both.model, part)), FidelityError, `${name} ${JSON.stringify(part)}`);
      assert.equal(server.sent.length, 0);
    }
  });
});

describe('EngineClient Google thinking levels through Chat', () => {
  const domains = new Map(C.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition.domain]));
  // A Google model's Chat Group bound to its own reviewed thinking levels.
  const chat = servedOn('openai.chat-completions', 'google.generate-content', (group) => singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.google.generate-content.reasoning.v2'
    && binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.effort' && parameter.parameterDomainId !== 'domain.google.thinking-level.v2')));
  const levels = (): readonly string[] => {
    const binding = singleWireOperation(chat!.group).effectiveBehaviorBindings.find((candidate) => candidate.behaviorContractId === 'behavior.google.generate-content.reasoning.v2')!;
    const domain = domains.get(binding.parameterBindings.find((parameter) => parameter.parameterId === 'reasoning.effort')!.parameterDomainId);
    assert.ok(domain?.kind === 'enum');
    return domain.values as readonly string[];
  };

  it.skipIf(chat === undefined ? 'no Google Chat Group bound to its model\'s thinking levels' : false)('sends each reviewed level as the same Gemini thinking level, and refuses one outside them before dispatch', async () => {
    const server = upstream(geminiResult);
    const router = createEngineClient({ fetch: server.fetch, credentials: chat!.credentials });
    for (const level of levels()) {
      await router.chat({ ...chatAsk(chat!.group.publicModelId, 'hi'), reasoning: { effort: level as never } });
      const config = (server.sent.at(-1)!['generationConfig'] as { thinkingConfig?: { thinkingLevel?: string } }).thinkingConfig;
      assert.equal(config?.thinkingLevel?.toLowerCase(), level);
    }
    const outside = ['minimal', 'low', 'medium', 'high', 'xhigh'].find((level) => !levels().includes(level));
    assert.ok(outside !== undefined);
    const before = server.sent.length;
    await assert.rejects(router.chat({ ...chatAsk(chat!.group.publicModelId, 'hi'), reasoning: { effort: outside as never } }));
    assert.equal(server.sent.length, before);
  });
});
