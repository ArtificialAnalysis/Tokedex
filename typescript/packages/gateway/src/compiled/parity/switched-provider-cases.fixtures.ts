// A conversation that Gemini or Claude started moves to a model on another
// provider. Its history holds state only the first provider can read: Gemini's
// signature on a tool call, Claude's signed reasoning. Best effort serves the
// turn without that state and says so, strict refuses it, and what the new
// provider signs itself still goes back to it unchanged on the next turn.
import assert from 'node:assert/strict';

import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';

import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { responsesAnswer } from './returned-caller-cases.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture, nativeResources } from './upstream.fixtures.js';

const RESPONSES = 'openai.responses';
const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const POLICIES = ['strict', 'best_effort', undefined] as const;
const DELIVERIES = [['create', false], ['stream', true]] as const;
const FOREIGN = 'foreign_reasoning_state_dropped';
const SIGNATURE = 'U0lHTkVEQllUSEVGSVJTVA==';
const OWN = 'T1BFTkFJRU5DUllQVEVE';
const PARAMETERS = { type: 'object', properties: { key: { type: 'string' } } };
const QUESTION = { role: 'user', content: 'Look it up.' };
const CALL = { type: 'function_call', call_id: 'call_first', name: 'lookup', arguments: '{"key":"a"}' };
const FOUND = { type: 'function_call_output', call_id: 'call_first', output: 'found' };

const HISTORIES: Readonly<Record<string, readonly any[]>> = {
  'a call Gemini signed': [QUESTION, { ...CALL, extra_content: { google: { thought_signature: SIGNATURE } } }, FOUND],
  'reasoning Claude signed': [QUESTION, { type: 'reasoning', id: 'rs_first', summary: [{ type: 'summary_text', text: 'A first thought.' }], encrypted_content: `tokedex.anthropic-thinking.v1:${SIGNATURE}` }, CALL, FOUND],
};

/** The provider gets the call and its result, without the state another provider signed, and the caller is told. */
function served({ upstream, golden }: ReferenceRun): void {
  upstream.forEach(({ body }, turn) => {
    const sent = JSON.stringify(body);
    assert.ok(!sent.includes(SIGNATURE), sent);
    assert.ok(sent.includes('call_first') && sent.includes('found'), sent);
    const report = String((golden.exchanges as any[])[turn].response.headers['x-tokedex-fidelity-v1']);
    assert.ok(report.includes(FOREIGN), report);
  });
}

function build(): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, MESSAGES);
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  /**
   * The first Group of a client API on a provider API that takes function calls. With `providerId`, a member there that
   * replays its own reasoning and takes every kind of tool as sent, so another provider's state is all it can lose.
   */
  const select = (client: string, dialect: string, providerId?: string): { group: any; member: any } => {
    for (const group of installed.deploymentGroups) {
      if (!group.enabled || group.addressable === false || group.clientDialectId !== client || singleWireOperation<any>(group).providerDialectId !== dialect
        || !group.capabilities.includes('tools.function-roundtrip')
        || (providerId !== undefined && !['continuation.provider-state', 'tools.namespaced-custom-roundtrip'].every((capability) => group.capabilities.includes(capability)))) continue;
      const member = group.deploymentIds.map((id: string) => deployments.get(id)).find((row: any) => providerId === undefined || row.providerId === providerId);
      if (member !== undefined) return { group, member };
    }
    return assert.fail(`a ${client} Group on ${dialect}`);
  };
  const pin = (member: any, fidelity: string | undefined): any => ({ ...(fidelity === undefined ? {} : { fidelity }), providers: [member.providerId],
    nativeHeaders: { 'x-tokedex-provider': member.providerId, ...(fidelity === undefined ? {} : { 'x-tokedex-fidelity-policy': fidelity }) } });
  const selected = new Set<string>();
  const cases: any[] = [];
  const add = (name: string, call: any, fidelity: string | undefined, fixtures: readonly any[], check = served): void => {
    const accepted = fidelity !== 'strict';
    cases.push({ name, ...call, accepted, calls: accepted ? fixtures.length : 0, fixtures: accepted ? fixtures : [], ...(accepted ? { checkGateway: check } : { errorStatus: 422 }) });
  };

  for (const [host, providerId] of [['OpenAI', 'openai'], ['Azure', 'azure']] as const) {
    const { group, member } = select(RESPONSES, RESPONSES, providerId);
    selected.add(group.groupId);
    const model = { dialect: RESPONSES, upstreamModelId: member.upstreamModelId };
    const ask = { model: group.publicModelId, store: false, include: ['reasoning.encrypted_content'], tools: [{ type: 'function', name: 'lookup', parameters: PARAMETERS }] };
    for (const [delivery, stream] of DELIVERIES) {
      for (const [history, input] of Object.entries(HISTORIES)) for (const fidelity of POLICIES) {
        add(`${history} moves to ${host} ${fidelity ?? 'no policy'} ${delivery}`, { ...pin(member, fidelity), operation: `responses.${delivery}`, input: { ...ask, input } },
          fidelity, [nativeFixture(model, stream)]);
      }
      // The next turn carries the first provider's state again beside what this one encrypted.
      const encrypted = { type: 'reasoning', id: 'rs_second', summary: [], encrypted_content: OWN };
      const call = { ...CALL, id: 'fc_second', call_id: 'call_second', status: 'completed' };
      const before = [...HISTORIES['reasoning Claude signed']!, ...HISTORIES['a call Gemini signed']!.slice(1).map((item) => ({ ...item, call_id: 'call_third' }))];
      add(`the turn after a switch to ${host} returns its own encrypted reasoning ${delivery}`, { ...pin(member, 'best_effort'),
        steps: [before, [...before, encrypted, call, { ...FOUND, call_id: 'call_second' }]].map((input) => ({ operation: `responses.${delivery}`, input: { ...ask, input } })) },
      'best_effort', [responsesAnswer(member.upstreamModelId, stream, [encrypted, call]), nativeFixture(model, stream)], (run) => {
        served(run);
        const sent = (run.upstream[1]!.body as any).input as any[];
        assert.deepEqual(sent.filter((item) => item.type === 'reasoning').map((item) => item.encrypted_content), [OWN]);
        assert.deepEqual(sent.filter((item) => item.type === 'function_call_output').map((item) => item.call_id), ['call_first', 'call_third', 'call_second']);
      });
    }
  }

  // A Chat client has the same field for Gemini's signature.
  for (const [api, dialect] of [['Responses', RESPONSES], ['Chat', CHAT], ['Messages', MESSAGES], ['Cohere', 'cohere.chat']] as const) {
    const { group, member } = select(CHAT, dialect);
    selected.add(group.groupId);
    for (const [delivery, stream] of DELIVERIES) for (const fidelity of POLICIES) {
      add(`a Chat client's call Gemini signed moves to ${api} ${fidelity ?? 'no policy'} ${delivery}`, { ...pin(member, fidelity), operation: `${nativeResources[CHAT]}.${delivery}`, input: {
        model: group.publicModelId, tools: [{ type: 'function', function: { name: 'lookup', parameters: PARAMETERS } }], messages: [QUESTION,
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_first', type: 'function', function: { name: 'lookup', arguments: CALL.arguments }, extra_content: { google: { thought_signature: SIGNATURE } } }] },
          { role: 'tool', tool_call_id: 'call_first', content: 'found' }],
      } }, fidelity, [nativeFixture({ dialect, upstreamModelId: member.upstreamModelId }, stream)]);
    }
  }
  return { authority: retainAuthorityClosure(installed, [...selected]), cases };
}

export const SWITCHED_PROVIDER_FAMILY: DifferentialFamily = {
  family: 'switched-provider', modes: ['embedded', 'gateway-client'], test: "all SDK paths serve a conversation another provider started without that provider's signed state at best effort, and refuse it under strict", build,
};
