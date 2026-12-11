import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import type { ChatRequest, ContentPart, FidelityPolicy, ProviderClient } from '@tokedex/core';
import { FidelityError, createInvocationSecretRegistry, type CanonicalResponseRequest, type FidelityDecision, type InputContentPart } from '@tokedex/core/ir';
import { OPENAI_COMPATIBLE_HOSTS } from '@tokedex/openai-compatible';

import { anthropic } from '@tokedex/anthropic';
import { chat, createRouter, respond, stream, streamResponse, type TokedexRouter } from '@tokedex/core';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { openAiCompatible } from '@tokedex/openai-compatible';
import { REVIEWED_INPUT_MODALITIES } from '../../codecs/src/shared/reviewed-input-modalities.generated.js';
import { type InputModality } from './index.js';

// ── Fake upstreams ─────────────────────────────────────────────────────

interface Call { readonly url: string; readonly body: Record<string, unknown> }

function upstream(reply: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const call = { url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetch };
}

const sse = (events: readonly unknown[], done = false) => new Response(
  `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

const GEMINI_REPLY = {
  modelVersion: 'synthetic-reply',
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
};
const geminiUpstream = () => upstream((call) => call.url.includes(':streamGenerateContent') ? sse([GEMINI_REPLY]) : Response.json(GEMINI_REPLY));

const MESSAGES_REPLY = {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'synthetic-reply',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};
const messagesUpstream = () => upstream((call) => call.body['stream'] === true
  ? new Response([
    { type: 'message_start', message: { ...MESSAGES_REPLY, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  : Response.json(MESSAGES_REPLY));

const CHAT_REPLY = {
  id: 'chatcmpl_1', object: 'chat.completion', created: 0, model: 'synthetic-reply',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const chatUpstream = () => upstream((call) => call.body['stream'] === true
  ? sse([{ id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 0, model: 'synthetic-reply', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }], true)
  : Response.json(CHAT_REPLY));

// ── Attachments, in both request languages ─────────────────────────────

interface Attachment { readonly chat: ContentPart; readonly canonical: InputContentPart }

const WAV = { type: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } as const;
const AUDIO: Attachment = { chat: { type: 'audio', source: WAV }, canonical: { type: 'input_audio', source: WAV } };
const CLIP = { type: 'url', url: 'gs://synthetic-bucket/clip.mp4', mediaType: 'video/mp4' } as const;
const VIDEO: Attachment = { chat: { type: 'video', source: CLIP }, canonical: { type: 'input_video', source: CLIP } };
// Audio carried as a file: its MIME, not its carrier, decides its kind.
const AUDIO_FILE: Attachment = {
  chat: { type: 'file', filename: 'call.wav', source: WAV },
  canonical: { type: 'input_file', filename: 'call.wav', source: WAV },
};
const PDF_SOURCE = { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } as const;
const PDF: Attachment = {
  chat: { type: 'file', filename: 'brief.pdf', source: PDF_SOURCE },
  canonical: { type: 'input_file', filename: 'brief.pdf', source: PDF_SOURCE },
};
const PNG = { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } as const;
const IMAGE: Attachment = { chat: { type: 'image', source: PNG }, canonical: { type: 'input_image', source: PNG } };
const TEXT_SOURCE = { type: 'base64', mediaType: 'text/plain', data: 'aGVsbG8=' } as const;
const TEXT_FILE: Attachment = {
  chat: { type: 'file', filename: 'notes.txt', source: TEXT_SOURCE },
  canonical: { type: 'input_file', filename: 'notes.txt', source: TEXT_SOURCE },
};

const chatMessages = (parts: readonly Attachment[]) => [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'describe' }, ...parts.map((part) => part.chat)] }];
const canonicalInput = (parts: readonly Attachment[]): CanonicalResponseRequest['input'] => [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'describe' }, ...parts.map((part) => part.canonical)] },
];

// ── Every public entry point, buffered and streamed ────────────────────

const signal = () => new AbortController().signal;
// A direct canonical call carries the decision its caller admitted for this provider.
const decisionFor = (provider: ProviderClient): FidelityDecision => ({ policy: 'strict', providerProfileId: provider.profile!.id, fidelity: 'native', degradations: [] });

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) { /* the stream must open */ }
}

const withFidelity = (fidelity: FidelityPolicy | undefined) => fidelity === undefined ? {} : { fidelity };

// The SDK Chat projection over canonical execution, as the compiled Router
// serves it, on a request that names the first route's model.
const chatRequest = (router: TokedexRouter, input: Omit<ChatRequest, 'model'>, stream = false) =>
  decodeChatSdkRequest({ ...input, model: router.routes[0]!.model, ...(stream ? { stream: true } : {}) });
const createChat = async (router: TokedexRouter, input: Omit<ChatRequest, 'model'>, fidelity?: FidelityPolicy) =>
  encodeReplayableChatSdkResponse(await respond(router, chatRequest(router, input), withFidelity(fidelity)));
const streamChat = (router: TokedexRouter, input: Omit<ChatRequest, 'model'>, fidelity?: FidelityPolicy) =>
  encodeReplayableChatSdkStream(streamResponse(router, chatRequest(router, input, true), withFidelity(fidelity)));

// A canonical call that borrows a caller's secrets registry, as public ingress does.
async function withSecrets<T>(call: (secrets: ReturnType<typeof createInvocationSecretRegistry>) => Promise<T>): Promise<T> {
  const secrets = createInvocationSecretRegistry();
  try { return await call(secrets); } finally { secrets.dispose(); }
}

interface Target {
  readonly provider: ProviderClient;
  readonly model: string;
  /** The namespaced `chat()` spelling, for a built-in provider. */
  readonly namespaced?: { readonly model: string; readonly providerConfig: Record<string, unknown> };
}

interface Lane {
  readonly name: string;
  /** Runs through a core router, which takes the call's fidelity policy. */
  readonly routed?: true;
  readonly run: (target: Target, parts: readonly Attachment[], fidelity?: FidelityPolicy) => Promise<unknown>;
}

const routerFor = ({ provider, model }: Target) => createRouter({ routes: [{ provider, model }] });

const LANES: readonly Lane[] = [
  { name: 'client.chat', run: ({ provider, model }, parts) => provider.chat({ model, messages: chatMessages(parts) }, { signal: signal() }) },
  { name: 'client.stream', run: ({ provider, model }, parts) => drain(provider.stream!({ model, messages: chatMessages(parts) }, { signal: signal() })) },
  { name: 'client.invoke', run: ({ provider, model }, parts) => provider.invoke!({ model, input: canonicalInput(parts) }, { signal: signal(), fidelity: decisionFor(provider) }) },
  { name: 'client.streamEvents', run: ({ provider, model }, parts) => drain(provider.streamEvents!({ model, input: canonicalInput(parts), stream: true }, { signal: signal(), fidelity: decisionFor(provider) })) },
  { name: 'Chat projection create', routed: true, run: (target, parts, fidelity) => createChat(routerFor(target), { messages: chatMessages(parts) }, fidelity) },
  { name: 'Chat projection stream', routed: true, run: (target, parts, fidelity) => drain(streamChat(routerFor(target), { messages: chatMessages(parts) }, fidelity)) },
  {
    name: 'chat() on the hooked Chat lane', routed: true,
    run: ({ provider, model }, parts, fidelity) => chat(createRouter({ routes: [{ provider, model }], hooks: { onCompletion: [(response) => response] } }), { messages: chatMessages(parts) }, withFidelity(fidelity)),
  },
  { name: 'respond', routed: true, run: (target, parts, fidelity) => respond(routerFor(target), { model: target.model, input: canonicalInput(parts), ...withFidelity(fidelity) }) },
  { name: 'streamResponse', routed: true, run: (target, parts, fidelity) => drain(streamResponse(routerFor(target), { model: target.model, input: canonicalInput(parts), stream: true, ...withFidelity(fidelity) })) },
  {
    name: 'respond with a secrets registry', routed: true,
    run: (target, parts, fidelity) => withSecrets((secrets) => respond(routerFor(target), { model: 'public', input: canonicalInput(parts), ...withFidelity(fidelity) }, { secrets })),
  },
  {
    name: 'streamResponse with a secrets registry', routed: true,
    run: (target, parts, fidelity) => withSecrets((secrets) => drain(streamResponse(routerFor(target), { model: 'public', input: canonicalInput(parts), stream: true, ...withFidelity(fidelity) }, { secrets }))),
  },

];

/** Every FidelityError a refusal carries, however its lane wraps it. */
function fidelityErrors(error: unknown, seen = new Set<unknown>()): FidelityError[] {
  if (error === null || typeof error !== 'object' || seen.has(error)) return [];
  seen.add(error);
  if (error instanceof FidelityError) return [error];
  const value = error as { readonly cause?: unknown; readonly data?: { readonly cause?: unknown; readonly attempts?: readonly { readonly error?: unknown }[] } };
  return [
    ...fidelityErrors(value.cause, seen),
    ...fidelityErrors(value.data?.cause, seen),
    ...(value.data?.attempts ?? []).flatMap((attempt) => fidelityErrors(attempt.error, seen)),
  ];
}

/** Every issue code a refusal carries. */
const refusalCodes = (error: unknown): string[] => fidelityErrors(error).flatMap((refusal) => refusal.issues.flatMap((issue) => issue.code === undefined ? [] : [issue.code]));

const CODES: Readonly<Record<InputModality, string>> = {
  image: 'provider.image_input.unsupported',
  file: 'provider.document_input.unsupported',
  audio: 'provider.audio_input.unsupported',
  video: 'provider.video_input.unsupported',
};
const FEATURES: Readonly<Record<InputModality, RegExp>> = { image: /image input/u, file: /document input/u, audio: /audio input/u, video: /video input/u };

/** Each upstream's own call list, read after the refusal settles, so a late call is seen. */
async function refusedBeforeFetch(run: () => Promise<unknown>, upstreams: readonly (readonly Call[])[], kind: InputModality, label: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.match((error as Error).message, FEATURES[kind], label);
    assert.ok(refusalCodes(error).includes(CODES[kind]), `${label}: ${(error as Error).message}`);
    return true;
  }, label);
  assert.deepEqual(upstreams.map((calls) => calls.length), upstreams.map(() => 0), `${label}: no upstream call`);
}

// ── Catalogue authority, read from the committed SDK projection ────────

function reviewedModels(provider: ProviderClient, providerDialectId: string): ReadonlyMap<string, readonly InputModality[]> {
  return new Map(REVIEWED_INPUT_MODALITIES.filter((wire) => wire.providerId === provider.name && wire.providerDialectId === providerDialectId).flatMap((wire) => [...wire.models]));
}

const GEMINI_MODELS = reviewedModels(google({ apiKey: 'k' }), 'google.generate-content');
const MESSAGES_MODELS = reviewedModels(anthropic({ apiKey: 'k' }), 'anthropic.messages');
// Each Messages client states its wire record, which these cases do not test,
// so a reviewed model's own record is never read.
const MESSAGES_WIRE = { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'absent' } as const;
const hasAll = (kinds: readonly InputModality[], wanted: readonly InputModality[]) => wanted.every((kind) => kinds.includes(kind));
const firstModel = (models: ReadonlyMap<string, readonly InputModality[]>, accept: (kinds: readonly InputModality[]) => boolean) => [...models].find(([, kinds]) => accept(kinds))?.[0];

const geminiTarget = (model: string, fetch: typeof globalThis.fetch, inputModalities?: readonly InputModality[]): Target => ({
  provider: google({ apiKey: 'k', fetch, ...(inputModalities === undefined ? {} : { inputModalities }) }),
  model,
  namespaced: { model: `google/${model}`, providerConfig: { apiKey: 'k', fetch, ...(inputModalities === undefined ? {} : { inputModalities }) } },
});

function geminiParts(call: Call | undefined): unknown[] {
  return ((call?.body['contents'] as { parts?: unknown[] }[] | undefined) ?? []).flatMap((content) => content.parts ?? []);
}

const sentGeminiMedia = (call: Call | undefined, mimeType: string) => geminiParts(call).some((part) => {
  const value = part as { inlineData?: { mimeType?: string }; fileData?: { mimeType?: string } };
  return value.inlineData?.mimeType === mimeType || value.fileData?.mimeType === mimeType;
});

describe('SDK attachment admission on catalogue-reviewed Gemini routes', () => {
  const lacking = firstModel(GEMINI_MODELS, (kinds) => !kinds.includes('audio') && !kinds.includes('video'));
  const capable = firstModel(GEMINI_MODELS, (kinds) => hasAll(kinds, ['image', 'file', 'audio', 'video']));


  for (const lane of LANES) {
    it(`${lane.name}: every reviewed model is sent exactly the audio and video the catalogue admits`, async () => {
      for (const [model, kinds] of GEMINI_MODELS) {
        for (const [kind, attachment, mime] of [['audio', AUDIO, 'audio/wav'], ['video', VIDEO, 'video/mp4'], ['audio', AUDIO_FILE, 'audio/wav']] as const) {
          const wire = geminiUpstream();
          const label = `${lane.name} ${model} ${attachment.chat.type} ${kind}`;
          if (kinds.includes(kind)) {
            await lane.run(geminiTarget(model, wire.fetch), [attachment]);
            assert.equal(wire.calls.length, 1, label);
            assert.ok(wire.calls[0]!.url.includes(`/models/${model}:`), label);
            assert.ok(sentGeminiMedia(wire.calls[0], mime), `${label}: the media reaches the wire intact`);
          } else {
            await refusedBeforeFetch(() => lane.run(geminiTarget(model, wire.fetch), [attachment]), [wire.calls], kind, label);
          }
        }
      }
    });
  }



  it('reads raw provider carriers and client defaults, which cannot bypass the check', async () => {
    const audioInstruction = { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] };
    const contents = [{ role: 'user', parts: [{ text: 'describe' }, { fileData: { mimeType: 'video/mp4', fileUri: 'gs://synthetic-bucket/clip.mp4' } }] }];
    const cases: readonly { readonly label: string; readonly kind: InputModality; readonly run: (fetch: typeof globalThis.fetch, model: string) => Promise<unknown> }[] = [
      {
        label: 'Chat projection systemInstruction option', kind: 'audio',
        run: (fetch, model) => createChat(createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch }), model }] }), { messages: chatMessages([]), providerOptions: { google: { systemInstruction: audioInstruction } } }),
      },
      {
        label: 'client defaultArgs systemInstruction', kind: 'audio',
        run: (fetch, model) => respond(createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch, defaultArgs: { systemInstruction: audioInstruction } }), model }] }), { model, input: 'describe' }),
      },
      {
        label: 'client.chat contents passthrough', kind: 'video',
        run: (fetch, model) => google({ apiKey: 'k', fetch }).chat({ model, messages: chatMessages([]), providerOptions: { google: { contents } } }, { signal: signal() }),
      },
    ];
    for (const entry of cases) {
      const refused = geminiUpstream();
      await refusedBeforeFetch(() => entry.run(refused.fetch, lacking!), [refused.calls], entry.kind, entry.label);
      const admitted = geminiUpstream();
      await entry.run(admitted.fetch, capable!);
      assert.equal(admitted.calls.length, 1, entry.label);
    }
  });
});

describe('SDK attachment admission on catalogue-reviewed Messages routes', () => {
  const fileCapable = firstModel(MESSAGES_MODELS, (kinds) => hasAll(kinds, ['image', 'file']));
  const messagesTarget = (model: string, fetch: typeof globalThis.fetch): Target => ({
    provider: anthropic({ apiKey: 'k', fetch, maxOutputTokens: 256, messagesWire: MESSAGES_WIRE }),
    model,
    namespaced: { model: `anthropic/${model}`, providerConfig: { apiKey: 'k', fetch, maxOutputTokens: 256, messagesWire: MESSAGES_WIRE } },
  });
  const userBlocks = (call: Call | undefined): readonly { readonly type?: string }[] => {
    const content = (call?.body['messages'] as { content?: unknown }[] | undefined)?.[0]?.content;
    return typeof content === 'string' ? [{ type: 'text' }] : (content ?? []) as { type?: string }[];
  };

  it('sends a PDF as a document, an image as an image and text as text, on every lane', async () => {
    assert.ok(fileCapable !== undefined);
    for (const lane of LANES) {
      for (const [parts, expected] of [[[PDF], 'document'], [[IMAGE], 'image'], [[], 'text']] as const) {
        const wire = messagesUpstream();
        await lane.run(messagesTarget(fileCapable, wire.fetch), parts);
        assert.equal(wire.calls.length, 1, `${lane.name} ${expected}`);
        assert.ok(userBlocks(wire.calls[0]).some((block) => block.type === expected), `${lane.name} ${expected}: ${JSON.stringify(userBlocks(wire.calls[0]))}`);
      }
    }
  });



  it('refuses audio and video before fetch, as the Messages wire has no block for either', async () => {
    for (const lane of LANES) {
      for (const [kind, attachment] of [['audio', AUDIO], ['video', VIDEO]] as const) {
        const wire = messagesUpstream();
        await assert.rejects(() => lane.run(messagesTarget(fileCapable!, wire.fetch), [attachment]), Error, `${lane.name} ${kind}`);
        assert.equal(wire.calls.length, 0, `${lane.name} ${kind}`);
      }
    }
  });
});

describe('SDK attachment admission on a reviewed route without file authority', () => {
  // A reviewed OpenAI-compatible host and one of its models the catalogue
  // admits images for but not documents.
  const route = OPENAI_COMPATIBLE_HOSTS.flatMap((host) => [...REVIEWED_INPUT_MODALITIES.find((wire) => wire.providerId === host.providerId && wire.providerDialectId === 'openai.chat-completions')?.models ?? []]
    .filter(([, kinds]) => kinds.includes('image') && !kinds.includes('file'))
    .map(([model]) => ({ host, model })))[0];
  const target = (fetch: typeof globalThis.fetch): Target => ({
    provider: openAiCompatible({ reviewedHost: route!.host.providerId, baseUrl: route!.host.origin, apiKey: 'k', fetch }),
    model: route!.model,
  });
  const userContent = (call: Call | undefined) => (call?.body['messages'] as { content?: unknown }[] | undefined)?.at(-1)?.content;
  const openAiImageModel = firstModel(reviewedModels(openai({ apiKey: 'k' }), 'openai.chat-completions'), (kinds) => kinds.includes('image'));



  it('refuses a document before fetch, and sends an image, a text file as text, and plain text', async () => {
    assert.ok(route !== undefined);
    for (const lane of LANES.filter((entry) => entry.name !== 'namespaced chat()')) {
      const refused = chatUpstream();
      await refusedBeforeFetch(() => lane.run(target(refused.fetch), [PDF]), [refused.calls], 'file', `${lane.name} pdf`);
      for (const [parts, sent] of [[[IMAGE], /image_url/u], [[TEXT_FILE], /<file name=\\"notes.txt\\">/u], [[], /describe/u]] as const) {
        const wire = chatUpstream();
        await lane.run(target(wire.fetch), parts);
        assert.equal(wire.calls.length, 1, `${lane.name} ${String(sent)}`);
        assert.match(JSON.stringify(userContent(wire.calls[0])), sent, lane.name);
      }
    }
  });
});

describe('SDK attachment admission across routes', () => {
  const lacking = firstModel(GEMINI_MODELS, (kinds) => !kinds.includes('audio'));
  const capable = firstModel(GEMINI_MODELS, (kinds) => hasAll(kinds, ['image', 'file', 'audio']));
  const reviewedMessages = firstModel(MESSAGES_MODELS, (kinds) => hasAll(kinds, ['image', 'file']));
  const combination = [IMAGE, PDF, AUDIO];

  function members(): { readonly messages: ReturnType<typeof upstream>; readonly gemini: ReturnType<typeof upstream>; readonly routes: { readonly provider: ProviderClient; readonly model: string }[] } {
    const messages = messagesUpstream();
    const gemini = geminiUpstream();
    return {
      messages, gemini,
      routes: [
        { provider: anthropic({ apiKey: 'k', fetch: messages.fetch, maxOutputTokens: 256, messagesWire: MESSAGES_WIRE }), model: reviewedMessages! },
        { provider: google({ apiKey: 'k', fetch: gemini.fetch }), model: lacking! },
        { provider: google({ apiKey: 'k', fetch: gemini.fetch }), model: capable! },
      ],
    };
  }

  const multiRouteLanes: readonly { readonly name: string; readonly run: (router: TokedexRouter, parts: readonly Attachment[]) => Promise<unknown> }[] = [
    { name: 'Chat projection create', run: (router, parts) => createChat(router, { messages: chatMessages(parts) }) },
    { name: 'Chat projection stream', run: (router, parts) => drain(streamChat(router, { messages: chatMessages(parts) })) },
    { name: 'respond with a secrets registry', run: (router, parts) => withSecrets((secrets) => respond(router, { model: 'public', input: canonicalInput(parts) }, { secrets })) },
    {
      name: 'streamResponse with a secrets registry',
      run: (router, parts) => withSecrets((secrets) => drain(streamResponse(router, { model: 'public', input: canonicalInput(parts), stream: true }, { secrets }))),
    },
  ];

  it('skips members that cannot take the whole combination and dispatches only to one that can', async () => {
    assert.ok(lacking !== undefined && capable !== undefined && reviewedMessages !== undefined);
    for (const lane of multiRouteLanes) {
      const { messages, gemini, routes: configured } = members();
      await lane.run(createRouter({ routes: configured }), combination);
      assert.equal(messages.calls.length, 0, lane.name);
      assert.deepEqual(gemini.calls.map((call: Call): boolean => call.url.includes(`/models/${capable!}:`)), [true], lane.name);
      assert.ok(sentGeminiMedia(gemini.calls[0], 'audio/wav') && sentGeminiMedia(gemini.calls[0], 'application/pdf') && sentGeminiMedia(gemini.calls[0], 'image/png'), lane.name);
    }
  });

  it('refuses before fetch when no member can take the combination', async () => {
    for (const lane of multiRouteLanes) {
      const { messages, gemini, routes: configured } = members();
      await refusedBeforeFetch(() => lane.run(createRouter({ routes: configured.slice(0, 2) }), combination), [messages.calls, gemini.calls], 'audio', lane.name);
    }
  });
});

describe('SDK attachment admission without reviewed authority', () => {
  const UNREVIEWED = 'synthetic-unreviewed-model';

  it('refuses attachments to a model the catalogue does not review unless the client declares them', async () => {
    for (const lane of LANES) {
      const refused = geminiUpstream();
      await refusedBeforeFetch(() => lane.run(geminiTarget(UNREVIEWED, refused.fetch), [AUDIO]), [refused.calls], 'audio', `${lane.name} undeclared`);
      const declared = geminiUpstream();
      await lane.run(geminiTarget(UNREVIEWED, declared.fetch, ['audio']), [AUDIO]);
      assert.equal(declared.calls.length, 1, `${lane.name} declared`);
      assert.ok(sentGeminiMedia(declared.calls[0], 'audio/wav'), lane.name);
      const undeclaredKind = geminiUpstream();
      await refusedBeforeFetch(() => lane.run(geminiTarget(UNREVIEWED, undeclaredKind.fetch, ['audio']), [VIDEO]), [undeclaredKind.calls], 'video', `${lane.name} other kind`);
      const text = geminiUpstream();
      await lane.run(geminiTarget(UNREVIEWED, text.fetch), []);
      assert.equal(text.calls.length, 1, `${lane.name} text`);
    }
  });

  it('refuses a document to an unreviewed Messages model unless the client declares it', async () => {
    const refused = messagesUpstream();
    await refusedBeforeFetch(() => anthropic({ apiKey: 'k', fetch: refused.fetch, maxOutputTokens: 256, messagesWire: MESSAGES_WIRE }).chat({ model: UNREVIEWED, messages: chatMessages([PDF]) }, { signal: signal() }), [refused.calls], 'file', 'undeclared');
    const declared = messagesUpstream();
    await anthropic({ apiKey: 'k', fetch: declared.fetch, maxOutputTokens: 256, messagesWire: MESSAGES_WIRE, inputModalities: ['file'] }).chat({ model: UNREVIEWED, messages: chatMessages([PDF]) }, { signal: signal() });
    assert.equal(declared.calls.length, 1);
  });

  it('keeps a custom OpenAI-compatible host on its declarations, outside catalogue authority', async () => {
    const custom = (fetch: typeof globalThis.fetch, inputModalities?: readonly InputModality[]) => openAiCompatible({
      baseUrl: 'http://127.0.0.1:9', fetch, ...(inputModalities === undefined ? {} : { inputModalities }),
    });
    // Nothing declared: the request is sent as the host's documented passthrough.
    const passthrough = chatUpstream();
    await custom(passthrough.fetch).chat({ model: UNREVIEWED, messages: chatMessages([IMAGE]) }, { signal: signal() });
    assert.equal(passthrough.calls.length, 1);
    // Declared: only the declared kinds are sent.
    const declared = chatUpstream();
    await refusedBeforeFetch(() => custom(declared.fetch, ['image']).chat({ model: UNREVIEWED, messages: chatMessages([PDF]) }, { signal: signal() }), [declared.calls], 'file', 'declared custom host');
    await custom(declared.fetch, ['image']).chat({ model: UNREVIEWED, messages: chatMessages([IMAGE]) }, { signal: signal() });
    assert.equal(declared.calls.length, 1);
  });

  it('refuses a malformed declaration at construction', () => {
    assert.throws(() => google({ apiKey: 'k', inputModalities: ['audio', 'audio'] }), /inputModalities must list distinct kinds/u);
    assert.throws(() => anthropic({ apiKey: 'k', inputModalities: ['pdf' as InputModality] }), /inputModalities must list distinct kinds/u);
  });
});

// ── Raw Chat overrides: what the encoder actually sends ────────────────

type ChatInput = Omit<ChatRequest, 'model'>;

interface OverrideLane {
  readonly name: string;
  readonly run: (provider: ProviderClient, model: string, input: ChatInput, fidelity: FidelityPolicy) => Promise<unknown>;
}

const hookedRouter = (provider: ProviderClient, model: string) => createRouter({ routes: [{ provider, model }], hooks: { onCompletion: [(response) => response] } });

// The legacy Chat lane, where a supported raw override wins over the field the encoder writes.
const OVERRIDE_LANES: readonly OverrideLane[] = [
  { name: 'client.chat', run: (provider, model, input, fidelity) => provider.chat({ ...input, model }, { signal: signal(), fidelity }) },
  { name: 'client.stream', run: (provider, model, input, fidelity) => drain(provider.stream!({ ...input, model }, { signal: signal(), fidelity })) },
  { name: 'chat() on the hooked Chat lane', run: (provider, model, input, fidelity) => chat(hookedRouter(provider, model), input, { fidelity }) },
  { name: 'stream() on the hooked Chat lane', run: (provider, model, input, fidelity) => drain(stream(hookedRouter(provider, model), input, { fidelity })) },
];
// The Chat projection over canonical execution, where the same override collides with the encoded field and is refused.
const CANONICAL_CHAT_LANES: readonly OverrideLane[] = [
  { name: 'Chat projection create', run: (provider, model, input, fidelity) => createChat(createRouter({ routes: [{ provider, model }] }), input, fidelity) },
  { name: 'Chat projection stream', run: (provider, model, input, fidelity) => drain(streamChat(createRouter({ routes: [{ provider, model }] }), input, fidelity)) },
];
const POLICIES: readonly FidelityPolicy[] = ['strict', 'best_effort'];

async function refusedCollision(run: () => Promise<unknown>, calls: readonly Call[], label: string): Promise<void> {
  await assert.rejects(run, /canonical field override/u, label);
  assert.equal(calls.length, 0, `${label}: no upstream call`);
}

describe('SDK attachment admission of a raw Chat Completions conversation', () => {
  // OpenAI's Chat wire need not review a model, so the client declares the kinds a reviewed one would carry:
  // images and documents, never audio or video, for an invented model the catalogue does not review.
  const DECLARED: readonly InputModality[] = ['image', 'file'];
  const model = 'synthetic-chat-model';
  // Authority for both kinds lets each input check pass, so only the carrier can refuse a document in an image part.
  const both = model;
  const AUDIO_URL = 'data:audio/wav;base64,UklGRg==';
  const VIDEO_URL = 'data:video/mp4;base64,AAAA';
  const IMAGE_URL = 'data:image/png;base64,iVBORw0KGgo=';
  const imageUrlMessages = (url: string) => [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url } }] }];
  const input = (url?: string): ChatInput => ({ messages: chatMessages([]), ...(url === undefined ? {} : { providerOptions: { openai: { messages: imageUrlMessages(url) } } }) });
  const client = (fetch: typeof globalThis.fetch, defaultArgs?: Record<string, unknown>) => openai({ apiKey: 'k', fetch, inputModalities: DECLARED, ...(defaultArgs === undefined ? {} : { defaultArgs }) });
  // A reviewed OpenAI-compatible host and one of its models the catalogue admits no images for.
  const hostWithoutImages = OPENAI_COMPATIBLE_HOSTS.flatMap((host) => [...REVIEWED_INPUT_MODALITIES.find((wire) => wire.providerId === host.providerId && wire.providerDialectId === 'openai.chat-completions')?.models ?? []]
    .filter(([, kinds]) => !kinds.includes('image'))
    .map(([hostModel]) => ({ host, model: hostModel })))[0];


  it('refuses an image part carrying audio or video before fetch, and sends a valid image override intact', async () => {
    for (const lane of OVERRIDE_LANES) {
      for (const fidelity of POLICIES) {
        for (const [kind, url] of [['audio', AUDIO_URL], ['video', VIDEO_URL]] as const) {
          const wire = chatUpstream();
          await refusedBeforeFetch(() => lane.run(client(wire.fetch), model, input(url), fidelity), [wire.calls], kind, `${lane.name} ${fidelity} ${kind}`);
        }
        const wire = chatUpstream();
        await lane.run(client(wire.fetch), model, input(IMAGE_URL), fidelity);
        assert.equal(wire.calls.length, 1, `${lane.name} ${fidelity} image`);
        assert.equal(wire.calls[0]!.body['model'], model);
        assert.deepEqual(wire.calls[0]!.body['messages'], imageUrlMessages(IMAGE_URL), `${lane.name} ${fidelity}: the image reaches the wire intact`);
      }
    }
  });

  it('judges the conversation a per-call override sends over a client default, as dispatch does', async () => {
    for (const lane of OVERRIDE_LANES) {
      const sent = chatUpstream();
      await lane.run(client(sent.fetch, { messages: imageUrlMessages(AUDIO_URL) }), model, input(IMAGE_URL), 'strict');
      assert.equal(sent.calls.length, 1, lane.name);
      assert.deepEqual(sent.calls[0]!.body['messages'], imageUrlMessages(IMAGE_URL), lane.name);
      const refused = chatUpstream();
      await refusedBeforeFetch(() => lane.run(client(refused.fetch, { messages: imageUrlMessages(AUDIO_URL) }), model, input(), 'strict'), [refused.calls], 'audio', `${lane.name} default`);
    }
  });

  it('neither fetches nor encodes an attachment the raw conversation replaces', async () => {
    const pdfUrl: ContentPart = { type: 'file', filename: 'brief.pdf', source: { type: 'url', url: 'https://example.invalid/brief.pdf', mediaType: 'application/pdf' } };
    const textMessages = [{ role: 'user', content: 'plain text' }];
    for (const lane of OVERRIDE_LANES) {
      const documents: string[] = [];
      const fetchDocument: typeof globalThis.fetch = async (url) => {
        documents.push(String(url));
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { headers: { 'content-type': 'application/pdf' } });
      };
      // Chat Completions cannot encode audio, and a document URL is fetched before dispatch.
      const typed: ChatInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, AUDIO.chat, pdfUrl] }] };
      const replaced = chatUpstream();
      await lane.run(openai({ apiKey: 'k', fetch: replaced.fetch, fetchDocument, inputModalities: DECLARED }), model, { ...typed, providerOptions: { openai: { messages: textMessages } } }, 'strict');
      assert.equal(replaced.calls.length, 1, lane.name);
      assert.deepEqual(replaced.calls[0]!.body['messages'], textMessages, `${lane.name}: only the replacement is sent`);
      assert.deepEqual(documents, [], `${lane.name}: the replaced document is not fetched`);
      // The same document, sent, is fetched.
      const sent = chatUpstream();
      await lane.run(openai({ apiKey: 'k', fetch: sent.fetch, fetchDocument, inputModalities: DECLARED }), model, { messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, pdfUrl] }] }, 'strict');
      assert.equal(sent.calls.length, 1, lane.name);
      assert.deepEqual(documents, ['https://example.invalid/brief.pdf'], lane.name);
    }
  });

  it('applies the same effective conversation on a reviewed OpenAI-compatible host', async () => {
    const route = hostWithoutImages;
    assert.ok(route !== undefined);
    const textMessages = [{ role: 'user', content: 'plain text' }];
    for (const lane of OVERRIDE_LANES) {
      const client = (fetch: typeof globalThis.fetch) => openAiCompatible({ reviewedHost: route.host.providerId, baseUrl: route.host.origin, apiKey: 'k', fetch });
      const sent = chatUpstream();
      const host = client(sent.fetch);
      await lane.run(host, route.model, { messages: chatMessages([IMAGE]), providerOptions: { [host.name]: { messages: textMessages } } }, 'strict');
      assert.equal(sent.calls.length, 1, lane.name);
      assert.deepEqual(sent.calls[0]!.body['messages'], textMessages, lane.name);
      const refused = chatUpstream();
      await refusedBeforeFetch(() => lane.run(client(refused.fetch), route.model, { messages: chatMessages([IMAGE]) }, 'strict'), [refused.calls], 'image', lane.name);
    }
  });

  describe('a document in an image_url part', () => {
    const PDF_URL = 'data:application/pdf;base64,JVBERi0=';
    const pdfInImageUrl = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: PDF_URL } }] }];
    const pdfInFile = [{ role: 'user', content: [{ type: 'file', file: { filename: 'brief.pdf', file_data: PDF_URL } }] }];
    const IN_IMAGE_URL = '$.providerOptions.other["openai"]["messages"][0].content[0].image_url';
    const withMessages = (messages: readonly unknown[]): ChatInput => ({ messages: chatMessages([]), providerOptions: { openai: { messages } } });

    async function refusedInImageUrl(run: () => Promise<unknown>, calls: readonly Call[], label: string): Promise<void> {
      await assert.rejects(run, (error: unknown) => {
        const issues = fidelityErrors(error).filter((refusal) => refusal.phase === 'request').flatMap((refusal) => refusal.issues);
        const issue = issues.find((candidate) => candidate.code === 'provider.document_input.in_image_url');
        assert.ok(issue !== undefined, `${label}: ${(error as Error).message}`);
        assert.equal(issue.path, IN_IMAGE_URL, label);
        assert.equal(issue.fidelity, 'unsupported', label);
        assert.match(issue.reason ?? '', /send a document in a file part/u, label);
        // Authority for both kinds raises nothing else.
        assert.deepEqual(issues.map((candidate) => candidate.code), ['provider.document_input.in_image_url'], label);
        assert.match((error as Error).message, /image_url/u, label);
        return true;
      }, label);
      assert.equal(calls.length, 0, `${label}: zero fetch calls`);
    }


    it('refuses a PDF data URL in a raw image_url before fetch, and sends the PDF in a file part and an image in image_url', async () => {
      for (const lane of OVERRIDE_LANES) {
        for (const fidelity of POLICIES) {
          const label = `${lane.name} ${fidelity}`;
          const refused = chatUpstream();
          await refusedInImageUrl(() => lane.run(client(refused.fetch), both, withMessages(pdfInImageUrl), fidelity), refused.calls, label);
          for (const [shape, messages] of [['file', pdfInFile], ['image_url', imageUrlMessages(IMAGE_URL)]] as const) {
            const wire = chatUpstream();
            await lane.run(client(wire.fetch), both, withMessages(messages), fidelity);
            assert.equal(wire.calls.length, 1, `${label} ${shape}`);
            assert.equal(wire.calls[0]!.body['model'], both, `${label} ${shape}`);
            assert.deepEqual(wire.calls[0]!.body['messages'], messages, `${label}: the ${shape} part reaches the wire intact`);
          }
        }
      }
    });

    it('judges the image_url a per-call override sends over a client default, as dispatch does', async () => {
      for (const lane of OVERRIDE_LANES) {
        const sent = chatUpstream();
        await lane.run(client(sent.fetch, { messages: pdfInImageUrl }), both, withMessages(pdfInFile), 'strict');
        assert.equal(sent.calls.length, 1, lane.name);
        assert.deepEqual(sent.calls[0]!.body['messages'], pdfInFile, lane.name);
        const byDefault = chatUpstream();
        await refusedInImageUrl(() => lane.run(client(byDefault.fetch, { messages: pdfInImageUrl }), both, { messages: chatMessages([]) }, 'strict'), byDefault.calls, `${lane.name} default`);
        const perCall = chatUpstream();
        await refusedInImageUrl(() => lane.run(client(perCall.fetch, { messages: pdfInFile }), both, withMessages(pdfInImageUrl), 'strict'), perCall.calls, `${lane.name} per call`);
      }
    });
  });

  it('refuses the same override before fetch on the canonical Chat projection, where it collides', async () => {
    for (const lane of CANONICAL_CHAT_LANES) {
      for (const fidelity of POLICIES) {
        const wire = chatUpstream();
        const chatCompletions = openai({ apiKey: 'k', fetch: wire.fetch, api: 'chat_completions', inputModalities: DECLARED });
        await refusedCollision(() => lane.run(chatCompletions, model, input(IMAGE_URL), fidelity), wire.calls, `${lane.name} ${fidelity}`);
      }
    }
  });
});

describe('SDK attachment admission of a raw Gemini conversation', () => {
  const lacking = firstModel(GEMINI_MODELS, (kinds) => !kinds.includes('audio'));
  const capable = firstModel(GEMINI_MODELS, (kinds) => kinds.includes('audio'));
  const TEXT_CONTENTS = [{ role: 'user', parts: [{ text: 'plain text' }] }];
  const AUDIO_PART = { inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } };
  const AUDIO_CONTENTS = [{ role: 'user', parts: [{ text: 'describe' }, AUDIO_PART] }];
  const input = (parts: readonly Attachment[], options?: Record<string, unknown>): ChatInput => ({ messages: chatMessages(parts), ...(options === undefined ? {} : { providerOptions: { google: options } }) });
  const client = (fetch: typeof globalThis.fetch, defaultArgs?: Record<string, unknown>) => google({ apiKey: 'k', fetch, ...(defaultArgs === undefined ? {} : { defaultArgs }) });


  it('sends exactly the raw text that replaces a typed attachment, and refuses raw audio that replaces typed text', async () => {
    for (const lane of OVERRIDE_LANES) {
      for (const fidelity of POLICIES) {
        const label = `${lane.name} ${fidelity}`;
        const sent = geminiUpstream();
        await lane.run(client(sent.fetch), lacking!, input([AUDIO], { contents: TEXT_CONTENTS }), fidelity);
        assert.equal(sent.calls.length, 1, label);
        assert.ok(sent.calls[0]!.url.includes(`/models/${lacking!}:`), label);
        assert.deepEqual(sent.calls[0]!.body['contents'], TEXT_CONTENTS, `${label}: only the replacement is sent`);
        const refused = geminiUpstream();
        await refusedBeforeFetch(() => lane.run(client(refused.fetch), lacking!, input([], { contents: AUDIO_CONTENTS }), fidelity), [refused.calls], 'audio', `${label} raw audio`);
      }
    }
  });

  it('refuses an attachment in a carrier that survives the replaced conversation', async () => {
    for (const lane of OVERRIDE_LANES) {
      for (const fidelity of POLICIES) {
        const wire = geminiUpstream();
        await refusedBeforeFetch(() => lane.run(client(wire.fetch), lacking!, input([], { contents: TEXT_CONTENTS, systemInstruction: { parts: [AUDIO_PART] } }), fidelity),
          [wire.calls], 'audio', `${lane.name} ${fidelity}`);
      }
    }
  });

  it('judges the conversation a per-call override sends over a client default, as dispatch does', async () => {
    for (const lane of OVERRIDE_LANES) {
      const overridden = geminiUpstream();
      await lane.run(client(overridden.fetch, { contents: AUDIO_CONTENTS }), lacking!, input([], { contents: TEXT_CONTENTS }), 'strict');
      assert.equal(overridden.calls.length, 1, lane.name);
      assert.deepEqual(overridden.calls[0]!.body['contents'], TEXT_CONTENTS, `${lane.name}: the per-call conversation wins`);
      const defaulted = geminiUpstream();
      await refusedBeforeFetch(() => lane.run(client(defaulted.fetch, { contents: AUDIO_CONTENTS }), lacking!, input([]), 'strict'), [defaulted.calls], 'audio', `${lane.name} default`);
      // On the Chat lane a default replaces the encoded conversation too.
      const replaced = geminiUpstream();
      await lane.run(client(replaced.fetch, { contents: TEXT_CONTENTS }), lacking!, input([AUDIO]), 'strict');
      assert.equal(replaced.calls.length, 1, `${lane.name} default text`);
      assert.deepEqual(replaced.calls[0]!.body['contents'], TEXT_CONTENTS, `${lane.name}: the default conversation is sent`);
    }
  });

  it('does not analyse an attachment the raw conversation replaces', async () => {
    const original: ChatInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' }, detail: 'original' }] }] };
    for (const lane of OVERRIDE_LANES) {
      const sent = geminiUpstream();
      await lane.run(client(sent.fetch), capable!, { ...original, providerOptions: { google: { contents: TEXT_CONTENTS } } }, 'strict');
      assert.equal(sent.calls.length, 1, lane.name);
      assert.deepEqual(sent.calls[0]!.body['contents'], TEXT_CONTENTS, lane.name);
      // Sent, Gemini is not reviewed for that detail.
      const refused = geminiUpstream();
      await assert.rejects(() => lane.run(client(refused.fetch), capable!, original, 'strict'), /original image detail/u, lane.name);
      assert.equal(refused.calls.length, 0, lane.name);
    }
  });

  it('keeps the canonical Chat projection on the typed request, refusing the override as a collision', async () => {
    for (const lane of CANONICAL_CHAT_LANES) {
      for (const fidelity of POLICIES) {
        const collided = geminiUpstream();
        await refusedCollision(() => lane.run(client(collided.fetch), capable!, input([AUDIO], { contents: TEXT_CONTENTS }), fidelity), collided.calls, `${lane.name} ${fidelity}`);
        // The typed audio is what this lane would send, so a route without audio is refused for it.
        const refused = geminiUpstream();
        await refusedBeforeFetch(() => lane.run(client(refused.fetch), lacking!, input([AUDIO], { contents: TEXT_CONTENTS }), fidelity), [refused.calls], 'audio', `${lane.name} ${fidelity} typed audio`);
      }
    }
  });
});
