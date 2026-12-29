// A Chat request that echoes an earlier assistant turn's unsigned
// `reasoning_content`: each selected Group's contract says whether the echo is
// replayed (xAI Responses, native Chat) or omitted with a reported degradation
// (Messages, which also withholds the provider's thinking signature).
// The SDKs' lifecycle admission decisions are observer events the corpus has
// no channel for; the degradations they imply are checked on the gateway's
// answer, which every SDK must then reproduce.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { sealArtifact } from '@tokedex/provider-configuration';

import { installedCatalogue, retainAuthorityClosure, servingAlone } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture } from './upstream.fixtures.js';

const CHAT = 'openai.chat-completions';
const ECHO = { role: 'assistant', content: 'Yes.', reasoning_content: 'I checked.' };
const REQUEST = { messages: [{ role: 'user', content: 'Can you check?' }, ECHO, { role: 'user', content: 'Again?' }] };
const TEST = 'all SDK paths follow the selected Group’s unsigned Chat reasoning echo contract';

/** Put Messages content blocks ahead of the answer, buffered or streamed. */
function prependBlocks(fixture: any, streamed: boolean, block: any, frames: readonly any[]): void {
  if (!streamed) { fixture.json.content.unshift(block); return; }
  const native = fixture.text.split('\n').filter((line: string) => line.startsWith('data: ')).map((line: string) => JSON.parse(line.slice(6)));
  for (const frame of native) if (frame.index === 0) frame.index = 1;
  native.splice(1, 0, ...frames, { type: 'content_block_stop', index: 0 });
  fixture.text = native.map((frame: any) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

/** A Messages answer that opens with signed thinking, buffered or streamed. */
export function addSignedThinking(fixture: any, streamed: boolean, signature = 'fixture-private-signature'): void {
  const thinking = { type: 'thinking', thinking: 'Visible thought.', signature };
  prependBlocks(fixture, streamed, thinking, [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.thinking } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: thinking.signature } },
  ]);
}

const REDACTED = { type: 'redacted_thinking', data: 'fixture-redacted-thinking' };

const losses = (report: any): string[][] => (report?.degradations ?? []).map(({ code, path }: any) => [code, path]);
const ECHO_LOSS = ['provider.degradation.chat.reasoning_echo_omitted', '$.messages'];
const SIGNATURE_LOSS = ['provider.degradation.anthropic.thinking_signature_omitted', '$.reasoning'];
const REDACTED_LOSS = ['provider.degradation.anthropic.redacted_thinking_omitted', '$.reasoning'];

function target(name: string, select: (group: any, deployments: Map<string, any>) => boolean): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, 'anthropic.messages');
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  const selected = installed.deploymentGroups.find((group: any) => group.enabled && group.clientDialectId === CHAT && select(group, deployments));
  assert.ok(selected, name);
  // Some reviewed routes are reachable only as ModelGroup members. Give the
  // same sealed operation a fixture address, served by its first member alone,
  // so this isolates its codec.
  const { addressable: _addressable, ...group } = servingAlone(installed, selected, selected.deploymentIds[0]);
  const alias = { ...group, groupId: 'fixture-echo', publicModelId: 'fixture/echo', discovery: { listed: true } };
  const { revision: _revision, contentDigest: _digest, ...base } = installed;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...base, deploymentGroups: [...base.deploymentGroups, alias] }), [alias.groupId]);
  const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
  const omitted = cell.dialect === 'anthropic.messages';
  const cases: any[] = [];
  for (const fidelity of omitted ? ['strict', 'best_effort'] : ['strict']) for (const streamed of omitted ? [false, true] : [false]) {
    const fixture = nativeFixture(cell, streamed);
    if (omitted) addSignedThinking(fixture, streamed);
    cases.push({
      name: `${name} ${fidelity}${streamed ? ' stream' : ' buffered'}`, cell, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
      operation: `chat.completions.${streamed ? 'stream' : 'create'}`, input: { model: alias.publicModelId, ...REQUEST }, accepted: true, fixtures: [fixture],
      checkGateway: ({ upstream, golden, results }: ReferenceRun) => {
        const sent = JSON.stringify(upstream[0]!.body);
        assert.ok(sent.includes(ECHO.content));
        assert.equal(sent.includes(ECHO.reasoning_content), !omitted);
        const header = (golden.exchanges[0]!.response as any).headers?.['x-tokedex-fidelity-v1'];
        assert.deepEqual(losses(header === undefined ? undefined : JSON.parse(header)), omitted ? streamed ? [ECHO_LOSS] : [ECHO_LOSS, SIGNATURE_LOSS] : []);
        if (omitted) {
          const result = JSON.stringify(results[0]);
          assert.ok(result.includes('Visible thought.'));
          assert.ok(!result.includes('fixture-private-signature'));
          if (streamed) {
            const reports = (results[0] as any[]).filter((chunk) => chunk['x-tokedex-fidelity-v1']);
            assert.equal(reports.length, 1);
            assert.deepEqual(reports[0].choices, []);
            assert.deepEqual(losses(reports[0]['x-tokedex-fidelity-v1']), [ECHO_LOSS, SIGNATURE_LOSS]);
          }
        }
      },
    });
  }
  if (omitted) {
    cases.push({ name: 'unreviewed assistant state', cell, operation: 'chat.completions.create',
      input: { model: alias.publicModelId, messages: [{ ...ECHO, reasoning_opaque: 'fixture-opaque' }] },
      accepted: false, issuePath: '$.messages', errorStatus: 422, fixtures: [] });
  }
  return { authority, cases };
}

/**
 * A Chat Group over Messages whose answer opens with redacted thinking: Chat
 * has no carrier for it, so best effort drops it and reports the loss, and
 * strict refuses the answer.
 */
function redactedThinking(): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, 'anthropic.messages');
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  const selected = installed.deploymentGroups.find((group: any) => group.enabled && group.clientDialectId === CHAT
    && singleWireOperation<any>(group).providerDialectId === 'anthropic.messages'
    && group.projectionContract.responseOutputOmissions?.some((rule: any) => rule.kind === 'anthropic-redacted-thinking')
    && singleWireOperation<any>(group).fidelityAdmission.requestModes.includes('best_effort'));
  assert.ok(selected, 'a Chat Group over Messages that may omit redacted thinking');
  const { addressable: _addressable, ...group } = servingAlone(installed, selected, selected.deploymentIds[0]);
  const alias = { ...group, groupId: 'fixture-redacted', publicModelId: 'fixture/redacted', discovery: { listed: true } };
  const { revision: _revision, contentDigest: _digest, ...base } = installed;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...base, deploymentGroups: [...base.deploymentGroups, alias] }), [alias.groupId]);
  const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
  const cases: any[] = [];
  for (const fidelity of ['strict', 'best_effort']) for (const streamed of [false, true]) {
    const fixture = nativeFixture(cell, streamed);
    prependBlocks(fixture, streamed, REDACTED, [{ type: 'content_block_start', index: 0, content_block: REDACTED }]);
    const lenient = fidelity === 'best_effort';
    cases.push({
      name: `${fidelity}${streamed ? ' stream' : ' buffered'}`, cell, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
      operation: `chat.completions.${streamed ? 'stream' : 'create'}`, input: { model: alias.publicModelId, messages: [{ role: 'user', content: 'Hi' }] },
      fixtures: [fixture],
      // A stream has sent its headers before the refusal, so strict refuses it in the stream. The SDKs'
      // own Chat stream encoders do not refuse replay state alike yet, so that case runs through the gateway only.
      ...(lenient ? { accepted: true } : { accepted: false, calls: 1, ...(streamed ? { streamErrorCode: 'unsupported', modes: ['gateway-client'] } : { errorStatus: 422 }) }),
      checkGateway: ({ golden, results }: ReferenceRun) => {
        assert.ok(!JSON.stringify(golden.exchanges).includes(REDACTED.data));
        if (!lenient) return;
        const header = (golden.exchanges[0]!.response as any).headers?.['x-tokedex-fidelity-v1'];
        if (!streamed) { assert.deepEqual(losses(JSON.parse(header)), [REDACTED_LOSS]); return; }
        const reports = (results[0] as any[]).filter((chunk) => chunk['x-tokedex-fidelity-v1']);
        assert.equal(reports.length, 1);
        assert.deepEqual(losses(reports[0]['x-tokedex-fidelity-v1']), [REDACTED_LOSS]);
      },
    });
  }
  return { authority, cases };
}

export const ECHO_FAMILIES: readonly DifferentialFamily[] = [
  { family: 'echo-responses-replay', modes: ['embedded', 'gateway-client'], test: TEST,
    build: () => target('Responses replay', (group) => singleWireOperation<any>(group).continuationDomainId === 'xai.responses.conversation') },
  { family: 'echo-messages-omission', modes: ['embedded', 'gateway-client'], test: TEST,
    build: () => target('Messages omission', (group) => singleWireOperation<any>(group).providerDialectId === 'anthropic.messages'
      && group.projectionContract.requestInputOmissions?.includes('chat.unsigned-reasoning-echo')
      && singleWireOperation<any>(group).fidelityAdmission.requestModes.includes('best_effort')) },
  { family: 'echo-native-chat', modes: ['embedded', 'gateway-client'], test: TEST,
    build: () => target('native Chat replay', (group, deployments) => singleWireOperation<any>(group).providerDialectId === CHAT
      && deployments.get(group.deploymentIds[0]).trustedImplementationId.endsWith('.openai-compatible')) },
  { family: 'redacted-thinking-omission', modes: ['embedded', 'gateway-client'],
    test: 'all SDK paths drop redacted thinking from a Chat answer under best effort and refuse it under strict', build: redactedThinking },
];
