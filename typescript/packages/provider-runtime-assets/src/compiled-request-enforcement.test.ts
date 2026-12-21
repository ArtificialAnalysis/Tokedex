import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createEngine } from '@tokedex/engine';
import { testStaticAuthentication } from '../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { staticRequestAuthorizer, type RequestAuthorizer } from '@tokedex/core/provider-utils';
import { FidelityError, createInMemoryContinuationLeaseStore, createInvocationSecretRegistry, type CanonicalResponseRequest, type JsonValue } from '@tokedex/core/ir';
import { decodeCanonicalResponsesRequest } from '@tokedex/codecs/responses';
import { sealArtifact } from '@tokedex/provider-configuration';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';
import { selectCompiledFixture } from '../../engine/src/catalogue/compiled-configuration.fixtures.js';
import { reviewedValidator } from '../../engine/src/catalogue/compiled-validator.fixtures.js';
import { testCatalogueRegistries } from './trusted-registries.fixtures.js';
import { createCompiledGoogleClient, google } from '@tokedex/google';
import { createCompiledAnthropicClient, anthropic } from '@tokedex/anthropic';
import { createCompiledOpenAiClient, openai } from '@tokedex/openai';
import { createCompiledOpenAiCompatibleClient, createCompiledXaiResponsesClient, openAiCompatible } from '@tokedex/openai-compatible';
import { ConfigurationError, ProviderError, createRouter, countInputTokens, type ProviderClient } from '@tokedex/core';
import type { CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { toWire } from '../../codecs/src/shared/wire.js';
import { fidelityDecision, fidelityReport, providerEgressContext, type BinarySource, type InputContentPart, type OutputContentPart } from '@tokedex/core/ir';
import { encodeAnthropicRequest, ANTHROPIC_MESSAGES_PROFILE } from '@tokedex/codecs/anthropic';
import { encodeGeminiRequest, GEMINI_PROFILE } from '@tokedex/codecs/google';
import { encodeResponsesRequest, OPENAI_RESPONSES_PROFILE } from '@tokedex/codecs/responses';
import type { MessagesNativeBlock } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

const googleImage = { parts: [{ inlineData: { mimeType: 'image/png', data: 'RkFLRQ==' } }] };
const anthropicImage = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'RkFLRQ==' } }];
const responsesImage = [{ role: 'system', content: [{ type: 'input_image', image_url: 'data:image/png;base64,RkFLRQ==' }] }];
const lanes: readonly { provider: string; api: string; dialect: string; namespace: string; key: string; image: JsonValue; text: JsonValue; other?: string }[] = [
  { provider: 'google', api: 'google-generate-content', dialect: 'google.generate-content', namespace: 'google.gemini', key: 'systemInstruction', image: googleImage, text: { parts: [{ text: 'ordinary instruction' }] }, other: 'google' },
  { provider: 'google', api: 'google-generate-content', dialect: 'google.generate-content', namespace: 'google.gemini', key: 'systemInstruction', image: googleImage, text: { parts: [{ text: 'ordinary instruction' }] } },
  { provider: 'anthropic', api: 'anthropic-messages', dialect: 'anthropic.messages', namespace: 'anthropic.messages', key: 'system', image: anthropicImage, text: [{ type: 'text', text: 'ordinary instruction' }], other: 'anthropic' },
  { provider: 'anthropic', api: 'anthropic-messages', dialect: 'anthropic.messages', namespace: 'anthropic.messages', key: 'system', image: anthropicImage, text: [{ type: 'text', text: 'ordinary instruction' }] },
  { provider: 'openai', api: 'openai-responses', dialect: 'openai.responses', namespace: 'openai.responses', key: 'instructions', image: responsesImage, text: 'ordinary instruction' },
  { provider: 'xai', api: 'xai-responses', dialect: 'openai.responses', namespace: 'openai.responses', key: 'instructions', image: responsesImage, text: 'ordinary instruction' },
];

const instructionLanes = lanes.flatMap((lane) => lane.dialect === 'openai.responses'
  ? ['message', 'function_call_output', 'custom_tool_call_output', 'computer_call_output', 'prompt'].map((wrapper) => ({ ...lane, key: wrapper === 'prompt' ? 'prompt' : lane.key, wrapper,
    ...(wrapper === 'prompt' ? { image: { id: 'pmpt_offline', variables: { value: { type: 'input_image', file_id: 'file_offline' } } }, text: { id: 'pmpt_offline', variables: { value: 'ordinary variable' } } } : {}),
  }))
  : (lane.provider === 'google' ? ['systemInstruction', 'system_instruction'] : [lane.key]).map((key) => ({ ...lane, key, wrapper: 'message' })));

// Exhaustive over the IR's non-text input/output unions, not the guard's wire
// grammar. New canonical variants require an explicit encoder expectation here.
type BinaryPart = Exclude<InputContentPart | OutputContentPart, { type: 'input_text' | 'output_text' | 'reasoning_text' | 'refusal' }>;
const binaryParts = {
  input_image: (source: BinarySource) => ({ type: 'input_image', source } as const),
  input_file: (source: BinarySource) => ({ type: 'input_file', source } as const),
  input_audio: (source: BinarySource) => ({ type: 'input_audio', source } as const),
  input_video: (source: BinarySource) => ({ type: 'input_video', source } as const),
  output_media: (source: BinarySource) => ({ type: 'output_media', modality: 'image', source } as const),
  output_audio: () => ({ type: 'output_audio', data: 'RkFLRQ==', format: 'wav' } as const),
} satisfies { [K in BinaryPart['type']]: (source: BinarySource) => Extract<BinaryPart, { type: K }> };

for (const lane of lanes.filter((entry) => entry.other !== undefined || entry.provider === 'openai')) test(`encoder-derived raw binary carriers: ${lane.provider}`, async (t) => {
  const catalogue = testCatalogue();
  const deployment = selectGroup(catalogue, traits.onProvider(lane.provider), traits.onClientDialect(lane.dialect), traits.onProviderApi(lane.api)).deployments[0]!;
  const operation = deployment.operations.find((entry) => entry.providerDialectId === lane.dialect)!;
  // File, audio and video authority are granted so this matrix isolates image carriers.
  const guard = testCatalogueRegistries(catalogue).adapters.get(deployment.trustedImplementationId)!.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, ['input.audio', 'input.file', 'input.video']);
  const profile = lane.provider === 'anthropic' ? ANTHROPIC_MESSAGES_PROFILE : lane.provider === 'google' ? GEMINI_PROFILE : OPENAI_RESPONSES_PROFILE;
  const context = providerEgressContext(profile, 'https://offline.invalid/encode', undefined, fidelityDecision(profile, fidelityReport([]), 'strict'), 1024);
  const encode = lane.provider === 'anthropic' ? encodeAnthropicRequest : lane.provider === 'google' ? encodeGeminiRequest : encodeResponsesRequest;
  const inventory = new Set<string>();
  for (const [kind, make] of Object.entries(binaryParts)) for (const sourceType of ['base64', 'url', 'file_id'] as const) for (const mime of ['image/png', 'application/octet-stream', 'text/plain', 'application/pdf']) {
    // output_audio has inline data/format, not a BinarySource union.
    if (kind === 'output_audio' && (sourceType !== 'base64' || mime !== 'image/png')) continue;
    const source: BinarySource = sourceType === 'base64' ? { type: sourceType, mediaType: mime, data: 'RkFLRQ==' }
      : sourceType === 'url' ? { type: sourceType, mediaType: mime, url: 'https://offline.invalid/file' } : { type: sourceType, mediaType: mime, fileId: 'file_offline' };
    const part = make(source);
    const output = kind.startsWith('output_');
    const request: CanonicalResponseRequest = { model: 'fixture', input: output
      ? [{ type: 'message', role: 'assistant', assistantMessageId: 'offline', content: [part as OutputContentPart] }, { type: 'message', role: 'user', content: 'continue' }]
      : [{ type: 'message', role: 'user', content: [part as InputContentPart] }] };
    // A file ID of no stated owner reaches Anthropic as a Files API source, for an image or a document.
    const unsupported = lane.provider === 'anthropic'
      ? !['input_image', 'input_file'].includes(kind)
        // Anthropic documents carry PDFs and plain text; image files become image blocks.
        || kind === 'input_file' && sourceType === 'base64' && !['image/png', 'application/pdf', 'text/plain'].includes(mime)
      : lane.provider === 'google' ? sourceType === 'file_id' || kind === 'output_audio'
        : kind === 'input_video' || kind === 'output_media' || kind === 'input_audio' && sourceType !== 'base64';
    // An image-only carrier refuses a source declared as a document, inline or not; Gemini's binary parts take one.
    const documentInImage = lane.provider !== 'google' && kind === 'input_image' && ['text/plain', 'application/pdf'].includes(mime);
    const label = `${kind}/${sourceType}/${mime}`;
    if (unsupported || documentInImage) {
      assert.throws(() => encode(request, context), FidelityError, label);
      inventory.add(`${kind}/${sourceType}: unsupported`);
      continue;
    }
    const wire = encode(request, context) as Record<string, unknown>;
    const messages = (wire['messages'] ?? wire['contents'] ?? wire['input']) as Record<string, unknown>[];
    assert.ok(Array.isArray(messages), label);
    const emitted = messages[0]!['content'] ?? messages[0]!['parts'];
    assert.ok(Array.isArray(emitted) && emitted.length > 0, label);
    // Anthropic and Responses URL/file-ID sources discard canonical MIME.
    // Unknown file MIME must therefore refuse even for canonical text/PDF.
    const losesFileMime = kind === 'input_file' && sourceType !== 'base64' && (lane.provider === 'openai' || lane.provider === 'anthropic');
    const categoricalImage = kind === 'input_image' && (lane.provider === 'openai' || lane.provider === 'anthropic' && sourceType !== 'base64');
    // Responses audio retains format: only an image declaration denotes image
    // input there. Assistant output_audio is replay, not an input image carrier.
    const unknownBinary = mime === 'application/octet-stream' && !(lane.provider === 'openai' && kind === 'input_audio');
    const refuses = kind !== 'output_audio' && (categoricalImage || mime === 'image/png' || unknownBinary || losesFileMime);
    // Test each emitted part alone: an already guarded sibling must not mask
    // a newly introduced binary wire carrier.
    for (const entry of emitted) for (const other of lane.other === undefined ? [false] : [false, true]) {
      const carrier = lane.provider === 'google' ? { parts: [entry] } : lane.provider === 'anthropic' ? [entry] : [{ role: 'system', content: [entry] }];
      const raw: CanonicalResponseRequest = { model: 'fixture', input: 'text', ...(other
        ? { providerOptions: { other: { [lane.other!]: { [lane.key]: carrier as JsonValue } } } }
        : { extensions: { [lane.namespace]: { [lane.key]: carrier as JsonValue } } }) };
      if (refuses) assert.throws(() => guard(raw), FidelityError, label);
      else assert.doesNotThrow(() => guard(raw), label);
      if (lane.provider === 'openai') {
        const promptRequest = { model: 'fixture', input: 'text', prompt: { id: 'pmpt_offline', variables: { value: entry } } } as CanonicalResponseRequest;
        const promptWire = encodeResponsesRequest(promptRequest, context);
        assert.deepEqual(promptWire['prompt'], promptRequest.prompt, 'prompt variables retain native parts, not canonical sources');
        const rawPrompt: CanonicalResponseRequest = { model: 'fixture', input: 'text', extensions: { 'openai.responses': { prompt: promptWire['prompt'] as JsonValue } } };
        if (refuses) assert.throws(() => guard(rawPrompt), FidelityError, `${label}/prompt`);
        else assert.doesNotThrow(() => guard(rawPrompt), `${label}/prompt`);
        assert.doesNotThrow(() => guard(promptRequest), 'canonical prompt is capability-gated, not raw-refused');
        const extendedPrompt: CanonicalResponseRequest = { model: 'fixture', input: 'text', prompt: { id: 'pmpt_offline', extensions: { 'openai.responses': { variables: { value: entry as JsonValue } } } } };
        assert.deepEqual(encodeResponsesRequest(extendedPrompt, context)['prompt'], promptWire['prompt'], 'prompt-node extension variables reach the same wire carrier');
        assert.doesNotThrow(() => guard(extendedPrompt), 'prompt-node extensions are capability-gated, not raw-refused');
        const nestedRawPrompt: CanonicalResponseRequest = { model: 'fixture', input: 'text', extensions: { 'openai.responses': { prompt: extendedPrompt.prompt as unknown as JsonValue } } };
        assert.deepEqual(encodeResponsesRequest(nestedRawPrompt, context)['prompt'], extendedPrompt.prompt, 'raw prompt extensions stay nested without promptToWire');
        assert.doesNotThrow(() => guard(nestedRawPrompt), 'nested raw prompt JSON is not a direct image carrier');
        inventory.add(`${kind}/${sourceType}: prompt.variables direct native part`);
        inventory.add(`${kind}/${sourceType}: prompt.extensions variables native part`);
      }
    }
    inventory.add(`${kind}/${kind === 'output_audio' ? 'data+format' : sourceType}: ${JSON.stringify(emitted.map((entry: Record<string, unknown>) => entry['type'] ?? Object.keys(entry)))}`);
  }
  // A file ID another provider holds never reaches this lane's wire.
  const foreignOwner = profile.provider === 'anthropic' ? 'openai' : 'anthropic';
  for (const make of [binaryParts.input_image, binaryParts.input_file]) {
    const part = make({ type: 'file_id', fileId: 'file_offline', mediaType: 'application/pdf', provider: foreignOwner });
    assert.throws(() => encode({ model: 'fixture', input: [{ type: 'message', role: 'user', content: [part] }] }, context), FidelityError, `${part.type}/foreign file_id`);
  }
  await t.annotate([...inventory].join('\n'));
});

for (const lane of instructionLanes) test(`compiled raw carrier enforcement: ${lane.provider} ${lane.other === undefined ? 'extension' : 'other'} ${lane.wrapper}${lane.provider === 'google' ? ` ${lane.key}` : ''}`, async (t) => {
  const catalogue = testCatalogue();
  const view = selectGroup(catalogue, traits.onProvider(lane.provider), traits.onClientDialect(lane.dialect), traits.onProviderApi(lane.api), traits.imageInput);
  const fixture = structuredClone(selectCompiledFixture(catalogue.compiled, { groupIds: [view.group.groupId] }));
  // Remove authority instead of forging a legacy boolean capability fixture.
  const imageContracts = new Set(['behavior.chat.image-input.v1', 'behavior.responses.image-input.v1']);
  for (const deployment of fixture.deployments) for (const operation of deployment.operations) operation.effectiveBehaviorBindings = operation.effectiveBehaviorBindings.filter((binding) => !imageContracts.has(binding.behaviorContractId));
  for (const group of fixture.deploymentGroups) {
    singleWireOperation(group).effectiveBehaviorBindings = singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => !imageContracts.has(binding.behaviorContractId));
    group.capabilities = group.capabilities.filter((capability) => capability !== 'input.image');
  }
  const { revision: _revision, contentDigest: _digest, ...body } = fixture;
  const sealed = validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body));
  const requestModes: readonly string[] = singleWireOperation(sealed.deploymentGroups.find((group) => group.groupId === view.group.groupId)!).fidelityAdmission.requestModes;
  const alternative: JsonValue = lane.provider === 'google'
    ? { parts: [{ fileData: { mimeType: 'image/png', fileUri: 'https://offline.invalid/image.png' } }] }
    : lane.provider === 'anthropic' ? [{ type: 'image', source: { type: 'url', url: 'https://offline.invalid/image.png' } }]
      : lane.wrapper === 'prompt' ? lane.image : [{ role: 'system', content: [{ type: 'input_image', file_id: 'file_offline' }] }];
  const binaryControls = new Map<string, { carrier: JsonValue; refuses: boolean; aggregate?: boolean; canonical?: boolean; imageAuthority?: boolean }>();
  const carriers = lane.provider === 'google' ? ['inlineData', 'inline_data', 'fileData', 'file_data'] : lane.provider === 'anthropic' ? ['media_type', 'mediaType'] : [];
  for (const kind of carriers) for (const mimeKey of lane.provider === 'google' ? ['mimeType', 'mime_type'] : [kind]) for (const payloadKey of lane.provider === 'google' && kind.startsWith('file') ? ['fileUri', 'file_uri'] : ['data']) for (const mime of [undefined, '', ' \t ', 'application/octet-stream', ' Application/Octet-Stream ', ' IMAGE/PNG ', 'text/plain', 'application/pdf']) {
    const source = { ...(mime === undefined ? {} : { [mimeKey]: mime }), [payloadKey]: payloadKey === 'data' ? 'RkFLRQ==' : 'https://offline.invalid/file' };
    const name = `binary-${kind}-${mimeKey}-${payloadKey}-${JSON.stringify(mime)}`;
    const binary = {
      carrier: lane.provider === 'google' ? { parts: [{ [kind]: source }] } : [{ type: 'image', source: { type: 'base64', ...source } }],
      refuses: mime !== 'text/plain' && mime !== 'application/pdf',
    };
    binaryControls.set(name, binary);
    if (lane.other !== undefined && binary.refuses) binaryControls.set(`${name}-both`, { ...binary, aggregate: true });
  }
  if (lane.provider === 'google') for (const kind of carriers) for (const reverse of [false, true]) for (const imageMime of ['image/png', 'application/octet-stream', '']) {
    const aliases = reverse ? { mime_type: imageMime, mimeType: 'text/plain' } : { mimeType: 'text/plain', mime_type: imageMime };
    binaryControls.set(`conflicting-${kind}-${reverse}-${imageMime}`, { carrier: { parts: [{ [kind]: { ...aliases, data: 'RkFLRQ==', fileUri: 'https://offline.invalid/file', file_uri: 'https://offline.invalid/file' } }] }, refuses: true });
  }
  if (lane.provider === 'anthropic') for (const source of [
    { type: 'file', file_id: 'file_offline' }, { type: 'file', fileId: 'file_offline' },
    { type: 'file', fileId: 'first', file_id: 'last' }, { type: 'file', file_id: 'first', fileId: 'last' },
  ]) binaryControls.set(`file-source-${JSON.stringify(source)}`, { carrier: [{ type: 'image', source }], refuses: true });
  if (lane.provider === 'anthropic') {
    binaryControls.set('canonical-document-unknown', { carrier: [{ role: 'system', content: [{ type: 'input_file', file_data: 'RkFLRQ==', media_type: 'application/octet-stream' }] }], refuses: true, canonical: true });
    for (const type of ['base64', 'file', 'url']) for (const mimeKey of ['media_type', 'mediaType']) for (const mime of [undefined, '', ' \t ', 'application/octet-stream', ' Application/Octet-Stream ', ' IMAGE/PNG ', 'text/plain', 'application/pdf']) {
      const source = { type, ...(mime === undefined ? {} : { [mimeKey]: mime }), ...(type === 'base64' ? { data: 'RkFLRQ==' } : type === 'file' ? { file_id: 'file_offline' } : { url: 'https://offline.invalid/file' }) };
      const binary = { carrier: [{ type: 'document', source }], refuses: mime !== 'text/plain' && mime !== 'application/pdf' };
      const name = `document-${type}-${mimeKey}-${JSON.stringify(mime)}`;
      binaryControls.set(name, binary);
      if (lane.other !== undefined && binary.refuses) binaryControls.set(`${name}-both`, { ...binary, aggregate: true });
    }
    for (const reverse of [false, true]) for (const last of ['image/png', 'text/plain']) {
      const aliases = reverse ? { media_type: 'application/octet-stream', mediaType: last } : { mediaType: 'application/octet-stream', media_type: last };
      binaryControls.set(`document-alias-${reverse}-${last}`, { carrier: [{ type: 'document', source: { type: 'base64', ...aliases, data: 'RkFLRQ==' } }], refuses: last === 'image/png' });
    }
  }
  if (lane.dialect === 'openai.responses') {
    const wrap = (part: JsonValue): JsonValue => lane.wrapper === 'prompt' ? { id: 'pmpt_offline', variables: { value: part } } : lane.wrapper === 'message'
      ? [{ role: 'system', content: [part] }]
      : [{ type: lane.wrapper, call_id: 'call_offline', output: [part] }];
    const add = (name: string, part: Record<string, JsonValue>, refuses: boolean) => binaryControls.set(name, {
      carrier: wrap({ type: 'input_file', filename: 'innocent.txt', ...part }), refuses,
    });
    for (const kind of ['file_id', 'file_url', 'file_data']) {
      const payload = kind === 'file_id' ? 'file_offline' : kind === 'file_url' ? 'https://offline.invalid/file' : 'RkFLRQ==';
      if (lane.wrapper !== 'computer_call_output') for (const mime of [undefined, '', ' \t ', 'application/octet-stream', ' Application/Octet-Stream ', ' IMAGE/PNG ', 'text/plain', 'application/pdf']) {
        add(`file-${kind}-${JSON.stringify(mime)}`, { [kind]: payload, ...(mime === undefined ? {} : { media_type: mime }) }, mime !== 'text/plain' && mime !== 'application/pdf');
      }
    }
    if (lane.wrapper === 'computer_call_output') {
      for (const output of [
        { type: 'computer_screenshot', image_url: 'https://offline.invalid/image.png' },
        { type: 'computer_screenshot', file_id: 'file_offline' },
        { source: { type: 'file_id', fileId: 'file_offline' } },
      ]) binaryControls.set(`screenshot-${JSON.stringify(output)}`, {
        carrier: [{ type: lane.wrapper, call_id: 'call_offline', output }], refuses: true,
      });
      binaryControls.set('canonical-screenshot', {
        carrier: [{ type: lane.wrapper, call_id: 'call_offline', output: { source: { type: 'file_id', fileId: 'file_offline' } } }], refuses: true, canonical: true,
      });
    }
    if (lane.wrapper !== 'computer_call_output') for (const kind of ['image_url', 'file_id', 'file_data']) binaryControls.set(`image-${kind}`, {
      carrier: wrap({ type: 'input_image', [kind]: kind === 'file_id' ? 'file_offline' : 'data:image/png;base64,RkFLRQ==' }), refuses: true,
    });
    // No Responses deployment has audio authority, so genuine audio is refused as well as an image in an audio part.
    if (lane.wrapper !== 'computer_call_output') for (const format of ['image/png', 'wav']) binaryControls.set(`audio-${format}`, {
      carrier: wrap({ type: 'input_audio', input_audio: { format, data: 'RkFLRQ==' } }), refuses: true,
    });
    if (lane.wrapper !== 'computer_call_output') binaryControls.set('nested-unrelated', {
      carrier: wrap({ type: 'input_text', text: 'ordinary instruction', metadata: { type: 'input_image', image_url: 'https://offline.invalid/image.png' } }), refuses: false,
    });
    if (lane.wrapper !== 'computer_call_output') {
      add('url-image-overrides-text', { file_url: 'data:image/png;base64,RkFLRQ==', media_type: 'text/plain' }, true);
      add('url-text-overrides-image', { file_url: 'data:text/plain;base64,RkFLRQ==', media_type: 'image/png' }, false);
      add('url-pdf-overrides-unknown', { file_url: 'data:application/pdf;base64,RkFLRQ==' }, false);
      add('nonexact-data-url-keeps-unknown', { file_url: 'data:text/plain,RkFLRQ==' }, true);
      add('id-unknown-precedes-text-url', { file_id: 'file_offline', file_url: 'data:text/plain;base64,RkFLRQ==' }, true);
      add('id-text-precedes-image-url', { file_id: 'file_offline', media_type: 'text/plain', file_url: 'data:image/png;base64,RkFLRQ==' }, false);
      add('embedded-data-mime-overrides-declaration', { file_data: 'data:image/png;base64,RkFLRQ==', media_type: 'text/plain' }, true);
      add('embedded-text-data-overrides-image-declaration', { file_data: 'data:text/plain;base64,RkFLRQ==', media_type: 'image/png' }, false);
      add('url-precedes-image-data', { file_url: 'data:text/plain;base64,RkFLRQ==', file_data: 'RkFLRQ==', media_type: 'image/png' }, false);
      for (const part of [
        { type: 'input_file', file_id: 'file_offline' },
        { type: 'input_image', file_data: 'RkFLRQ==' },
        { type: 'input_audio', input_audio: { format: 'image/png', data: 'RkFLRQ==' } },
      ]) binaryControls.set(`canonical-${part.type}`, { carrier: wrap(part), refuses: true, canonical: true });
    }
    if (lane.wrapper === 'prompt') {
      for (const [name, value, refuses] of [
        ['image', { type: 'input_image', file_id: 'file_offline' }, true],
        ['unknown-file', { type: 'input_file', file_id: 'file_offline' }, true],
        ['text', { type: 'input_text', text: 'ordinary variable' }, false],
        ['pdf', { type: 'input_file', file_id: 'file_offline', media_type: 'application/pdf' }, false],
        ['string', 'ordinary variable', false],
        ['unrelated', { metadata: { type: 'input_image', file_id: 'file_offline' } }, false],
      ] as const) {
        const carrier = { id: 'pmpt_offline', extensions: { 'openai.responses': { variables: { value } } } };
        binaryControls.set(`prompt-node-${name}`, { carrier, refuses, canonical: true });
        binaryControls.set(`raw-prompt-node-${name}`, { carrier, refuses: false });
        if (refuses) binaryControls.set(`prompt-node-${name}-image-authority`, { carrier, refuses: false, canonical: true, imageAuthority: true });
      }
      for (const value of ['ordinary variable', { type: 'input_text', text: 'ordinary variable' }, { metadata: { type: 'input_image', file_id: 'file_offline' } }]) {
        for (const canonical of [false, true]) binaryControls.set(`prompt-text-${canonical}-${JSON.stringify(value)}`, { carrier: { id: 'pmpt_offline', variables: { value } }, refuses: false, canonical });
      }
      for (const [name, binary] of [...binaryControls]) if (!binary.canonical && !name.startsWith('raw-prompt-node-')) binaryControls.set(`canonical-prompt-${name}`, { ...binary, canonical: true });
      binaryControls.set('image-authority-canonical', { carrier: lane.image, refuses: false, canonical: true, imageAuthority: true });
      binaryControls.set('image-authority-raw', { carrier: lane.image, refuses: false, imageAuthority: true });
    }
    if (lane.wrapper === 'message') {
      for (const role of ['user', 'system', 'developer']) for (const type of [undefined, 'message']) for (const part of [
        { type: 'input_image', file_id: 'file_offline' }, { type: 'input_file', file_id: 'file_offline' },
      ]) binaryControls.set(`${role}-${type}-${part.type}`, {
        carrier: [{ ...(type === undefined ? {} : { type }), role, content: [part] }], refuses: true,
      });
      for (const item of [
        { role: 'assistant', content: [{ type: 'output_audio', data: 'RkFLRQ==', format: 'wav' }] },
        { type: 'code_interpreter_call', id: 'item_offline', container_id: 'container_offline', outputs: [{ type: 'image', image_url: 'https://offline.invalid/image.png' }] },
        { type: 'mcp_call', id: 'item_offline', server_label: 'offline', name: 'offline', arguments: '{}', output: '{"type":"input_image","file_id":"file_offline"}' },
        { type: 'offline_opaque', output: [{ type: 'input_image', file_id: 'file_offline' }] },
      ]) binaryControls.set(`unrelated-${item.type ?? item.role}`, { carrier: [item], refuses: false });
    }
  }
  // Pair identical native carriers across selected image and text-only authority.
  // URL documents deliberately have no MIME, including an ordinary PDF URL.
  if (lane.provider !== 'xai') {
    const carrier = lane.provider === 'anthropic'
      ? [{ type: 'document', source: { type: 'url', url: 'https://offline.invalid/document.pdf' } }]
      : lane.image;
    binaryControls.set('paired-text-only', { carrier, refuses: true });
    binaryControls.set('paired-image-authority', { carrier, refuses: false, imageAuthority: true });
  }
  const controls = ['media', 'alternative', 'both', 'baseline-alternative', 'text', 'unrelated', ...binaryControls.keys(), ...(lane.provider === 'anthropic' ? ['camel', 'snake-wins-image', 'camel-wins-image', 'snake-wins-text', 'camel-wins-text'] : [])];
  // Built once, as a gateway builds them once for every engine it composes.
  const registries = testCatalogueRegistries(catalogue);
  const adapters = registries.adapters;
  const calls: Record<string, unknown>[] = [];
  let credentials = 0;
  let ready = 0;
  let factories = 0;
  type Authority = 'text-only' | 'image' | 'text-only-unguarded';
  const buildEngine = (authority: Authority) => createEngine({ mode: 'compiled', compiled: { input: authority === 'image' ? selectCompiledFixture(catalogue.compiled, { groupIds: [view.group.groupId] }) : sealed, composition: { ...registries, validator: reviewedValidator,
    adapters: { ...adapters, get(id) {
      const adapter = adapters.get(id);
      return adapter === undefined ? undefined : { ...adapter,
        // Synthetic outbound baseline with only the raw guard disabled; no
        // provider acceptance is implied by reaching our fake 503 transport.
        ...(authority === 'text-only-unguarded' ? { resolveRequestGuard: () => () => {} } : {}),
        createProvider(input) { factories++; return adapter.createProvider(input); } };
    } },
  }, ports: {
    authentication: testStaticAuthentication(() => { credentials++; return () => 'OBVIOUS_FAKE_OFFLINE_KEY'; }, () => { ready++; return true; }),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (_url, init) => { calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return Response.json({ error: { message: 'synthetic offline 503', type: 'unavailable' } }, { status: 503 }); },
  } } });
  // One engine per authority serves every scenario: with no health port it keeps nothing from one request to the
  // next, and it builds each request's route anew, so the counts below start from zero as they would on a new engine.
  const engines = new Map<Authority, ReturnType<typeof buildEngine>>();
  for (const policy of ['strict', 'best_effort'] as const) for (const mode of ['buffered', 'stream', 'count'] as const) for (const control of controls) {
    calls.length = 0;
    credentials = 0;
    ready = 0;
    factories = 0;
    let effectivePolicy: string | undefined;
    const binary = binaryControls.get(control);
    const authority: Authority = binary?.imageAuthority ? 'image' : control === 'baseline-alternative' ? 'text-only-unguarded' : 'text-only';
    const engine = engines.get(authority) ?? engines.set(authority, buildEngine(authority)).get(authority)!;
    const aggregate = control === 'both' || binary?.aggregate === true;
    const media = ['media', 'alternative', 'both', 'camel'].includes(control) || control.endsWith('wins-image') || binary?.refuses === true;
    const spellings: Record<string, JsonValue> = {
      camel: { mediaType: 'image/png' },
      'snake-wins-image': { mediaType: 'text/plain', media_type: 'image/png' },
      'camel-wins-image': { media_type: 'text/plain', mediaType: 'image/png' },
      'snake-wins-text': { mediaType: 'image/png', media_type: 'text/plain' },
      'camel-wins-text': { media_type: 'image/png', mediaType: 'text/plain' },
    };
    const spelling = spellings[control];
    const carrier: JsonValue = ['alternative', 'both', 'baseline-alternative'].includes(control) ? alternative
      : binary !== undefined ? binary.carrier
      : spelling === undefined ? (media ? lane.image : lane.text)
      : [{ type: 'image', source: { type: 'base64', ...(spelling as Record<string, JsonValue>), data: 'RkFLRQ==' } }];
    const value = control === 'unrelated' ? { baseline_probe: 'ordinary unrelated extension' } : { [lane.key]: carrier };
    const request: CanonicalResponseRequest = control.startsWith('prompt-node-')
      ? { model: view.group.publicModelId, input: 'Only canonical text.', fidelity: policy, prompt: carrier as unknown as NonNullable<CanonicalResponseRequest['prompt']> }
      : binary?.canonical === true ? decodeCanonicalResponsesRequest({
      model: view.group.publicModelId, input: 'Only canonical text.', [lane.wrapper === 'prompt' ? 'prompt' : 'instructions']: carrier,
    }, { request: { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: policy }, sensitiveValues: createInvocationSecretRegistry() }).value.request : { model: view.group.publicModelId, input: 'Only canonical text.', fidelity: policy,
      ...(lane.other === undefined || aggregate ? { extensions: { [lane.namespace]: value } } : {}),
      ...(lane.other === undefined ? {} : { providerOptions: { other: { [lane.other]: value } } }),
    };
    const address = { tenantId: sealed.tenantId, clientDialectId: view.group.clientDialectId, publicModelId: view.group.publicModelId };
    const context = { ownerKey: 'offline-probe', onFidelityDecision: (decision: { policy: string }) => { effectivePolicy = decision.policy; } };
    let failed = false;
    let returned: Awaited<ReturnType<typeof engine.countTokens>> | undefined;
    try {
      if (mode === 'buffered') await engine.respond(address, request, context);
      else if (mode === 'stream') { for await (const _event of engine.stream(address, request, context)) { /* Drain. */ } }
      else returned = await engine.countTokens(address, request, context);
    } catch (error) {
      failed = true;
      if (binary?.canonical === true && media) {
        assert.equal((error as { kind?: string }).kind, 'CapabilityUnsupported', `${policy}/${mode}/${control}: expected capability refusal; ${JSON.stringify({ fetches: calls.length, credentials, factories, ready })}`);
      } else if (media) {
        assert.ok(error instanceof FidelityError, `${policy}/${mode}/${control}: expected pre-dispatch refusal; ${JSON.stringify({ fetches: calls.length, credentials, factories, ready })}`);
        assert.equal(error.phase, 'request');
        assert.deepEqual(error.issues.map((issue) => issue.path), [
          ...(lane.other === undefined || aggregate ? [`$.extensions[${JSON.stringify(lane.namespace)}][${JSON.stringify(lane.key)}]`] : []),
          ...(lane.other === undefined ? [] : [`$.providerOptions.other[${JSON.stringify(lane.other)}][${JSON.stringify(lane.key)}]`]),
        ]);
      } else if (lane.provider === 'xai' && lane.wrapper === 'prompt' && control !== 'unrelated') {
        assert.ok(error instanceof FidelityError, 'xAI stored-prompt refusal, not an image refusal');
        assert.equal(error.phase, 'request');
      }
    }
    if (media) {
      assert.equal(failed, true, `${policy}/${mode}: media refused`);
      assert.deepEqual({ fetches: calls.length, credentials, factories, ready }, { fetches: 0, credentials: 0, factories: 0, ready: 0 });
      continue;
    }
    // xAI has no stored prompt templates; its codec refuses these benign
    // controls independently of image admission, including token counting.
    if (lane.provider === 'xai' && lane.wrapper === 'prompt' && control !== 'unrelated') {
      assert.equal(failed, true);
      assert.equal(calls.length, 0);
      continue;
    }
    if (mode === 'count') {
      assert.equal(failed, false);
      assert.equal(returned?.estimated, true);
      assert.equal(calls.length > 0, lane.provider === 'google' || lane.provider === 'anthropic');
    } else {
      assert.equal(failed, true, 'synthetic 503, not a successful provider response');
      assert.ok(calls.length > 0, `${lane.provider}/${policy}/${mode}/${control}: expected transport`);
      // A Group serves the policy asked for when it admits it, and strict otherwise.
      assert.equal(effectivePolicy, requestModes.includes(policy) ? policy : 'strict');
    }
    for (const call of calls) {
      const wire = (call['generateContentRequest'] ?? call) as Record<string, unknown>;
      const expected: unknown = binary !== undefined && lane.provider === 'anthropic' ? toWire(carrier)
        : control.endsWith('wins-text')
        ? [{ type: 'image', source: { type: 'base64', media_type: binary !== undefined && control.endsWith('"application/pdf"') ? 'application/pdf' : 'text/plain', data: 'RkFLRQ==' } }]
        : control === 'text' ? lane.text : control === 'baseline-alternative' || binary !== undefined ? carrier : undefined;
      const expectedWire = lane.wrapper === 'prompt' && control.startsWith('prompt-node-')
        ? { id: 'pmpt_offline', ...(carrier as { extensions: { 'openai.responses': object } }).extensions['openai.responses'] }
        : expected;
      assert.deepEqual(wire[lane.key], expectedWire);
    }
  }
  await t.annotate(`${controls.length * 6} policy/mode/carrier scenarios completed`);
});

const constructors: readonly [string, (opts: { authorize: RequestAuthorizer; fetch?: typeof fetch; defaultArgs?: unknown }, guard: CompiledRequestGuard) => ProviderClient][] = [
  ['google', (opts, guard) => createCompiledGoogleClient('google.generate-content.request.v2', opts as never, guard)],
  ['anthropic', (opts, guard) => createCompiledAnthropicClient(opts as never, guard)],
  ['openai chat', (opts, guard) => createCompiledOpenAiClient({ ...opts, api: 'chat_completions' } as never, guard)],
  ['openai responses', (opts, guard) => createCompiledOpenAiClient({ ...opts, api: 'responses' } as never, guard)],
  ['compatible', (opts, guard) => createCompiledOpenAiCompatibleClient({ ...opts, providerId: 'xai', operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] }, baseUrl: 'https://offline.invalid', requestGuard: guard } as never)],
  ['xai responses', (opts, guard) => createCompiledXaiResponsesClient({ ...opts, baseUrl: 'https://offline.invalid', requestGuard: guard } as never)],
];

for (const [name, construct] of constructors) test(`compiled native guard and owned defaults: ${name}`, async () => {
  const authorize = staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'unused-fixture-key');
  for (const defaultArgs of [undefined, null, {}]) assert.throws(() => construct({ authorize, defaultArgs }, () => {}), /defaultArgs/);
  assert.throws(() => construct({ authorize }, undefined as never), /request guard/);
  let credentials = 0;
  let fetches = 0;
  const inherited = { defaultArgs: { instructions: 'inherited' }, authorize: () => { throw new Error('inherited authorization'); } };
  const opts = Object.assign(Object.create(inherited) as { authorize: RequestAuthorizer; fetch: typeof fetch; defaultArgs?: unknown }, {
    authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { credentials++; return 'OBVIOUS_FAKE_OFFLINE_KEY'; }),
    fetch: (async () => { fetches++; return Response.json({}, { status: 503 }); }) as typeof fetch,
  });
  const sentinel = new Error('guard before encoding');
  const seen: CanonicalResponseRequest[] = [];
  const provider = construct(opts, (request) => { seen.push(request); assert.equal(request.instructions, undefined); throw sentinel; });
  opts.defaultArgs = { instructions: 'late mutation' };
  opts.authorize = () => { throw new Error('late authorization'); };
  const request: CanonicalResponseRequest = { model: 'offline-fixture', input: 'text', extensions: { 'openai.responses': { instructions: responsesImage } } };
  const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] } };
  await assert.rejects(provider.invoke!(request, context), (error) => error === sentinel);
  await assert.rejects(async () => { for await (const _event of provider.streamEvents!(request, context)) { /* Drain. */ } }, (error) => error === sentinel);
  if (provider.countInputTokens !== undefined) await assert.rejects(provider.countInputTokens(request, context), (error) => error === sentinel);
  assert.ok(seen.length >= 2);
  assert.deepEqual(seen[0]?.extensions, request.extensions);
  assert.equal(credentials, 0);
  assert.equal(fetches, 0);
});

test('native SDK transports authorize joined prefixes without duplicating version paths', async () => {
  const catalogue = testCatalogue();
  const deployment = selectGroup(catalogue, traits.onProvider('anthropic'), traits.onClientDialect('anthropic.messages')).deployments[0]!;
  assert.ok((deployment.native as MessagesNativeBlock | undefined)?.messagesWire !== undefined);
  for (const dialect of ['messages', 'chat'] as const) {
    let reads = 0;
    let authorized: Parameters<RequestAuthorizer>[0] | undefined;
    let sent: Parameters<RequestAuthorizer>[0] | undefined;
    const staticAuthorize = staticRequestAuthorizer({ type: 'api-key', header: 'x-fixture-auth' }, () => { reads++; return 'synthetic-sdk-credential'; });
    const options = {
      baseUrl: 'https://fixture.invalid',
      nativeTransport: dialect === 'messages'
        ? { basePath: '/anthropic', requestPath: '/v1/messages' }
        : { basePath: '/openai/v1', requestPath: '/chat/completions' },
      authorize: ((request, context) => { authorized = request; return staticAuthorize(request, context); }) as RequestAuthorizer,
      fetch: (async (url, init) => {
        sent = { method: String(init?.method), url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) };
        return Response.json({ error: { message: 'synthetic unavailable' } }, { status: 503 });
      }) as typeof fetch,
    };
    const provider = dialect === 'messages'
      ? createCompiledAnthropicClient({ ...options, maxOutputTokens: 64, messagesWire: (deployment.native as MessagesNativeBlock).messagesWire }, () => {})
      : createCompiledOpenAiClient({ ...options, api: 'chat_completions' }, () => {});
    assert.equal(reads, 0);
    await assert.rejects(() => provider.invoke!({ model: deployment.upstreamModelId, input: 'Hi' }, {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile!.id, fidelity: 'native', degradations: [] },
    }), ProviderError);
    assert.equal(authorized?.url, `https://fixture.invalid${dialect === 'messages' ? '/anthropic/v1/messages' : '/openai/v1/chat/completions'}`);
    assert.deepEqual(sent, { ...authorized, headers: { ...authorized?.headers, 'x-fixture-auth': 'synthetic-sdk-credential' } });
    assert.equal(reads, 1);
  }
});

for (const transport of ['direct', 'compatible', 'anthropic', 'google', 'responses'] as const) for (const auth of ['compiled', 'sdk-key'] as const) for (const streaming of [false, true]) {
  test(`final URL guard precedes secrets: ${transport}/${auth}/${streaming ? 'stream' : 'buffered'}`, async () => {
    for (const path of ['/models/./invoke', '/models/../invoke', '/models/%2e/invoke', '/models/%2E%2e/invoke', '@other.fixture.invalid/invoke', ':444/invoke', '/models/safe%2Fmodel/invoke', '/models/%252e/invoke']) {
      const safe = path.includes('safe%2F') || path.includes('%252e');
      const counts = { read: 0, authorize: 0, fetch: 0 };
      let authorized: Parameters<RequestAuthorizer>[0] | undefined;
      const read = () => { counts.read++; return 'synthetic-final-secret'; };
      const authorize = staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, read);
      const options = {
        baseUrl: 'https://trusted.fixture.invalid',
        nativeTransport: { basePath: '', requestPath: path },
        fetch: (async (url, init) => {
          counts.fetch++;
          assert.equal(String(url), `${options.baseUrl}${path}`);
          assert.equal(String(url), new Request(String(url)).url);
          assert.equal(new URL(String(url)).origin, 'https://trusted.fixture.invalid');
          if (auth === 'compiled') assert.deepEqual({ method: init?.method, url: String(url), body: init?.body }, { method: authorized?.method, url: authorized?.url, body: authorized?.body });
          return Response.json({ error: { message: 'synthetic unavailable' } }, { status: 503 });
        }) as typeof fetch,
      };
      const compiledOptions = { ...options, authorize: ((request, context) => {
        counts.authorize++;
        authorized = request;
        assert.equal(request.url, `${options.baseUrl}${path}`);
        return authorize(request, context);
      }) as RequestAuthorizer };
      const api = transport === 'responses' ? 'responses' : 'chat_completions';
      const provider = auth === 'sdk-key'
        ? transport === 'anthropic' ? anthropic({ ...options, maxOutputTokens: 64, apiKey: read })
          : transport === 'google' ? google({ ...options, apiKey: read })
          : transport === 'compatible' ? openAiCompatible({ ...options, name: 'fixture', apiKey: read }) : openai({ ...options, api, apiKey: read })
        : transport === 'anthropic' ? createCompiledAnthropicClient({ ...compiledOptions, maxOutputTokens: 64 }, () => {})
          : transport === 'google' ? createCompiledGoogleClient('google.generate-content.request.v2', compiledOptions, () => {})
          : transport !== 'compatible' ? createCompiledOpenAiClient({ ...compiledOptions, api }, () => {})
          : createCompiledOpenAiCompatibleClient({ ...compiledOptions, providerId: 'fixture', operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] }, requestGuard: () => {} });
      const request = { model: 'fixture-model', input: 'Hi' };
      const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: provider.profile!.id, fidelity: 'native' as const, degradations: [] } };
      await assert.rejects(async () => {
        if (streaming) for await (const _event of provider.streamEvents!(request, context)) void _event;
        else await provider.invoke!(request, context);
      }, safe ? ProviderError : path.startsWith('@') ? TypeError : ConfigurationError, path);
      assert.deepEqual(counts, safe ? { read: 1, authorize: auth === 'compiled' ? 1 : 0, fetch: 1 } : { read: 0, authorize: 0, fetch: 0 }, path);
    }
  });
}

for (const dialect of ['google', 'anthropic'] as const) test(`custom native transport uses a local token estimate: ${dialect}`, async () => {
  const counts = { authorize: 0, read: 0, fetch: 0 };
  const authorize = staticRequestAuthorizer({ type: 'api-key', header: 'x-fixture-key' }, () => { counts.read++; return 'synthetic-counter-key'; });
  const options = {
    baseUrl: 'https://fixture.invalid', nativeTransport: { basePath: '/native/v1', requestPath: '/models/{model}/invoke' }, modelPathSegments: ['fixture-model'],
    authorize: ((request, context) => { counts.authorize++; return authorize(request, context); }) as RequestAuthorizer,
    fetch: (async () => { counts.fetch++; return Response.json({ totalTokens: 73, input_tokens: 73 }); }) as typeof fetch,
  };
  const provider = dialect === 'google' ? createCompiledGoogleClient('google.generate-content.request.v2', options, () => {})
    : createCompiledAnthropicClient(options, () => {});
  const result = await countInputTokens(createRouter({ routes: [{ provider, model: 'fixture-model' }] }), { model: 'fixture-model', input: 'Hi' });
  assert.equal(result.estimated, true);
  assert.ok(result.inputTokens > 0);
  assert.deepEqual(counts, { authorize: 0, read: 0, fetch: 0 });
  assert.equal(provider.countInputTokens, undefined);
});
