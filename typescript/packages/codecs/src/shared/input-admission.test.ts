import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ConfigurationError } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type InputContentPart, type InputItem, type JsonObject } from '@tokedex/core/ir';

import {
  declaredInputModalities,
  inputModalityIssues,
  refuseUnsupportedInput,
  type InputModality,
  type InputModalityPolicy,
} from './input-admission.js';
import { INPUT_MODALITIES, rawEncoding, sentRequest } from './input-modalities.js';

const MODEL = 'synthetic-model';

function request(parts: readonly InputContentPart[], extra: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return { model: MODEL, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, ...parts] }], ...extra };
}

// No providerId: the catalogue reviews nothing here, so only the declaration decides.
function policy(providerDialectId: string, declared?: readonly InputModality[], unreviewed: InputModalityPolicy['unreviewed'] = 'refuse'): InputModalityPolicy {
  return { providerDialectId, unreviewed, ...(declared !== undefined ? { declared } : {}) };
}

const refused = (issues: readonly { readonly feature: string }[]) => issues.map((issue) => issue.feature);

const GEMINI = 'google.generate-content';
const CHAT = 'openai.chat-completions';

const image: InputContentPart = { type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } };
const pdf: InputContentPart = { type: 'input_file', filename: 'brief.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } };
const clip: InputContentPart = { type: 'input_audio', source: { type: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } };
const video: InputContentPart = { type: 'input_video', source: { type: 'url', url: 'https://example.invalid/clip.mp4', mediaType: 'video/mp4' } };

describe('input modality admission', () => {

  it('refuses every kind to an unreviewed model that declares none, and leaves text alone', () => {
    assert.deepEqual(refused(inputModalityIssues(request([image, pdf, clip, video]), policy(GEMINI))), ['image input', 'document input', 'audio input', 'video input']);
    assert.match(inputModalityIssues(request([clip]), policy(GEMINI))[0]!.reason!, /declare inputModalities on the client/u);
    assert.deepEqual(inputModalityIssues(request([]), policy(GEMINI)), []);
  });


  it('classifies a part by the MIME it declares, so an alternate carrier cannot hide its kind', () => {
    const audioFile: InputContentPart = { type: 'input_file', filename: 'call.wav', source: { type: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } };
    const videoImage: InputContentPart = { type: 'input_image', source: { type: 'url', url: 'https://example.invalid/clip', mediaType: 'video/mp4' } };
    const formatOnly: InputContentPart = { type: 'input_audio', format: 'wav', source: { type: 'base64', mediaType: '', data: 'UklGRg==' } };
    const pdfAudio: InputContentPart = { type: 'input_audio', source: { type: 'url', url: 'data:application/pdf;base64,JVBERi0=' } };
    assert.deepEqual(refused(inputModalityIssues(request([audioFile]), policy(GEMINI, ['file']))), ['audio input']);
    assert.deepEqual(refused(inputModalityIssues(request([videoImage]), policy(GEMINI, ['image']))), ['video input']);
    assert.deepEqual(refused(inputModalityIssues(request([formatOnly]), policy(GEMINI, ['file']))), ['audio input']);
    assert.deepEqual(refused(inputModalityIssues(request([pdfAudio]), policy(GEMINI, ['audio']))), ['document input']);
  });

  it('reads tool-result attachments and computer screenshots', () => {
    const toolResult: InputItem = { type: 'function_call_output', callId: 'call_1', callIdSource: 'provider', output: [clip] } as InputItem;
    const screenshot = { type: 'computer_call_output', callId: 'call_2', output: { type: 'computer_screenshot', imageUrl: 'data:image/png;base64,iVBORw==' } } as unknown as InputItem;
    assert.deepEqual(inputModalityIssues({ model: MODEL, input: [toolResult] }, policy(GEMINI)).map((issue) => issue.path), ['$.input[0].output[0]']);
    assert.deepEqual(inputModalityIssues({ model: MODEL, input: [screenshot] }, policy(GEMINI)).map((issue) => issue.path), ['$.input[0]']);
  });


  it('reads the raw native fields an encoder merges onto its body', () => {
    const geminiAudio = { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] };
    assert.deepEqual(inputModalityIssues(request([], { extensions: { 'google.gemini': { systemInstruction: geminiAudio } } }), policy(GEMINI, ['image'])).map((issue) => issue.path),
      ['$.extensions["google.gemini"]["systemInstruction"]']);
    assert.deepEqual(inputModalityIssues(request([], { providerOptions: { other: { google: { system_instruction: geminiAudio } } } }), policy(GEMINI, ['image'])).map((issue) => issue.path),
      ['$.providerOptions.other["google"]["system_instruction"]']);
    // A part that names no type is judged as one of unknown type: an image.
    assert.deepEqual(refused(inputModalityIssues(request([], { extensions: { 'google.gemini': { systemInstruction: { parts: [{ inline_data: { data: 'AA==' } }] } } } }), policy(GEMINI, ['file']))), ['image input']);

    const anthropicPdf = [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }];
    assert.deepEqual(refused(inputModalityIssues(request([], { providerOptions: { other: { anthropic: { system: anthropicPdf } } } }), policy('anthropic.messages', ['image']))), ['document input']);

    const responsesAudio = [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }] }];
    assert.deepEqual(refused(inputModalityIssues(request([], { extensions: { 'openai.responses': { instructions: responsesAudio } } }), policy('openai.responses', ['image', 'file']))), ['audio input']);
    const promptImage = { id: 'pmpt_1', variables: { photo: { type: 'input_image', image_url: 'https://example.invalid/pixel.png' } } };
    assert.deepEqual(refused(inputModalityIssues(request([], { extensions: { 'openai.responses': { prompt: promptImage } } }), policy('openai.responses', ['file']))), ['image input']);
  });

  it('reads a raw conversation only where a Chat-lane passthrough may replace the encoded one', () => {
    const contents = [{ role: 'user', parts: [{ inlineData: { mimeType: 'video/mp4', data: 'AAAA' } }] }];
    const geminiRequest = request([], { providerOptions: { other: { google: { contents } } } });
    assert.deepEqual(inputModalityIssues(geminiRequest, policy(GEMINI, ['image'])), []);
    assert.deepEqual(refused(inputModalityIssues(geminiRequest, policy(GEMINI, ['image']), { conversation: true })), ['video input']);

    const messages = [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }] }];
    const hosted = request([], { providerOptions: { other: { 'synthetic-host': { messages } } } });
    assert.deepEqual(refused(inputModalityIssues(hosted, { ...policy(CHAT, ['image']), other: 'synthetic-host' }, { conversation: true })), ['audio input']);
    const fallback = request([], { providerOptions: { other: { openai: { messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=' } }] }] } } } });
    assert.deepEqual(refused(inputModalityIssues(fallback, { ...policy(CHAT, ['image']), other: 'synthetic-host' }, { conversation: true })), ['document input']);
  });

  it('classifies a raw Chat image part by the type its data URL declares, however it is spelled', () => {
    const chatPart = (part: JsonObject) => request([], { providerOptions: { other: { openai: { messages: [{ role: 'user', content: [part] }] } } } });
    const imageUrl = (url: string) => chatPart({ type: 'image_url', image_url: { url } });
    const chatPolicy = (declared: readonly InputModality[]) => policy(CHAT, declared);
    const conversation = { conversation: true } as const;
    assert.deepEqual(inputModalityIssues(imageUrl('data:audio/wav;base64,UklGRg=='), chatPolicy(['image', 'file']), conversation).map(({ code, path }) => [code, path]), [
      ['provider.audio_input.unsupported', '$.providerOptions.other["openai"]["messages"]'],
    ]);
    assert.deepEqual(refused(inputModalityIssues(imageUrl('data:video/mp4;base64,AAAA'), chatPolicy(['image', 'file']), conversation)), ['video input']);
    assert.deepEqual(refused(inputModalityIssues(imageUrl('data:application/pdf;base64,JVBERi0='), chatPolicy(['image']), conversation)), ['document input']);
    // An image part still needs image authority, whatever else it declares.
    assert.deepEqual(refused(inputModalityIssues(imageUrl('data:audio/wav;base64,UklGRg=='), chatPolicy(['audio']), conversation)), ['image input']);
    // A malformed data URL or a bare-string carrier is judged by the type it declares.
    assert.deepEqual(refused(inputModalityIssues(imageUrl(' DATA:Audio/WAV'), chatPolicy(['image']), conversation)), ['audio input']);
    assert.deepEqual(refused(inputModalityIssues(chatPart({ type: 'image_url', image_url: 'data:audio/wav;base64,UklGRg==' }), chatPolicy(['image']), conversation)), ['audio input']);
    for (const url of ['https://example.invalid/pixel.png', 'data:image/png;base64,iVBORw0KGgo=', 'data:;base64,iVBORw0KGgo=']) {
      assert.deepEqual(inputModalityIssues(imageUrl(url), chatPolicy(['image']), conversation), [], url);
    }
  });

  it('refuses a document in a raw image_url where the wire reads that part only as an image, whatever the model may take', () => {
    const messages = (part: JsonObject) => [{ role: 'user', content: [{ type: 'text', text: 'look' }, part] }];
    const imageUrl = (url: string): JsonObject => ({ type: 'image_url', image_url: { url } });
    const raw = (namespace: string, part: JsonObject) => request([], { providerOptions: { other: { [namespace]: { messages: messages(part) } } } });
    const openAiChat: InputModalityPolicy = { ...policy(CHAT, ['image', 'file']), imagePartsHoldImages: true };
    const conversation = { conversation: true } as const;
    const PDF_URL = 'data:application/pdf;base64,JVBERi0=';
    const located = (issues: readonly { readonly code?: string; readonly path: string; readonly fidelity: string }[]) => issues.map(({ code, path, fidelity }) => [code, path, fidelity]);
    const inImageUrl = ['provider.document_input.in_image_url', '$.providerOptions.other["openai"]["messages"][0].content[1].image_url', 'unsupported'];
    assert.deepEqual(located(inputModalityIssues(raw('openai', imageUrl(PDF_URL)), openAiChat, conversation)), [inImageUrl]);
    // Any declared document, in either spelling of the carrier, beside the authority a model lacks.
    assert.deepEqual(located(inputModalityIssues(raw('openai', imageUrl(' DATA:Text/Plain;base64,aGVsbG8=')), openAiChat, conversation)), [inImageUrl]);
    assert.deepEqual(located(inputModalityIssues(raw('openai', { type: 'image_url', image_url: PDF_URL }), openAiChat, conversation)), [inImageUrl]);
    assert.deepEqual(refused(inputModalityIssues(raw('openai', imageUrl(PDF_URL)), { ...openAiChat, declared: ['image'] }, conversation)), ['document input', 'document in image_url (send it in a file part)']);
    // A file part, an image, and an image_url whose type is unknown until fetched are the carrier's own.
    for (const part of [{ type: 'file', file: { filename: 'brief.pdf', file_data: PDF_URL } }, imageUrl('data:image/png;base64,iVBORw0KGgo='), imageUrl('data:;base64,iVBORw0KGgo='), imageUrl('https://example.invalid/brief.pdf')]) {
      assert.deepEqual(inputModalityIssues(raw('openai', part), openAiChat, conversation), [], JSON.stringify(part));
    }
    // A wire that does not declare it, such as a host that inlines documents from image_url, keeps to authority.
    assert.deepEqual(inputModalityIssues(raw('openai', imageUrl(PDF_URL)), policy(CHAT, ['image', 'file']), conversation), []);
    // Only the conversation the encoder sends is judged: the host's own namespace wins over OpenAI's.
    const hosted = request([], { providerOptions: { other: { 'synthetic-host': { messages: messages(imageUrl('data:image/png;base64,iVBORw0KGgo=')) }, openai: { messages: messages(imageUrl(PDF_URL)) } } } });
    assert.deepEqual(inputModalityIssues(hosted, { ...openAiChat, other: 'synthetic-host' }, conversation), []);
    assert.throws(() => refuseUnsupportedInput(raw('openai', imageUrl(PDF_URL)), openAiChat, conversation), (error: unknown) => (
      error instanceof FidelityError && error.phase === 'request' && /image_url.*file part/u.test(error.message)
    ));
  });

  it('leaves out the attachments a winning raw conversation replaces, and keeps every carrier that survives', () => {
    const geminiText = [{ role: 'user', parts: [{ text: 'plain text' }] }];
    const audioContent = { role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] };
    const geminiAudio = [audioContent];
    const conversation = { conversation: true } as const;
    const replaced = request([clip], { providerOptions: { other: { google: { contents: geminiText } } } });
    assert.deepEqual(inputModalityIssues(replaced, policy(GEMINI, ['image']), conversation), []);
    // Outside the Chat lane the collision is refused, so the request's own attachment is still judged.
    assert.deepEqual(refused(inputModalityIssues(replaced, policy(GEMINI, ['image']))), ['audio input']);

    // The system instruction survives a replaced conversation, raw or canonical, until it is itself replaced.
    const systemAudio: InputItem = { type: 'message', role: 'system', content: [clip] };
    const withSystem = { model: MODEL, input: [systemAudio, { type: 'message', role: 'user', content: 'look' }] } satisfies CanonicalResponseRequest;
    assert.deepEqual(inputModalityIssues({ ...withSystem, providerOptions: { other: { google: { contents: geminiText } } } }, policy(GEMINI, ['image']), conversation).map((issue) => issue.path), ['$.input[0].content[0]']);
    assert.deepEqual(inputModalityIssues({ ...withSystem, providerOptions: { other: { google: { contents: geminiText, systemInstruction: { parts: [{ text: 'be brief' }] } } } } }, policy(GEMINI, ['image']), conversation), []);
    assert.deepEqual(inputModalityIssues(request([], { providerOptions: { other: { google: { contents: geminiText, systemInstruction: audioContent } } } }), policy(GEMINI, ['image']), conversation).map((issue) => issue.path),
      ['$.providerOptions.other["google"]["systemInstruction"]']);

    // The encoder spreads the extension last, so its conversation is the one sent.
    const both = (other: unknown, extension: unknown) => request([], { providerOptions: { other: { google: { contents: other } } }, extensions: { 'google.gemini': { contents: extension } } } as Partial<CanonicalResponseRequest>);
    assert.deepEqual(inputModalityIssues(both(geminiAudio, geminiText), policy(GEMINI, ['image']), conversation), []);
    assert.deepEqual(inputModalityIssues(both(geminiText, geminiAudio), policy(GEMINI, ['image']), conversation).map((issue) => issue.path), ['$.extensions["google.gemini"]["contents"]']);

    // Chat Completions sends every item as a message, and reads the host's bag before OpenAI's.
    const chatText = [{ role: 'user', content: 'plain text' }];
    const chatAudio = [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }] }];
    assert.deepEqual(inputModalityIssues(request([image], { providerOptions: { other: { openai: { messages: chatText } } } }), policy(CHAT, []), conversation), []);
    assert.deepEqual(refused(inputModalityIssues(request([image]), policy(CHAT, []), conversation)), ['image input']);
    const hosted = request([], { providerOptions: { other: { 'synthetic-host': { messages: chatText }, openai: { messages: chatAudio } } } });
    assert.deepEqual(inputModalityIssues(hosted, { ...policy(CHAT, ['image']), other: 'synthetic-host' }, conversation), []);
  });


  it('sends only the items no winning raw field replaces, plain-text turns included', () => {
    const systemAudio: InputItem = { type: 'message', role: 'system', content: [clip] };
    const user: InputItem = { type: 'message', role: 'user', content: [image] };
    const geminiText = [{ role: 'user', parts: [{ text: 'plain text' }] }];
    const gemini = rawEncoding(GEMINI, { conversation: true });
    const replaced = { model: MODEL, instructions: 'be brief', input: [user, systemAudio], providerOptions: { other: { google: { contents: geminiText } } } } satisfies CanonicalResponseRequest;
    // Gemini sends instructions and system messages in its system instruction, which survives.
    assert.deepEqual(sentRequest(replaced, gemini), { ...replaced, input: [systemAudio] });
    assert.deepEqual(sentRequest({ ...replaced, input: 'typed' }, gemini).input, []);
    assert.deepEqual(sentRequest({ ...replaced, providerOptions: { other: { google: { contents: geminiText, systemInstruction: { parts: [{ text: 'raw' }] } } } } }, gemini), { model: MODEL, input: [], providerOptions: { other: { google: { contents: geminiText, systemInstruction: { parts: [{ text: 'raw' }] } } } } });
    // Chat Completions sends every turn as a message, so a raw conversation replaces them all.
    const chat = { model: MODEL, instructions: 'be brief', input: [user], providerOptions: { other: { openai: { messages: [] } } } } satisfies CanonicalResponseRequest;
    assert.deepEqual(sentRequest(chat, rawEncoding(CHAT, { conversation: true })), { model: MODEL, input: [], providerOptions: chat.providerOptions });
    // Outside the Chat lane the collision is refused, so nothing is dropped.
    assert.equal(sentRequest(replaced, rawEncoding(GEMINI)), replaced);
    assert.equal(sentRequest(chat, rawEncoding(CHAT)), chat);
  });

  it('refuses before dispatch with a request-phase FidelityError', () => {
    assert.throws(() => refuseUnsupportedInput(request([clip]), policy(GEMINI, ['image'])), (error: unknown) => (
      error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.code === 'provider.audio_input.unsupported' && /audio input/u.test(error.message)
    ));
    assert.doesNotThrow(() => refuseUnsupportedInput(request([image]), policy(GEMINI, ['image'])));
  });




  it('accepts only distinct declared kinds', () => {
    assert.deepEqual(declaredInputModalities([...INPUT_MODALITIES], 'client()'), INPUT_MODALITIES);
    assert.equal(declaredInputModalities(undefined, 'client()'), undefined);
    for (const value of [['image', 'image'], ['pdf'], 'image', [undefined]]) {
      assert.throws(() => declaredInputModalities(value, 'client()'), (error: unknown) => error instanceof ConfigurationError && /client\(\): inputModalities/u.test(error.message), JSON.stringify(value));
    }
  });
});
