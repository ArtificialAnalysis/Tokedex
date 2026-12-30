// OpenAI says what made each tool call. A Responses client gets that back as
// OpenAI spelled it and can send the turn straight on. A call the model made
// itself, which OpenAI marks `direct`, asks nothing of a provider or a client
// with no field for it; a program's call is refused there by name.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { frame, nativeFixture, nativeResources } from './upstream.fixtures.js';

const RESPONSES = 'openai.responses';
const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const POLICIES = ['strict', 'best_effort'] as const;
const DELIVERIES = [['create', false], ['stream', true]] as const;
// The providers whose Responses reference lists `caller` on a replayed call and its result.
const takesCaller = (provider: string): boolean => ['openai', 'azure'].includes(provider);
const PROGRAM = { type: 'program', caller_id: 'prog_1' };
const DIRECT = { type: 'direct' };
const TOOLS = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }, { type: 'custom', name: 'exec' }];

const calls = (caller: object): any[] => [
  { type: 'function_call', id: 'fc_fixture', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'completed', caller },
  { type: 'custom_tool_call', id: 'ctc_fixture', call_id: 'call_2', name: 'exec', input: 'date', status: 'completed', caller },
];
const results = (caller: object): any[] => [
  { type: 'function_call_output', call_id: 'call_1', output: 'found', caller },
  { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done', caller },
];

/** An OpenAI Responses answer holding `items`, buffered or as its events. */
export function responsesAnswer(upstreamModelId: string, streamed: boolean, items: readonly any[]): any {
  const fixture = nativeFixture({ dialect: RESPONSES, upstreamModelId }, false);
  fixture.json.output = items;
  if (!streamed) return fixture;
  const events: any[] = [{ type: 'response.created', response: { ...fixture.json, status: 'in_progress', output: [], usage: null } }];
  items.forEach((item, index) => {
    const at = { output_index: index, item_id: item.id };
    if (item.type === 'reasoning') {
      events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, encrypted_content: '' } }, { type: 'response.output_item.done', output_index: index, item });
      return;
    }
    const [field, event] = item.type === 'function_call' ? ['arguments', 'function_call_arguments'] : ['input', 'custom_tool_call_input'];
    events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, [field]: '', status: 'in_progress' } },
      { type: `response.${event}.delta`, ...at, delta: item[field] },
      { type: `response.${event}.done`, ...at, ...(item.type === 'function_call' ? { name: item.name } : {}), [field]: item[field] },
      { type: 'response.output_item.done', output_index: index, item });
  });
  events.push({ type: 'response.completed', response: fixture.json });
  return { text: events.map((event, sequence) => frame({ ...event, sequence_number: sequence }, event.type)).join('') };
}

const callers = (items: readonly any[]): unknown[] => items.filter((item) => /_call(?:_output)?$/u.test(item.type)).map((item) => item.caller);

function build(): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, MESSAGES);
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  const members = (group: any): any[] => group.deploymentIds.map((id: string) => deployments.get(id));
  const reshapesCustomTools = (group: any): boolean => singleWireOperation<any>(group).fidelityAdmission.degradationDecisions
    .some((decision: any) => decision.when.semanticFeatureId === 'operational.custom-tool');
  /** The first Group of a client API on a provider API with a member that `serves`, and that member. */
  const select = (client: string, provider: string, serves: (providerId: string) => boolean, customTools = false): { group: any; member: any } => {
    const capability = customTools ? 'tools.custom-roundtrip' : 'tools.function-roundtrip';
    const group = installed.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === client
      && singleWireOperation<any>(row).providerDialectId === provider && row.capabilities.includes(capability)
      && !(customTools && reshapesCustomTools(row)) && members(row).some((member) => serves(member.providerId)));
    assert.ok(group, `a ${client} Group on ${provider} with ${capability}`);
    return { group, member: members(group).find((member) => serves(member.providerId)) };
  };
  const pin = (member: any, fidelity: string): any => ({ fidelity, providers: [member.providerId], nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': member.providerId } });
  const selected = new Set<string>();
  const cases: any[] = [];

  const openai = select(RESPONSES, RESPONSES, takesCaller, true);
  selected.add(openai.group.groupId);
  for (const [delivery, stream] of DELIVERIES) for (const fidelity of POLICIES) for (const [made, caller] of [['a program', PROGRAM], ['the model', DIRECT]] as const) {
    const ask = { model: openai.group.publicModelId, store: false, tools: TOOLS };
    const question = { role: 'user', content: 'Look it up.' };
    cases.push({
      name: `calls ${made} made come back and are sent straight on ${fidelity} ${delivery}`, ...pin(openai.member, fidelity), accepted: true, calls: 2,
      steps: [[question], [question, ...calls(caller), ...results(caller)]].map((input) => ({ operation: `responses.${delivery}`, input: { ...ask, input } })),
      fixtures: [responsesAnswer(openai.member.upstreamModelId, stream, calls(caller)), nativeFixture({ dialect: RESPONSES, upstreamModelId: openai.member.upstreamModelId }, stream)],
      checkGateway: ({ upstream, golden }: ReferenceRun) => {
        const { response } = (golden.exchanges as any[])[0];
        const returned = stream ? response.events.map((record: any) => record.data).filter((event: any) => event.type === 'response.output_item.done').map((event: any) => event.item) : response.body.output;
        assert.deepEqual(callers(returned), [caller, caller]);
        assert.deepEqual(callers((upstream[1]!.body as any).input), [caller, caller, caller, caller]);
      },
    });
  }

  // The conversation moves to a provider with no field for it, on each provider API.
  for (const [wire, dialect] of [['Responses', RESPONSES], ['Chat', CHAT], ['Messages', MESSAGES], ['Gemini', 'google.generate-content'], ['Cohere', 'cohere.chat']] as const) {
    const { group, member } = select(RESPONSES, dialect, (provider) => dialect !== RESPONSES || !takesCaller(provider));
    selected.add(group.groupId);
    for (const [delivery, stream] of DELIVERIES) for (const fidelity of POLICIES) {
      // Gemini takes another provider's calls back only without their signature, which strict refuses.
      if (wire === 'Gemini' && fidelity === 'strict') continue;
      const turn = (caller: object) => [{ role: 'user', content: 'Look it up.' }, calls(caller)[0], results(caller)[0]];
      const step = (caller: object) => ({ ...pin(member, fidelity), operation: `responses.${delivery}`, input: { model: group.publicModelId, store: false, tools: [TOOLS[0]], input: turn(caller) } });
      cases.push({
        name: `a call the model made moves to ${wire} ${fidelity} ${delivery}`, ...step(DIRECT), accepted: true, calls: 1,
        fixtures: [nativeFixture({ dialect, upstreamModelId: member.upstreamModelId }, stream)],
        checkGateway: ({ upstream, golden }: ReferenceRun) => {
          assert.doesNotMatch(JSON.stringify(upstream[0]!.body), /"caller"/u);
          assert.doesNotMatch(JSON.stringify((golden.exchanges as any[])[0].response), /caller/u);
        },
      });
      // Its sibling family covers a program's call on a Responses host with no field for it.
      if (wire === 'Responses') continue;
      cases.push({
        name: `a call a program made ${fidelity === 'strict' ? 'is refused on' : 'moves without its caller to'} ${wire} ${fidelity} ${delivery}`, ...step(PROGRAM),
        ...(fidelity === 'strict' ? { accepted: false, calls: 0, errorStatus: 422, fixtures: [] } : {
          accepted: true, calls: 1, fixtures: [nativeFixture({ dialect, upstreamModelId: member.upstreamModelId }, stream)],
          checkGateway: ({ upstream, golden }: ReferenceRun) => {
            assert.doesNotMatch(JSON.stringify(upstream[0]!.body), /"caller"/u);
            assert.match(JSON.stringify((golden.exchanges as any[])[0].response), /conversation_detail_omitted/u);
          },
        }),
      });
    }
  }

  // A Chat or Messages client asks a model that OpenAI's Responses API serves.
  for (const [api, client] of [['Chat', CHAT], ['Messages', MESSAGES]] as const) {
    const { group, member } = select(client, RESPONSES, takesCaller);
    selected.add(group.groupId);
    for (const [delivery, stream] of DELIVERIES) for (const [made, caller] of [['a program', PROGRAM], ['the model', DIRECT]] as const) {
      const accepted = caller === DIRECT;
      cases.push({
        name: `a ${api} client ${accepted ? 'gets' : 'is refused'} a call ${made} made ${delivery}`, operation: `${nativeResources[client]}.${delivery}`,
        input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Look it up.' }],
          ...(client === MESSAGES ? { max_tokens: 64, tools: [{ name: 'lookup', input_schema: TOOLS[0]!.parameters }] } : { tools: [{ type: 'function', function: { name: 'lookup', parameters: TOOLS[0]!.parameters } }] }) },
        ...pin(member, 'strict'), fixtures: [responsesAnswer(member.upstreamModelId, stream, calls(caller).slice(0, 1))], accepted, calls: 1,
      });
    }
  }
  return { authority: retainAuthorityClosure(installed, [...selected]), cases };
}

export const RETURNED_CALLER_FAMILY: DifferentialFamily = {
  family: 'returned-caller', modes: ['embedded', 'gateway-client'], test: 'all SDK paths return what made a tool call and send it back, and serve a call the model made anywhere', build,
};
