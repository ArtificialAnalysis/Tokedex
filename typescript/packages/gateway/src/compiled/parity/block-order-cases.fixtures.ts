// A Chat client served by a provider whose reply can put text or reasoning
// after a tool call or after text. A buffered Chat message has one place each
// for reasoning, text and tool calls: best effort groups the blocks and
// reports it, and strict refuses the reply. A stream's chunks keep the order
// the blocks arrived in, so both policies serve it.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { sealArtifact } from '@tokedex/provider-configuration';

import { installedCatalogue, retainAuthorityClosure, servingAlone } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture, nativeRequest } from './upstream.fixtures.js';

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const RESPONSES = 'openai.responses';

type Block =
  | { readonly text: string }
  | { readonly thinking: string; readonly signature?: string }
  | { readonly redacted: string }
  | { readonly call: string };

const text = (value: string): Block => ({ text: value });
const thinking = (value: string, signature?: string): Block => ({ thinking: value, ...(signature === undefined ? {} : { signature }) });
const call = (id: string): Block => ({ call: id });
const ARGUMENTS = '{"key":"value"}';
const SIGNATURE = 'fixture-private-signature';
const REDACTED = 'fixture-redacted-thinking';

const ORDER_LOSS = ['provider.degradation.chat.block_order_changed', '$.output'];
const SIGNATURE_LOSS = ['provider.degradation.anthropic.thinking_signature_omitted', '$.reasoning'];
const REDACTED_LOSS = ['provider.degradation.anthropic.redacted_thinking_omitted', '$.reasoning'];

interface Order {
  readonly name: string;
  readonly blocks: readonly Block[];
  readonly losses: readonly (readonly string[])[];
  /** In order already, so strict serves it too. */
  readonly inOrder?: true;
}

const SHARED: readonly Order[] = [
  { name: 'text, call', blocks: [text('Checking.'), call('call_one')], losses: [], inOrder: true },
  { name: 'call, text', blocks: [call('call_one'), text('Done.')], losses: [ORDER_LOSS] },
  { name: 'text, call, text', blocks: [text('Checking.'), call('call_one'), text(' Done.')], losses: [ORDER_LOSS] },
  { name: 'call, text, call', blocks: [call('call_one'), text('And.'), call('call_two')], losses: [ORDER_LOSS] },
  { name: 'text, reasoning, call', blocks: [text('Checking.'), thinking('A thought.'), call('call_one')], losses: [ORDER_LOSS] },
  { name: 'reasoning, call, reasoning, call', blocks: [thinking('First.'), call('call_one'), thinking(' Second.'), call('call_two')], losses: [ORDER_LOSS] },
];

const MESSAGES_ONLY: readonly Order[] = [
  { name: 'signed, text, signed, call', losses: [SIGNATURE_LOSS, ORDER_LOSS],
    blocks: [thinking('First.', SIGNATURE), text('Checking.'), thinking(' Second.', SIGNATURE), call('call_one')] },
  { name: 'text, redacted, call', losses: [REDACTED_LOSS, ORDER_LOSS], blocks: [text('Checking.'), { redacted: REDACTED }, call('call_one')] },
];

const frame = (event: any): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

function messagesFixture(cell: any, blocks: readonly Block[], streamed: boolean): any {
  const fixture = nativeFixture(cell, false);
  const body = fixture.json;
  body.stop_reason = 'tool_use';
  body.content = blocks.map((block) => 'text' in block ? { type: 'text', text: block.text }
    : 'thinking' in block ? { type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' }
      : 'redacted' in block ? { type: 'redacted_thinking', data: block.redacted }
        : { type: 'tool_use', id: block.call, name: 'lookup', input: JSON.parse(ARGUMENTS) });
  if (!streamed) return fixture;
  const events: any[] = [{ type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }];
  body.content.forEach((block: any, index: number) => {
    const [opening, deltas]: [any, any[]] = block.type === 'text' ? [{ ...block, text: '' }, [{ type: 'text_delta', text: block.text }]]
      : block.type === 'thinking' ? [{ ...block, thinking: '', signature: '' }, [{ type: 'thinking_delta', thinking: block.thinking },
        ...(block.signature === '' ? [] : [{ type: 'signature_delta', signature: block.signature }])]]
        : block.type === 'tool_use' ? [{ ...block, input: {} }, [{ type: 'input_json_delta', partial_json: ARGUMENTS }]]
          : [block, []];
    events.push({ type: 'content_block_start', index, content_block: opening },
      ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })), { type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } }, { type: 'message_stop' });
  return { text: events.map(frame).join('') };
}

function responsesFixture(cell: any, blocks: readonly Block[], streamed: boolean): any {
  const fixture = nativeFixture(cell, false);
  const body = fixture.json;
  body.output = blocks.map((block, index) => 'text' in block
    ? { type: 'message', id: `msg_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: block.text, annotations: [] }] }
    : 'thinking' in block ? { type: 'reasoning', id: `rs_${index}`, summary: [], content: [{ type: 'reasoning_text', text: block.thinking }] }
      : { type: 'function_call', id: `fc_${index}`, call_id: (block as { call: string }).call, name: 'lookup', arguments: ARGUMENTS, status: 'completed' });
  if (!streamed) return fixture;
  const events: any[] = [{ type: 'response.created', response: { ...body, status: 'in_progress', output: [], usage: null } }];
  body.output.forEach((item: any, output_index: number) => {
    const at = { output_index, item_id: item.id };
    if (item.type === 'function_call') {
      events.push({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', ...at, delta: ARGUMENTS },
        { type: 'response.function_call_arguments.done', ...at, name: 'lookup', arguments: ARGUMENTS });
    } else {
      const part = item.content[0];
      const kind = item.type === 'message' ? 'output_text' : 'reasoning_text';
      const logprobs = item.type === 'message' ? { logprobs: [] } : {};
      events.push({ type: 'response.output_item.added', output_index, item: { ...item, content: [], ...(item.type === 'message' ? { status: 'in_progress' } : {}) } },
        { type: 'response.content_part.added', ...at, content_index: 0, part: { ...part, text: '' } },
        { type: `response.${kind}.delta`, ...at, content_index: 0, delta: part.text, ...logprobs },
        { type: `response.${kind}.done`, ...at, content_index: 0, text: part.text, ...logprobs },
        { type: 'response.content_part.done', ...at, content_index: 0, part });
    }
    events.push({ type: 'response.output_item.done', output_index, item });
  });
  events.push({ type: 'response.completed', response: body });
  return { text: events.map((event, sequence_number) => frame({ ...event, sequence_number })).join('') };
}

const losses = (report: any): string[][] => (report?.degradations ?? []).map(({ code, path }: any) => [code, path]);
const joined = (blocks: readonly Block[], key: 'text' | 'thinking'): string => blocks.map((block) => (block as any)[key] ?? '').join('');
const calls = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => 'call' in block ? [block.call] : []);

/** What a Chat client holds after the reply, buffered or put together from the chunks. */
function received(result: any, streamed: boolean): { content: string; reasoning: string; calls: string[] } {
  const parts: any[] = streamed ? (result as any[]).flatMap((chunk) => chunk.choices.map((choice: any) => choice.delta)) : [result.choices[0].message];
  return {
    content: parts.map((part) => part.content ?? '').join(''),
    reasoning: parts.map((part) => part.reasoning_content ?? '').join(''),
    calls: parts.flatMap((part) => (part.tool_calls ?? []).flatMap((entry: any) => entry.id === undefined || entry.id === null ? [] : [entry.id])),
  };
}

function build(dialect: string, orders: readonly Order[]): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled, dialect);
  const selected = installed.deploymentGroups.find((group: any) => group.enabled && group.clientDialectId === CHAT
    && singleWireOperation<any>(group).providerDialectId === dialect
    && group.projectionContract.responseOutputOmissions?.some((rule: any) => rule.kind === 'chat-block-order' && rule.providerDialectId === dialect)
    && singleWireOperation<any>(group).fidelityAdmission.requestModes.includes('best_effort')
    && group.capabilities.includes('tools.function-roundtrip'));
  assert.ok(selected, `a Chat Group over ${dialect} that may change block order`);
  const { addressable: _addressable, ...group } = servingAlone(installed, selected, selected.deploymentIds[0]);
  const alias = { ...group, groupId: 'fixture-block-order', publicModelId: 'fixture/block-order', discovery: { listed: true } };
  const { revision: _revision, contentDigest: _digest, ...base } = installed;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...base, deploymentGroups: [...base.deploymentGroups, alias] }), [alias.groupId]);
  const cell = { dialect, upstreamModelId: installed.deployments.find((row: any) => row.deploymentId === group.deploymentIds[0]).upstreamModelId };
  const fixture = dialect === MESSAGES ? messagesFixture : responsesFixture;
  const input = nativeRequest({ clientDialect: CHAT, model: alias.publicModelId }, false, true);
  const cases: any[] = [];
  for (const order of orders) for (const fidelity of ['strict', 'best_effort']) for (const streamed of [false, true]) {
    const lenient = fidelity === 'best_effort';
    const redacted = order.blocks.some((block) => 'redacted' in block);
    const accepted = lenient || order.inOrder === true || (streamed && !redacted);
    // The chunks keep the order, so a stream reports only the state it leaves out.
    const expected = streamed ? order.losses.filter((loss) => loss !== ORDER_LOSS) : order.losses;
    cases.push({
      name: `${order.name} ${fidelity}${streamed ? ' stream' : ' buffered'}`, cell, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
      operation: `chat.completions.${streamed ? 'stream' : 'create'}`, input, fixtures: [fixture(cell, order.blocks, streamed)],
      // The SDKs' own Chat stream encoders do not refuse replay state alike yet, so that case runs through the gateway only.
      ...(accepted ? { accepted } : { accepted, calls: 1, ...(streamed ? { streamErrorCode: 'unsupported', modes: ['gateway-client'] } : { errorStatus: 422 }) }),
      checkGateway: ({ golden, results }: ReferenceRun) => {
        const wire = JSON.stringify(golden.exchanges.map((exchange: any) => exchange.response));
        assert.ok(!wire.includes(SIGNATURE) && !wire.includes(REDACTED));
        if (!accepted) return;
        assert.deepEqual(received(results[0], streamed), { content: joined(order.blocks, 'text'), reasoning: joined(order.blocks, 'thinking'), calls: calls(order.blocks) });
        const header = (golden.exchanges[0]!.response as any).headers?.['x-tokedex-fidelity-v1'];
        const trailing = streamed ? (results[0] as any[]).find((chunk) => chunk['x-tokedex-fidelity-v1'] !== undefined)?.['x-tokedex-fidelity-v1'] : undefined;
        assert.deepEqual(losses(trailing ?? (header === undefined ? undefined : JSON.parse(header))), expected);
      },
    });
  }
  // The client returns the message it was given, with the tool results: the provider takes text before calls.
  const assistant = { role: 'assistant', content: 'Checking. Done.', tool_calls: [{ id: 'call_one', type: 'function', function: { name: 'lookup', arguments: ARGUMENTS } }] };
  const steps = (operation: string) => [input, { ...input, messages: [...input.messages, assistant, { role: 'tool', tool_call_id: 'call_one', content: 'found' }] }]
    .map((body) => ({ operation, input: body, fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' } }));
  for (const streamed of [false, true]) {
    cases.push({
      name: `tool results follow a moved call${streamed ? ' stream' : ' buffered'}`, cell, accepted: true, calls: 2,
      steps: steps(`chat.completions.${streamed ? 'stream' : 'create'}`),
      fixtures: [fixture(cell, [text('Checking.'), call('call_one'), text(' Done.')], streamed), nativeFixture(cell, streamed)],
      checkGateway: ({ upstream, results }: ReferenceRun) => {
        assert.deepEqual(received(results[0], streamed), { content: assistant.content, reasoning: '', calls: ['call_one'] });
        const sent = upstream[1]!.body as any;
        const history = dialect === MESSAGES
          ? sent.messages.flatMap((message: any) => typeof message.content === 'string' ? ['text'] : message.content.map((block: any) => block.type))
          : sent.input.map((item: any) => item.type ?? 'message');
        assert.deepEqual(history.slice(1), dialect === MESSAGES ? ['text', 'tool_use', 'tool_result'] : ['message', 'function_call', 'function_call_output']);
      },
    });
  }
  return { authority, cases };
}

const TEST = 'all SDK paths group a buffered Chat reply’s blocks under best effort, report it, and refuse it under strict';

export const BLOCK_ORDER_FAMILIES: readonly DifferentialFamily[] = [
  { family: 'chat-block-order-messages', modes: ['embedded', 'gateway-client'], test: TEST, build: () => build(MESSAGES, [...SHARED, ...MESSAGES_ONLY]) },
  { family: 'chat-block-order-responses', modes: ['embedded', 'gateway-client'], test: TEST, build: () => build(RESPONSES, SHARED) },
];
