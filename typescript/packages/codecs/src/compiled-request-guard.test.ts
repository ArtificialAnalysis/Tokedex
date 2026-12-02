import assert from 'node:assert/strict';
import { test } from 'vitest';
import { FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import {
  audioFormatMime, createCompiledRequestGuard, fileImageMime, mediaInputCarrier, responsesPartHasFile, responsesPartHasImage, responsesPartHasMedia, responsesPromptHasMedia, type RawCarrierRule,
} from './compiled-request-guard.js';



test('compiled raw guard snapshots rules, ignores inherited carriers and preserves nonmatching values', () => {
  const rule: { -readonly [K in keyof RawCarrierRule]: RawCarrierRule[K] } = {
    location: 'extensions', namespace: 'fixture.dialect', key: 'media', rejects: (value) => value === null,
  };
  const rules = [rule];
  const guard = createCompiledRequestGuard(rules);
  rule.rejects = () => false;
  rule.namespace = 'changed';
  rule.key = 'changed';
  rule.location = 'provider-options-other';
  rules.length = 0;
  const base = { model: 'fixture', input: 'text' };
  guard(base);
  guard({ ...base, extensions: { 'fixture.dialect': { media: 'ordinary text', other: null } } });
  const textControls = {
    ...base,
    providerOptions: { other: { 'fixture.dialect': { media: null } } },
    extensions: { 'other.dialect': { media: null }, 'fixture.dialect': { other: null, media: 'image in ordinary text' } },
  };
  const before = structuredClone(textControls);
  guard(textControls);
  assert.deepEqual(textControls, before);
  guard({ ...base, extensions: Object.create({ 'fixture.dialect': { media: null } }) } as CanonicalResponseRequest);
  guard({ ...base, extensions: { 'fixture.dialect': Object.create({ media: null }) } } as CanonicalResponseRequest);
  assert.throws(() => guard({ ...base, extensions: { 'fixture.dialect': { media: null } } }), FidelityError);
});


test('a canonical document URL that declares no type needs file authority only, while a raw carrier stays strict', () => {
  assert.equal(fileImageMime(''), false);
  assert.equal(fileImageMime(undefined), false);
  assert.equal(fileImageMime(' Image/PNG '), true);
  assert.equal(fileImageMime('application/octet-stream'), true);
  assert.equal(fileImageMime('application/pdf'), false);
  // A raw Responses part's wire carries no canonical MIME, so it still needs both.
  assert.equal(responsesPartHasImage({ type: 'input_file', file_url: 'https://example.com/paper' }), true);
  assert.equal(responsesPartHasFile({ type: 'input_file', file_url: 'https://example.com/paper' }), true);
});

test('audio and video follow a declared MIME first, then their own carrier', () => {
  // A declared MIME names the medium in any carrier, however it is cased.
  assert.equal(mediaInputCarrier(undefined, [' AUDIO/WAV '], 'audio'), true);
  assert.equal(mediaInputCarrier('audio', ['video/mp4'], 'video'), true);
  assert.equal(mediaInputCarrier('audio', ['video/mp4'], 'audio'), false);
  // An audio format, an unknown type or no type stays with the carrier.
  for (const mimes of [['wav'], ['application/octet-stream'], [], [undefined, null]]) assert.equal(mediaInputCarrier('video', mimes, 'video'), true);
  // An image or document MIME gives the carrier that kind instead.
  for (const mime of ['image/png', 'application/pdf', 'text/plain']) assert.equal(mediaInputCarrier('audio', [mime], 'audio'), false);
  assert.equal(mediaInputCarrier(undefined, [], 'audio'), false);

  assert.equal(responsesPartHasMedia({ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }, 'audio'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'application/pdf' } }, 'audio'), false);
  assert.equal(responsesPartHasMedia({ type: 'input_audio', input_audio: { data: 'AAAA', format: 'video/mp4' } }, 'video'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_audio', input_audio: { format: 'wav' } }, 'audio'), false);
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_data: 'data:video/mp4;base64,AAAA' }, 'video'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_id: 'file-clip', media_type: 'audio/ogg' }, 'audio'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_image', image_url: 'data:audio/wav;base64,UklGRg==' }, 'audio'), true);
  // xAI's native inline file names its type beside bare base64.
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_data: 'UklGRg==', mime_type: 'audio/wav' }, 'audio'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_data: 'AAAA', mime_type: 'video/mp4' }, 'video'), true);
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_data: 'JVBERi0=', mime_type: 'application/pdf' }, 'audio'), false);
  // An audio format names audio MIME; a MIME format is read as given.
  assert.equal(audioFormatMime('wav'), 'audio/wav');
  assert.equal(audioFormatMime('mp3'), 'audio/mpeg');
  assert.equal(audioFormatMime('application/pdf'), 'application/pdf');
  assert.equal(audioFormatMime(undefined), undefined);
  // A file of unknown type is an image or a document, never audio or video.
  assert.equal(responsesPartHasMedia({ type: 'input_file', file_url: 'https://example.com/clip' }, 'video'), false);
  assert.equal(responsesPromptHasMedia({ variables: { clip: { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'mp3' } } } }, 'audio'), true);
  assert.equal(responsesPromptHasMedia({ variables: { clip: { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'mp3' } } } }, 'video'), false);
});
