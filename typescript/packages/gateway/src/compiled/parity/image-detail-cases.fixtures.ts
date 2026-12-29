// A Chat or Responses client sets an image's detail level on a model whose
// provider API is sent none: best effort leaves low or high out and reports it,
// strict refuses, and neither policy sends an image that asks for original.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { sealArtifact } from '@tokedex/provider-configuration';

import { installedCatalogue, retainAuthorityClosure, servingAlone } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture, nativeRequest } from './upstream.fixtures.js';

const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TARGETS = {
  'anthropic.messages': 'provider.degradation.anthropic.image_detail_omitted',
  'google.generate-content': 'provider.degradation.google.image_detail_omitted',
} as const;

const responsesImage = (detail: string): any => ({ type: 'input_image', image_url: IMAGE, detail });

function withImage(client: string, input: any, detail: string): any {
  return client === CHAT
    ? { ...input, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: IMAGE, detail } }] }] }
    : { ...input, input: [{ role: 'user', content: [{ type: 'input_text', text: 'What is this?' }, responsesImage(detail)] }] };
}

function build(dialect: keyof typeof TARGETS, client: string): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, dialect);
  const deployment = (id: string): any => installed.deployments.find((row: any) => row.deploymentId === id);
  const readsImages = (id: string): boolean => Object.keys(deployment(id).slots ?? {}).length === 0
    && deployment(id).operations.some((operation: any) => operation.effectiveBehaviorBindings.some((binding: any) => /image-input/u.test(binding.behaviorContractId)));
  const selected = installed.deploymentGroups.find((group: any) => group.enabled && group.clientDialectId === client
    && singleWireOperation<any>(group).providerDialectId === dialect && group.capabilities.includes('tools.function-roundtrip') && readsImages(group.deploymentIds[0]));
  assert.ok(selected, `a ${client} Group over ${dialect} that reads images`);
  const { addressable: _addressable, ...group } = servingAlone(installed, selected, selected.deploymentIds[0]);
  const alias = { ...group, groupId: 'fixture-image-detail', publicModelId: 'fixture/image-detail', discovery: { listed: true } };
  const { revision: _revision, contentDigest: _digest, ...base } = installed;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...base, deploymentGroups: [...base.deploymentGroups, alias] }), [alias.groupId]);
  const cell = { dialect, upstreamModelId: deployment(group.deploymentIds[0]).upstreamModelId };
  const cases: any[] = [];
  const add = (name: string, detail: string, fidelity: string, streamed: boolean, input: any): void => {
    const lost = detail === 'low' || detail === 'high';
    const accepted = detail === 'auto' || (lost && fidelity === 'best_effort');
    cases.push({
      name: `${name} ${fidelity}${streamed ? ' stream' : ' buffered'}`, cell, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
      operation: `${client === CHAT ? 'chat.completions' : 'responses'}.${streamed ? 'stream' : 'create'}`, input,
      fixtures: accepted ? [nativeFixture(cell, streamed)] : [], accepted, calls: accepted ? 1 : 0, ...(accepted ? {} : { errorStatus: 422 }),
      checkGateway: ({ golden, upstream }: ReferenceRun) => {
        const { outcome } = golden as any;
        if (!accepted) {
          assert.equal(outcome.accepted, false);
          if (lost) assert.match(JSON.stringify(outcome), /low or high detail/u);
          return;
        }
        const sent = JSON.stringify(upstream[0]!.body);
        assert.ok(sent.includes(IMAGE.split(',')[1]!), 'the image is sent');
        assert.ok(!sent.includes('"detail"'));
        const report = JSON.stringify((golden.exchanges[0]!.response as any).headers ?? {});
        assert.equal(report.includes(TARGETS[dialect]), lost, report);
      },
    });
  };
  const request = (streamed: boolean): any => nativeRequest({ clientDialect: client, model: alias.publicModelId }, streamed);
  for (const fidelity of ['strict', 'best_effort']) {
    for (const [detail, streamed] of [['low', false], ['high', false], ['high', true], ['original', false], ['auto', false]] as const) {
      add(`image at ${detail} detail`, detail, fidelity, streamed, withImage(client, request(streamed), detail));
    }
    if (client === RESPONSES) {
      add('tool result image at high detail', 'high', fidelity, false, { ...nativeRequest({ clientDialect: client, model: alias.publicModelId }, false, true), input: [
        { role: 'user', content: 'Look it up.' },
        { type: 'function_call', call_id: 'call_one', name: 'lookup', arguments: '{"key":"value"}' },
        { type: 'function_call_output', call_id: 'call_one', output: [responsesImage('high')] },
      ] });
    }
  }
  return { authority, cases };
}

const TEST = 'all SDK paths leave out an image detail the provider API is not sent under best effort, report it, and refuse it under strict';

export const IMAGE_DETAIL_FAMILIES: readonly DifferentialFamily[] = ([['anthropic.messages', 'messages'], ['google.generate-content', 'google']] as const).flatMap(([dialect, target]) => (
  ([[CHAT, 'chat'], [RESPONSES, 'responses']] as const).map(([client, name]) => (
    { family: `image-detail-${name}-over-${target}`, modes: ['embedded', 'gateway-client'], test: TEST, build: () => build(dialect, client) }))));
