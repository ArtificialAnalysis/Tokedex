// A caller's custom tool, end to end on one deployment: declare it, read the
// call back, send its result and read the reply. Each step is compared with
// what the provider received and sent, never with another sample. The offline
// suite (custom-tool-roundtrip.test.mjs) replays recorded answers through it;
// without them it calls the provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { callTarget, retainAuthorityClosure } from './authority.mjs';
import { openGateway } from './gateway-consumer.mjs';
import { assertPromptSent, assertRetriedInPlace, followUpAttempts, outputLimit, replyOutcome } from './live-cell.mjs';
import { providerSignal } from './live-provider-errors.mjs';
import { assertLiveDispatch, dispatchesOf, nativeFrames } from './live-support.mjs';
import { consume } from './parity.mjs';
import { createConsumer } from './typescript-consumer.mjs';

const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const NATIVE_CONTRACT = 'behavior.openai.responses.custom-roundtrip.v1';
const TRANSLATION_CODE = /custom_tool_as_string_function$/u;
export const TOOL_NAME = 'submit_text';
const DESCRIPTION = 'Stores the text it is given, exactly as given, and answers with a receipt code.';

/** The custom round trip each deployment offers callers of one client API, with the Group that offers it. */
export function customToolCells(compiled, clientDialect) {
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const custom = new Set(compiled.behaviorContractDefinitions.filter(({ capabilityId }) => capabilityId === 'tools.custom-roundtrip').map(({ behaviorContractId }) => behaviorContractId));
  const cells = new Map();
  // A model's listed address first: an unlisted alternate is reached through it.
  const groups = compiled.deploymentGroups.filter((group) => group.enabled && group.clientDialectId === clientDialect)
    .sort((left, right) => Number(right.discovery.listed) - Number(left.discovery.listed));
  for (const group of groups) {
    for (const deploymentId of group.deploymentIds) {
      const deployment = deployments.get(deploymentId);
      const operation = deployment.operations.find(({ operationId }) => operationId === memberSlice(group, deployment).operationId);
      const contract = operation.effectiveBehaviorBindings.find(({ behaviorContractId }) => custom.has(behaviorContractId))?.behaviorContractId;
      const approved = operation.fidelityAdmission.degradationDecisions.some((decision) => decision.clientDialectId === clientDialect && decision.when.semanticFeatureId === 'operational.custom-tool');
      if (!deployment.enabled || cells.has(deploymentId) || contract === undefined || (contract !== NATIVE_CONTRACT && !approved)) continue;
      cells.set(deploymentId, { deploymentId, ...callTarget(deployment, operation), clientDialect, contract, native: contract === NATIVE_CONTRACT, ...(renumbers(operation) ? { renumbersCalls: true } : {}), limits: deployment.limits,
        groupId: group.groupId, alias: group.publicModelId });
    }
  }
  return [...cells.values()];
}

/** Whether the router gives a host's replayed calls the ids Kimi's template expects, instead of the ones it sent. */
const renumbers = (operation) => operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => behaviorContractId === 'behavior.chat.kimi-tool-call-ids.v1');

/** What makes two cells the same code path: the wire, the round trip and the transport. */
export const customToolWire = (cell) => [cell.dialect, cell.contract, cell.nativeTransport === undefined ? 'direct' : cell.providerId, ...(cell.renumbersCalls ? ['renumbered'] : [])].join(' ');

const textOf = (content) => typeof content === 'string' ? content : content.map((part) => part.text ?? part.document?.data?.output ?? part.document?.data ?? '').join('');
const json = (value) => typeof value === 'string' ? JSON.parse(value) : value;
/** A call as the provider sees it. `input` is the tool's text, whether the wire carries it natively or as a function's one argument. */
const functionCall = (id, name, args) => {
  const parsed = json(args);
  assert.deepEqual(Object.keys(parsed), ['input'], 'the function call must carry exactly the one string input');
  return { id, name, input: parsed.input };
};

// Each wire: the tools a request declares, the calls and results it replays, and the calls an answer makes.
const WIRES = {
  [CHAT]: {
    tools: (body) => body.tools.map((tool) => ({ name: tool.function.name, schema: tool.function.parameters })),
    replayed: ({ messages }) => ({
      calls: messages.flatMap(({ tool_calls: calls }) => calls ?? []).map((call) => functionCall(call.id, call.function.name, call.function.arguments)),
      results: messages.filter(({ role }) => role === 'tool').map((message) => ({ id: message.tool_call_id, output: textOf(message.content) })),
    }),
    calls: (events, streamed) => {
      const calls = [];
      for (const { choices } of events) {
        const message = streamed ? choices?.[0]?.delta : choices?.[0]?.message;
        for (const [offset, part] of (message?.tool_calls ?? []).entries()) {
          const call = calls[part.index ?? offset] ??= { id: undefined, name: '', args: '' };
          call.id ||= part.id;
          // A host may repeat the whole name on each delta.
          if (call.name === '') call.name = part.function?.name ?? '';
          call.args += part.function?.arguments ?? '';
        }
      }
      return calls.filter(Boolean).map(({ id, name, args }) => functionCall(id, name, args));
    },
  },
  [RESPONSES]: {
    tools: (body) => body.tools.map((tool) => ({ name: tool.name, ...(tool.type === 'custom' ? { custom: true } : { schema: tool.parameters }) })),
    replayed: ({ input }) => ({
      calls: input.filter(({ type }) => type === 'function_call' || type === 'custom_tool_call')
        .map((item) => item.type === 'custom_tool_call' ? { id: item.call_id, name: item.name, input: item.input } : functionCall(item.call_id, item.name, item.arguments)),
      results: input.filter(({ type }) => type === 'function_call_output' || type === 'custom_tool_call_output').map((item) => ({ id: item.call_id, output: textOf(item.output) })),
    }),
    calls: (events, streamed) => (streamed
      ? events.filter(({ type }) => type === 'response.output_item.done').map(({ item }) => item) : events[0].output)
      .filter(({ type }) => type === 'function_call' || type === 'custom_tool_call')
      .map((item) => item.type === 'custom_tool_call' ? { id: item.call_id, name: item.name, input: item.input } : functionCall(item.call_id, item.name, item.arguments)),
  },
  'anthropic.messages': {
    tools: (body) => body.tools.map((tool) => ({ name: tool.name, schema: tool.input_schema })),
    replayed: ({ messages }) => {
      const blocks = messages.flatMap(({ content }) => Array.isArray(content) ? content : []);
      return {
        calls: blocks.filter(({ type }) => type === 'tool_use').map((block) => functionCall(block.id, block.name, block.input)),
        results: blocks.filter(({ type }) => type === 'tool_result').map((block) => ({ id: block.tool_use_id, output: textOf(block.content) })),
      };
    },
    calls: (events, streamed) => {
      if (!streamed) return events[0].content.filter(({ type }) => type === 'tool_use').map((block) => functionCall(block.id, block.name, block.input));
      return events.filter(({ type, content_block: block }) => type === 'content_block_start' && block.type === 'tool_use').map(({ index, content_block: block }) => {
        const text = events.filter((event) => event.type === 'content_block_delta' && event.index === index).map(({ delta }) => delta.partial_json ?? '').join('');
        return functionCall(block.id, block.name, text === '' ? block.input : text);
      });
    },
  },
  'google.generate-content': {
    tools: (body) => body.tools.flatMap(({ functionDeclarations }) => functionDeclarations ?? []).map((tool) => ({ name: tool.name, schema: tool.parametersJsonSchema ?? tool.parameters })),
    replayed: ({ contents }) => {
      const parts = contents.flatMap((content) => content.parts);
      return {
        calls: parts.filter((part) => part.functionCall).map(({ functionCall: call }) => functionCall(call.id, call.name, call.args)),
        results: parts.filter((part) => part.functionResponse).map(({ functionResponse: result }) => ({ id: result.id, output: result.response.result ?? result.response.output })),
      };
    },
    calls: (events) => events.flatMap((event) => event.candidates?.[0]?.content?.parts ?? []).filter((part) => part.functionCall)
      .map(({ functionCall: call }) => functionCall(call.id, call.name, call.args)),
  },
  'cohere.chat': {
    tools: (body) => WIRES[CHAT].tools(body),
    replayed: (body) => WIRES[CHAT].replayed(body),
    calls: (events, streamed) => {
      if (!streamed) return (events[0].message.tool_calls ?? []).map((call) => functionCall(call.id, call.function.name, call.function.arguments));
      return events.filter(({ type }) => type === 'tool-call-start').map(({ index, delta: { message: { tool_calls: call } } }) => functionCall(call.id, call.function.name,
        (call.function.arguments ?? '') + events.filter((event) => event.type === 'tool-call-delta' && event.index === index).map(({ delta }) => delta.message.tool_calls.function.arguments).join('')));
    },
  },
  'bedrock.converse': {
    tools: (body) => body.toolConfig.tools.map(({ toolSpec }) => ({ name: toolSpec.name, schema: toolSpec.inputSchema.json })),
    replayed: ({ messages }) => {
      const blocks = messages.flatMap(({ content }) => content);
      return {
        calls: blocks.filter((block) => block.toolUse).map(({ toolUse }) => functionCall(toolUse.toolUseId, toolUse.name, toolUse.input)),
        results: blocks.filter((block) => block.toolResult).map(({ toolResult }) => ({ id: toolResult.toolUseId, output: textOf(toolResult.content) })),
      };
    },
    calls: (events, streamed) => {
      if (!streamed) return events[0].output.message.content.filter((block) => block.toolUse).map(({ toolUse }) => functionCall(toolUse.toolUseId, toolUse.name, toolUse.input));
      return events.filter((event) => event.contentBlockStart?.start?.toolUse).map(({ contentBlockStart: { contentBlockIndex: index, start: { toolUse } } }) => functionCall(toolUse.toolUseId, toolUse.name,
        events.filter((event) => event.contentBlockDelta?.contentBlockIndex === index).map((event) => event.contentBlockDelta.delta.toolUse.input).join('')));
    },
  },
};

// A caller sends back what it read; a typed SDK result spells absent fields as null.
const withoutNulls = (value) => Array.isArray(value) ? value.map(withoutNulls)
  : value === null || typeof value !== 'object' ? value
    : Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined).map(([key, entry]) => [key, withoutNulls(entry)]));

/** The assistant message a Chat caller appends, assembled from the deltas when it streamed. */
function assistantMessage(result, streamed) {
  if (!streamed) return withoutNulls(result.choices[0].message);
  const message = { role: 'assistant' };
  const calls = [];
  for (const event of result) {
    const { role: _role, tool_calls: parts, ...delta } = withoutNulls(event.choices?.[0]?.delta ?? {});
    for (const [key, value] of Object.entries(delta)) message[key] = typeof value === 'string' ? (message[key] ?? '') + value : Array.isArray(value) ? [...message[key] ?? [], ...value] : value;
    for (const part of parts ?? []) {
      assert.equal('function' in part, false, 'a custom tool call must not stream as a function');
      const call = calls[part.index] ??= { id: part.id, type: part.type, custom: { name: '', input: '' } };
      call.custom.name += part.custom?.name ?? '';
      call.custom.input += part.custom?.input ?? '';
    }
  }
  return { ...message, ...(calls.length === 0 ? {} : { tool_calls: calls }) };
}

// Each client API: how a caller declares the tool, asks for it, reads the call and answers it.
const CLIENTS = {
  [CHAT]: {
    operation: 'native.chat.completions',
    tool: { type: 'custom', custom: { name: TOOL_NAME, description: DESCRIPTION } },
    choice: { type: 'custom', custom: { name: TOOL_NAME } },
    body: (messages, limit, streamed) => ({ messages, max_completion_tokens: limit, ...(streamed ? { stream_options: { include_usage: true } } : {}) }),
    read: (result, streamed) => {
      const message = assistantMessage(result, streamed);
      return { history: [message], calls: (message.tool_calls ?? []).map((call) => ({ type: call.type, id: call.id, ...call.custom })) };
    },
    answer: (id, output) => ({ role: 'tool', tool_call_id: id, content: output }),
  },
  [RESPONSES]: {
    operation: 'native.responses',
    tool: { type: 'custom', name: TOOL_NAME, description: DESCRIPTION },
    choice: { type: 'custom', name: TOOL_NAME },
    body: (input, limit) => ({ input, store: false, max_output_tokens: limit }),
    read: (result, streamed) => {
      const { output } = withoutNulls(streamed ? result.find(({ type }) => type === 'response.completed').response : result);
      const calls = output.filter(({ type }) => /_call$/u.test(type)).map(({ type, call_id: id, name, input }) => ({ type: type.replace(/_tool_call$/u, ''), id, name, input }));
      if (streamed) {
        const deltas = result.filter(({ type }) => type === 'response.custom_tool_call_input.delta').map(({ delta }) => delta).join('');
        assert.equal(deltas, calls.map(({ input }) => input).join(''), 'the streamed input must add up to the call');
      }
      return { history: output, calls };
    },
    answer: (id, output) => ({ type: 'custom_tool_call_output', call_id: id, output }),
  },
};

/** A step that went wrong, with who it points at: the `provider` refused or failed, the `model` made no usable call, or the `translation` is at fault. */
export class CustomToolFailure extends Error {
  constructor(fault, message, details = {}) {
    super(message);
    Object.assign(this, { name: 'CustomToolFailure', fault, ...details });
  }
}

const translated = (body) => {
  try { return body(); }
  catch (error) { throw error instanceof CustomToolFailure ? error : new CustomToolFailure('translation', error.message); }
};

/** Keep one continuation owner across both calls, including consumers that open a Router per command. */
async function openSurface(surface, configuration, { environment, slot }) {
  if (surface === 'gateway') return openGateway(configuration);
  if (surface === 'typescript') return { consume: createConsumer({ ...configuration, calls: [] }), close: async () => {} };
  const ownerKey = randomUUID();
  let resume = false;
  return {
    consume: (command) => {
      const continuation = { ownerKey, resume };
      resume = true;
      return consume(surface, { ...command, continuation }, environment, { slot });
    },
    close: async () => {},
  };
}

/**
 * Run the round trip on one surface. `answers`, offline, gives the provider's
 * recorded answer to each turn. `forced` names the tool as the one to call; a
 * deployment that needs a stated tool choice always gets one. No turn starts
 * once `signal` aborts, and the gateway's current one stops. Returns what the
 * caller read.
 */
export async function runCustomTool({ surface, cell, authority, credentials, answers, timeoutMs = 120_000, transport, environment, slot, signal, ...run }) {
  const command = { authority: retainAuthorityClosure(authority, [cell.groupId]), credentials, providers: [cell.providerId], captureNativeResponse: true, timeoutMs,
    ...(transport === undefined ? {} : { transport }), ...(answers === undefined ? { live: true } : {}) };
  const opened = await openSurface(surface, command, { environment, slot });
  try {
    return await roundTrip({ ...run, signal, surface, cell, authority, credentials, send: (index, calls, headers) => opened.consume({ ...command, ...headers, calls,
      ...(surface === 'gateway' ? { signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) } : {}), ...(answers === undefined ? {} : { fixtures: answers[index] }) }) });
  } finally { await opened.close(); }
}

async function roundTrip({ surface, cell, authority, credentials, streamed, text, receipt, send, maxOutputTokens = 8192, forced = false, signal, onExchange = () => {} }) {
  const wire = WIRES[cell.dialect];
  const client = CLIENTS[cell.clientDialect];
  const fidelity = cell.native ? 'strict' : 'best_effort';
  const prompt = `Call ${TOOL_NAME} exactly once. Its input must be exactly this text, with nothing added:\n${text}`;
  const history = [{ role: 'user', content: prompt }];
  const turn = async (index, toolChoice, verify = () => {}) => {
    signal?.throwIfAborted();
    const call = { operation: `${client.operation}.${streamed ? 'stream' : 'create'}`,
      input: { model: cell.alias, ...client.body(history, outputLimit(cell, maxOutputTokens), streamed), tools: [client.tool], ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }) } };
    const output = surface === 'gateway' ? await send(index, [call], { nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } })
      : await send(index, [{ ...call, fidelity, observeFidelity: true }]);
    const dispatches = dispatchesOf(cell, output.requests ?? []);
    const request = dispatches.at(-1);
    const status = request?.nativeResponse?.status ?? request?.status;
    const sent = () => wire.calls(nativeFrames(request.nativeResponse, streamed), streamed);
    onExchange({ turn: index, request, dispatches, output });
    // Before any refusal counts as the provider's, each request must be the one this cell means to send.
    try {
      assertLiveDispatch(cell, output.requests ?? [], index === 0 ? 1 : followUpAttempts(authority, { ...cell, pin: cell }), streamed, credentials);
      assertRetriedInPlace(dispatches);
      for (const { body } of dispatches) {
        assertPromptSent(body, prompt);
        const declared = wire.tools(body);
        assert.equal(declared.length, 1);
        assert.equal(declared[0].name, TOOL_NAME);
        if (cell.native) assert.equal(declared[0].custom, true, 'a native custom tool must reach the provider as one');
        else {
          assert.deepEqual(Object.keys(declared[0].schema.properties), ['input']);
          assert.match(declared[0].schema.properties.input.type, /^string$/iu);
          assert.deepEqual(declared[0].schema.required, ['input']);
        }
        verify(body);
      }
    } catch (error) { throw new CustomToolFailure('translation', error.message, { dispatchMiss: true }); }
    if (!output.ok) {
      const answered = status >= 200 && status < 300;
      const raised = output.error?.providerError ?? output.error;
      let fault = 'provider';
      if (raised?.kind !== 'Network' && (request === undefined || answered) && providerSignal(cell.providerId, request, streamed, cell.upstreamModelId) === undefined) {
        fault = 'translation';
        // A call the model got wrong is not the router's to repair.
        if (index === 0 && answered) try { sent(); } catch { fault = 'model'; }
      }
      throw new CustomToolFailure(fault, `turn ${index + 1}: ${[output.error?.status ?? status, output.error?.message, output.error?.upstreamMessage].filter((part) => part !== undefined).join(' ')}`,
        { status, error: output.error, request });
    }
    return translated(() => {
      assert.ok(request !== undefined, 'a turn must reach the provider');
      const served = surface === 'gateway' ? output.servedDeployment : output.served.at(-1)?.deployment;
      assert.equal(served, cell.deploymentId, 'the pinned deployment must serve the turn');
      const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
      const codes = (report?.degradations ?? []).map(({ code }) => code);
      assert.equal(codes.some((code) => TRANSLATION_CODE.test(code)), !cell.native, 'only a translated custom tool is disclosed as one');
      return { sent, result: output.result[0], codes };
    });
  };

  const first = await turn(0, forced || cell.requiresExplicitToolChoice ? client.choice : undefined);
  let sent;
  try { sent = first.sent(); }
  catch (error) { throw new CustomToolFailure('model', `the provider's call is unusable: ${error.message}`); }
  if (sent.length !== 1 || sent[0].name !== TOOL_NAME) throw new CustomToolFailure('model', `the model made ${sent.length} calls instead of one to ${TOOL_NAME}`);
  const [provider] = sent;
  const read = translated(() => {
    const reading = client.read(first.result, streamed);
    assert.equal(reading.calls.length, 1, 'the caller must read the one call');
    const [call] = reading.calls;
    assert.equal(call.type, 'custom');
    assert.equal(call.name, TOOL_NAME);
    assert.equal(call.input, provider.input, 'the caller must read the input the provider sent');
    assert.ok(typeof call.id === 'string' && call.id !== '');
    // The SDKs and the gateway keep Gemini's calls and hand out ids of
    // their own; the next turn proves those reach Gemini as the ids it sent.
    if (provider.id !== undefined && !(cell.dialect === 'google.generate-content' && call.id.startsWith('tokedex_public_tool_'))) {
      assert.equal(call.id, provider.id, 'the caller must read the call id the provider sent');
    }
    return { ...reading, call };
  });
  history.push(...read.history, client.answer(read.call.id, `Stored. Receipt code: ${receipt}. Reply with the receipt code only.`));
  const second = await turn(1, cell.requiresExplicitToolChoice ? 'none' : undefined, (body) => {
    const { calls, results } = wire.replayed(body);
    // Where the provider sent no call id, the SDK's own may come back on the pair.
    assert.deepEqual(calls, [{ ...provider, id: cell.renumbersCalls ? `functions.${TOOL_NAME}:0` : provider.id ?? calls[0]?.id }], 'the call must return to the provider as it sent it');
    assert.equal(results.length, 1);
    assert.equal(results[0].id, calls[0].id, 'the result must answer that call');
    assert.ok(results[0].output.includes(receipt), 'the result must reach the provider');
  });
  return translated(() => {
    const reply = replyOutcome(cell.clientDialect, streamed, second.result);
    assert.equal(reply.terminals, 1, 'the reply must finish once');
    return { exactInput: provider.input === text, reply: reply.text, receiptRead: reply.text.includes(receipt), codes: second.codes };
  });
}
