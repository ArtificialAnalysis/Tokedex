import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { OPENAI_COMPATIBLE_HOSTS, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';

// What the gateway sends upstream for audio and video a public client carries
// as a file: a Responses input_file or a Messages document is that medium, so
// a reviewed host is sent its own media part, buffered and streamed, and a
// deployment not reviewed for it is never called. A public Responses Code
// Interpreter container reaches the wire with its file IDs. Models are chosen
// by their reviewed properties, with only the member under test credentialed;
// every upstream is a fetch stub.

const installed = createInstalledCompiledGatewayAuthority();
const C = installed.authority.input as CompiledProviderConfiguration;
const deployments = new Map(C.deployments.map((deployment) => [deployment.deploymentId, deployment]));
const modelGroupAddresses = new Set((C.modelGroups ?? []).flatMap((group) => group.clientDialects.map((dialect) => `${dialect.clientDialectId} ${group.publicModelId}`)));
const binds = (bindings: readonly { readonly behaviorContractId: string }[], contractId: string) => bindings.some((binding) => binding.behaviorContractId === contractId);

const WAV = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';
const MP4 = 'AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t';
const AUDIO = 'behavior.chat.audio-input.v1';
const VIDEO = 'behavior.chat.video-input.v1';
const MEDIA = {
  audio: { contractId: AUDIO, mime: 'audio/wav', data: WAV, filename: 'call.wav' },
  video: { contractId: VIDEO, mime: 'video/mp4', data: MP4, filename: 'clip.mp4' },
} as const;
const SHAPES: Readonly<Record<string, unknown>> = {
  'input-audio': { type: 'input_audio', input_audio: { data: WAV, format: 'wav' } },
  'input-audio-data-url': { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${WAV}` } },
  'audio-url': { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${WAV}` } },
  'video-url': { type: 'video_url', video_url: { url: `data:video/mp4;base64,${MP4}` } },
};

/**
 * The member on `providerId` of a `clientDialectId` Group reviewed for audio,
 * by whether its own Chat operation reads `contractId` too.
 */
function memberOn(clientDialectId: string, providerId: string, contractId: string, reads: boolean) {
  for (const group of C.deploymentGroups) {
    if (!group.enabled || group.clientDialectId !== clientDialectId || modelGroupAddresses.has(`${clientDialectId} ${group.publicModelId}`)
      || !binds(singleWireOperation(group).effectiveBehaviorBindings, AUDIO)) continue;
    const member = group.deploymentIds.map((id) => deployments.get(id)!).find((deployment) => deployment.providerId === providerId
      && deployment.credentialResolverRef.kind === 'environment' && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
      && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions' && binds(operation.effectiveBehaviorBindings, contractId) === reads));
    if (member !== undefined) return { model: group.publicModelId, credential: member.credentialResolverRef.reference };
  }
  return undefined;
}

const chatChunks = () => new Response([
  `data: ${JSON.stringify({ id: 'chatcmpl_media', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
  `data: ${JSON.stringify({ id: 'chatcmpl_media', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  'data: [DONE]\n\n',
].join(''), { headers: { 'content-type': 'text/event-stream' } });
const chatCompletion = () => Response.json({ id: 'chatcmpl_media', object: 'chat.completion', created: 1, model: 'fixture', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
const RESPONSE = { id: 'resp_files', object: 'response', created_at: 1, model: 'fixture', status: 'completed', output: [{ type: 'message', id: 'msg_files', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const responseEvents = () => new Response([
  `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...RESPONSE, status: 'in_progress', output: [] } })}\n\n`,
  `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 1, response: RESPONSE })}\n\n`,
].join(''), { headers: { 'content-type': 'text/event-stream' } });

/** A gateway whose only provider credential is `credential`, recording each upstream body. */
function gateway(credential: string) {
  const sent: Record<string, unknown>[] = [];
  const env = testEnv({ [credential]: 'fixture-key' });
  const config: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    if (url.endsWith('/responses')) return body['stream'] === true ? responseEvents() : Response.json(RESPONSE);
    return body['stream'] === true ? chatChunks() : chatCompletion();
  };
  const { app } = createCompiledGatewayApp({
    ...createCompiledGatewayDepsFromStore({ state: { config }, baseEnv: env, authority: installed.authority, installed: installed.authority, fetchImpl }),
    logger: () => undefined,
  });
  const post = async (path: string, body: unknown) => {
    const response = await app.request(path, { method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  return { sent, post };
}

const WIRES = {
  responses: {
    dialect: 'openai.responses', path: '/v1/responses',
    body: (model: string, stream: boolean, medium: keyof typeof MEDIA) => ({ model, stream, max_output_tokens: 64, input: [{ type: 'message', role: 'user', content: [
      { type: 'input_file', filename: MEDIA[medium].filename, file_data: `data:${MEDIA[medium].mime};base64,${MEDIA[medium].data}` }, { type: 'input_text', text: 'what is it?' },
    ] }] }),
  },
  messages: {
    dialect: 'anthropic.messages', path: '/v1/messages',
    body: (model: string, stream: boolean, medium: keyof typeof MEDIA) => ({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: [
      { type: 'document', title: MEDIA[medium].filename, source: { type: 'base64', media_type: MEDIA[medium].mime, data: MEDIA[medium].data } }, { type: 'text', text: 'what is it?' },
    ] }] }),
  },
} as const;
const firstPart = (body: Record<string, unknown>) => (body['messages'] as { content: unknown[] }[])[0]!.content[0];
const hosts: readonly OpenAiCompatibleHost[] = OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host.mediaInput !== undefined);

describe('public audio and video file carriers', () => {

  for (const [wireName, wire] of Object.entries(WIRES)) for (const host of hosts) for (const medium of ['audio', 'video'] as const) {
    const reviewed = memberOn(wire.dialect, host.providerId, MEDIA[medium].contractId, true);
    if (reviewed !== undefined) it(`a ${wireName} ${medium} file reaches a ${host.providerId} deployment reviewed for it as the host's ${medium} part, buffered and streamed`, async () => {
      const expected = SHAPES[host.mediaInput![medium] ?? ''];
      assert.ok(expected !== undefined);
      for (const stream of [false, true]) {
        const { sent, post } = gateway(reviewed.credential);
        const response = await post(wire.path, wire.body(reviewed.model, stream, medium));
        assert.equal(response.status, 200, `stream=${stream}: ${response.text}`);
        assert.doesNotMatch(response.text, /"error"/u);
        assert.equal(sent.length, 1);
        assert.deepEqual(firstPart(sent[0]!), expected, `stream=${stream}`);
      }
    });

    const unreviewed = memberOn(wire.dialect, host.providerId, MEDIA[medium].contractId, false);
    if (unreviewed !== undefined) it(`a ${wireName} ${medium} file is refused before dispatch to a ${host.providerId} deployment not reviewed for it, buffered and streamed`, async () => {
      for (const stream of [false, true]) {
        const { sent, post } = gateway(unreviewed.credential);
        const response = await post(wire.path, wire.body(unreviewed.model, stream, medium));
        assert.ok(response.status >= 400 && response.status < 500, `stream=${stream}: ${response.status} ${response.text}`);
        assert.equal(sent.length, 0);
      }
    });
  }

  it('refuses a Responses image part holding audio before dispatch, on a host that reads both', async () => {
    const both = hosts.map((host) => memberOn('openai.responses', host.providerId, AUDIO, true)).find((member) => member !== undefined);
    assert.ok(both !== undefined);
    for (const stream of [false, true]) {
      const { sent, post } = gateway(both.credential);
      const response = await post('/v1/responses', { model: both.model, stream, input: [{ type: 'message', role: 'user', content: [
        { type: 'input_image', image_url: `data:audio/wav;base64,${WAV}` }, { type: 'input_text', text: 'what is it?' },
      ] }] });
      assert.ok(response.status >= 400 && response.status < 500, `stream=${stream}: ${response.status} ${response.text}`);
      assert.equal(sent.length, 0);
    }
  });
});

describe('public Responses Code Interpreter container files', () => {
  // A Responses Group with Code Interpreter served by one provider's Responses API on one credential.
  const interpreter = (() => {
    for (const group of C.deploymentGroups) {
      if (!group.enabled || group.clientDialectId !== 'openai.responses' || modelGroupAddresses.has(`openai.responses ${group.publicModelId}`)
        || !group.capabilities.includes('tools.code-interpreter') || group.routing.fallbackRules.length > 0) continue;
      const members = group.deploymentIds.map((id) => deployments.get(id)!);
      const credentials = new Set(members.map((deployment) => deployment.credentialResolverRef.reference));
      if (credentials.size === 1 && members.every((deployment) => deployment.credentialResolverRef.kind === 'environment' && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
        && deployment.operations.every((operation) => operation.providerDialectId === 'openai.responses'))) return { model: group.publicModelId, credential: [...credentials][0]! };
    }
    return undefined;
  })();

  it.skipIf(interpreter === undefined ? 'no one-account Responses Group with Code Interpreter' : false)('sends the files a container mounts as file_ids, buffered and streamed', async () => {
    for (const stream of [false, true]) {
      const { sent, post } = gateway(interpreter!.credential);
      const response = await post('/v1/responses', { model: interpreter!.model, stream, input: 'Chart the data.', tools: [{ type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-data'] } }] });
      assert.equal(response.status, 200, `stream=${stream}: ${response.text}`);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0]!['tools'], [{ type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-data'] } }]);
    }
  });
});
