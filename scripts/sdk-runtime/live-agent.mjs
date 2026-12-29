// An agentic live cell: the harness drives a tool loop the way an agent does,
// one request per turn in the cell's client API format, running the model's
// `lookup` calls itself and sending the results back with everything the model
// returned (reasoning, signatures, tool calls), until the model answers. A pass
// means every turn went to the expected deployment, the model called `lookup`
// for both keys, the request the router sent for its last turn carried every
// code the tool returned, and the model answered with text; what it said is not
// judged. A model that answers before it has looked up every key is reminded to,
// on the same host. A `handoff` cell pins each tool-calling turn to the next
// host, carrying the tool exchange and any signed thinking across providers.
// live-cell.mjs runs it.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

export const AGENT_KEYS = Object.freeze(['alpha', 'beta']);
/** The reasoning a handoff asks every host for, so each hands on signed thinking. */
export const HANDOFF_REASONING = Object.freeze({ mode: 'adaptive', effort: 'high' });
const HANDOFF_KEYS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta']);

/**
 * The keys a cell's model looks up. A handoff looks them up one per turn and
 * every host but the last must call the tool, so it takes one key per host
 * after the first, and never fewer than two.
 */
export function agentKeys(cell) {
  if (cell.scenario !== 'handoff') return AGENT_KEYS;
  const count = Math.max(AGENT_KEYS.length, (cell.hops?.length ?? 0) - 1);
  assert.ok(count <= HANDOFF_KEYS.length, `a handoff over ${cell.hops?.length ?? 0} hosts needs more lookup keys`);
  return HANDOFF_KEYS.slice(0, count);
}

/** Times one attempt asks a model again on the same host: after a refusal, or an answer before it looked up every key. */
export const AGENT_REMINDERS = 2;

/** At most this many model turns: every lookup, in one turn or one each, the reminders, then the answer, with one spare. */
export const agentMaxTurns = (cell) => agentKeys(cell).length + AGENT_REMINDERS + 2;

const DESCRIPTION = 'Look up the value stored under a key.';
const PARAMETERS = { type: 'object', properties: { key: { type: 'string', description: 'The key to look up.' } }, required: ['key'] };

/** Exercise tool results and, on handoffs, the next host's continuation. */
export function agentPrompt(cell) {
  if (cell.requiresExplicitToolChoice && cell.dialect === 'openai.chat-completions') return explicitLookupPrompt(agentKeys(cell)[0]);
  return `Use the lookup tool for these keys${cell.scenario === 'handoff' ? ', one per turn in order' : ''}: ${agentKeys(cell).join(', ')}. After the lookups, reply briefly.`;
}

// Plain words keep the lookup payload recognizable in each provider's tool-result format.
const CODE_WORDS = Object.freeze({
  alpha: ['Apricot', 'Aspen', 'Acorn', 'Almond', 'Avocado', 'Anchor', 'Apple', 'Azalea'],
  beta: ['Birch', 'Basil', 'Bramble', 'Biscuit', 'Bluebell', 'Butter', 'Beacon', 'Berry'],
  gamma: ['Garnet', 'Ginger', 'Grape', 'Guava', 'Gecko', 'Glacier', 'Granite', 'Gull'],
  delta: ['Daisy', 'Dune', 'Dahlia', 'Dolphin', 'Damson', 'Dove', 'Driftwood', 'Dandelion'],
  epsilon: ['Elm', 'Ember', 'Emerald', 'Eagle', 'Echo', 'Elder', 'Egret', 'Evergreen'],
  zeta: ['Zebra', 'Zinnia', 'Zircon', 'Zephyr', 'Zucchini', 'Zinc', 'Zenith', 'Zither'],
  eta: ['Hazel', 'Holly', 'Heather', 'Harbor', 'Hickory', 'Honey', 'Hawthorn', 'Hyacinth'],
});
const CODE_ANIMALS = Object.freeze(['Heron', 'Otter', 'Falcon', 'Lynx', 'Badger', 'Finch', 'Marten', 'Panda', 'Robin', 'Seal', 'Tiger', 'Wren', 'Koala', 'Moose', 'Raven', 'Swan']);

/** The values the tool returns this attempt: fresh each live attempt, fixed by the seed in replay. */
export function agentValues(seed) {
  const bytes = seed === undefined ? randomBytes(32) : createHash('sha256').update(seed).digest();
  const code = (key, index) => `${CODE_WORDS[key][bytes[8 + index] % 8]}${CODE_ANIMALS[bytes[16 + index] % 16]}`;
  // A handoff over more hosts reads the later keys; alpha and beta stay as they always were.
  return Object.fromEntries(HANDOFF_KEYS.map((key, index) => [key, { code: code(key, index), number: [17, 23, 29, 31, 37, 41, 43][index] + (bytes[index] % 50) }]));
}
const toolResult = (values, key) => `${values[key].code} ${values[key].number}`;

/**
 * The tool calls and tool results in a provider request, in each wire format
 * the catalogue sends: Chat Completions and Cohere, Messages, Responses,
 * generateContent and Converse. A result names its call by id; Gemini's
 * may name it only by the function.
 */
function toolExchange(body) {
  const calls = new Map();
  const remember = (id, input) => {
    const key = argumentsOf(input)?.key;
    if (typeof id === 'string' && typeof key === 'string') calls.set(id, [...calls.get(id) ?? [], key]);
  };
  const results = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node === null || typeof node !== 'object') return;
    for (const call of Array.isArray(node.tool_calls) ? node.tool_calls : []) remember(call.id, call.function?.arguments);
    if (node.type === 'tool_use') remember(node.id, node.input);
    if (node.type === 'function_call') remember(node.call_id, node.arguments);
    if (node.functionCall) remember(node.functionCall.id ?? `function:${node.functionCall.name}`, node.functionCall.args);
    if (node.toolUse) remember(node.toolUse.toolUseId, node.toolUse.input);
    if (node.role === 'tool' && typeof node.tool_call_id === 'string') results.push({ id: node.tool_call_id, payload: node.content });
    else if (node.type === 'tool_result' && typeof node.tool_use_id === 'string') results.push({ id: node.tool_use_id, payload: node.content });
    else if (node.type === 'function_call_output' && typeof node.call_id === 'string') results.push({ id: node.call_id, payload: node.output });
    else if (typeof node.functionResponse?.name === 'string') results.push({ id: node.functionResponse.id ?? `function:${node.functionResponse.name}`, payload: node.functionResponse.response });
    else if (typeof node.toolResult?.toolUseId === 'string') results.push({ id: node.toolResult.toolUseId, payload: node.toolResult.content });
    Object.values(node).forEach(visit);
  };
  visit(body);
  return { calls, results };
}

/** Whether a provider request declares the lookup tool and its key parameter, in each wire format above. */
export function agentToolOffered(body) {
  const declared = (body.tools ?? body.toolConfig?.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? [tool.toolSpec ?? tool.function ?? tool]);
  return declared.some((tool) => tool.name === 'lookup'
    && (tool.input_schema ?? tool.inputSchema?.json ?? tool.parametersJsonSchema ?? tool.parameters)?.properties?.key?.type?.toLowerCase() === 'string');
}

/**
 * Whether the request the router sent the provider carries every code the tool
 * returned in a tool result that answers a call in the same request: proof the
 * tool results reached it. A code anywhere else, such as an earlier answer that
 * repeats it, is not evidence of delivery.
 */
export function agentDelivered(cell, values, body, keys = agentKeys(cell)) {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch { return false; }
  }
  const { calls, results } = toolExchange(parsed);
  const delivered = new Set();
  for (const { id, payload } of results) {
    const key = calls.get(id)?.shift();
    if (key !== undefined && Object.hasOwn(values, key) && JSON.stringify(payload ?? null).includes(toolResult(values, key))) delivered.add(key);
  }
  return [...keys].every((key) => delivered.has(key));
}

/** The opening transcript in a client API format. */
export function agentTranscript(dialect, prompt) {
  if (dialect === 'google.generate-content') return [{ role: 'user', parts: [{ text: prompt }] }];
  return [{ role: 'user', content: prompt }];
}

/**
 * One turn's request: the whole transcript so far and the lookup tool.
 * `forceTool` names the tool the model must call this turn.
 */
export function agentRequest(cell, dialect, transcript, maxOutputTokens, { forceTool = false } = {}) {
  const model = cell.alias;
  switch (dialect) {
    case 'openai.chat-completions': return { model, messages: transcript, max_completion_tokens: maxOutputTokens,
      tools: [{ type: 'function', function: { name: 'lookup', description: DESCRIPTION, parameters: PARAMETERS } }],
      ...(forceTool ? { tool_choice: { type: 'function', function: { name: 'lookup' } } } : {}) };
    case 'anthropic.messages': return { model, messages: transcript, max_tokens: maxOutputTokens,
      tools: [{ name: 'lookup', description: DESCRIPTION, input_schema: PARAMETERS }],
      ...(forceTool ? { tool_choice: { type: 'tool', name: 'lookup' } } : {}),
      // Adaptive thinking lets the model decide which turns need thinking.
      ...(cell.scenario === 'handoff' ? { thinking: { type: HANDOFF_REASONING.mode }, output_config: { effort: HANDOFF_REASONING.effort } } : {}) };
    case 'openai.responses': return { model, input: transcript, store: false, max_output_tokens: maxOutputTokens,
      tools: [{ type: 'function', name: 'lookup', description: DESCRIPTION, parameters: PARAMETERS }],
      ...(forceTool ? { tool_choice: { type: 'function', name: 'lookup' } } : {}) };
    case 'google.generate-content': return { model, contents: transcript, generationConfig: { maxOutputTokens },
      tools: [{ functionDeclarations: [{ name: 'lookup', description: DESCRIPTION, parameters: PARAMETERS }] }],
      ...(forceTool ? { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] } } } : {}) };
    default: throw new Error(`no agent loop for ${dialect}`);
  }
}

const argumentsOf = (text) => {
  try { return typeof text === 'string' ? JSON.parse(text) : text ?? {}; } catch { return { unparsable: String(text) }; }
};

// A caller sends back what it read; an SDK's typed result spells absent fields as null.
function stripNulls(value) {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined).map(([key, item]) => [key, stripNulls(item)]));
}

function lookup(values, call) {
  const key = call.input?.key;
  return { text: Object.hasOwn(values, key) ? toolResult(values, key) : `no value is stored under ${JSON.stringify(key)}`, error: false };
}

// Mistral can return a list of chunks where the caller receives a string.
// Compare the same visible text in tool turns, ordinary replies and deltas.
export function chatContent(content) {
  if (!Array.isArray(content)) {
    assert.ok(content == null || typeof content === 'string', 'expected chat text');
    return { text: content ?? '', reasoning: '' };
  }
  let text = '', reasoning = '';
  for (const part of content) {
    if (part.type === 'thinking') {
      for (const fragment of part.thinking) {
        assert.equal(fragment.type, 'text');
        assert.equal(typeof fragment.text, 'string');
        reasoning += fragment.text;
      }
    } else {
      assert.equal(part.type, 'text');
      assert.equal(typeof part.text, 'string');
      text += part.text;
    }
  }
  return { text, reasoning };
}

/**
 * Read one turn: the tool calls the model made, its text, whether it carried
 * signed reasoning, the transcript entries that send everything back, and
 * `reply`, the model's turn alone, for a transcript that goes on without a call.
 * `respond` answers a call (`{ text, error }`); by default the lookup itself.
 */
export function agentTurn(dialect, result, values, respond = (call) => lookup(values, call)) {
  const answer = (call) => respond(call);
  switch (dialect) {
    case 'openai.chat-completions': {
      const message = result?.choices?.[0]?.message ?? {};
      const calls = (message.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function?.name, input: argumentsOf(call.function?.arguments) }));
      return { calls, text: chatContent(message.content).text, signed: false, reply: [stripNulls(message)],
        append: calls.length === 0 ? [] : [stripNulls(message), ...calls.map((call) => ({ role: 'tool', tool_call_id: call.id, content: answer(call).text }))] };
    }
    case 'anthropic.messages': {
      const content = result?.content ?? [];
      const calls = content.filter((block) => block.type === 'tool_use').map((block) => ({ id: block.id, name: block.name, input: block.input ?? {} }));
      return { calls, text: content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
        signed: content.some((block) => (block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '') || block.type === 'redacted_thinking'),
        reply: [{ role: 'assistant', content: content.map(stripNulls) }],
        append: calls.length === 0 ? [] : [{ role: 'assistant', content: content.map(stripNulls) },
          { role: 'user', content: calls.map((call) => { const { text, error } = answer(call); return { type: 'tool_result', tool_use_id: call.id, content: text, ...(error ? { is_error: true } : {}) }; }) }] };
    }
    case 'openai.responses': {
      const output = result?.output ?? [];
      const calls = output.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id, name: item.name, input: argumentsOf(item.arguments) }));
      const text = output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text).join('');
      return { calls, text, signed: output.some((item) => item.type === 'reasoning' && typeof item.encrypted_content === 'string'), reply: output.map(stripNulls),
        append: calls.length === 0 ? [] : [...output.map(stripNulls), ...calls.map((call) => ({ type: 'function_call_output', call_id: call.id, output: answer(call).text }))] };
    }
    case 'google.generate-content': {
      const parts = result?.candidates?.[0]?.content?.parts ?? [];
      const calls = parts.filter((part) => part.functionCall).map((part) => ({ id: part.functionCall.id, name: part.functionCall.name, input: part.functionCall.args ?? {} }));
      return { calls, text: parts.filter((part) => !part.thought && typeof part.text === 'string').map((part) => part.text).join(''),
        signed: parts.some((part) => typeof part.thoughtSignature === 'string'),
        reply: [{ role: 'model', parts: parts.map(stripNulls) }],
        append: calls.length === 0 ? [] : [{ role: 'model', parts: parts.map(stripNulls) },
          { role: 'user', parts: calls.map((call) => { const { text, error } = answer(call); return { functionResponse: { ...(call.id === undefined ? {} : { id: call.id }), name: call.name, response: error ? { error: text } : { result: text } } }; }) }] };
    }
    default: throw new Error(`no agent loop for ${dialect}`);
  }
}

/**
 * The key to remind a model of when it answered without calling the tool, or
 * undefined when it may answer: it has looked up every key and, in a handoff,
 * reached the last host. A handoff host before the last that has nothing left
 * to look up is reminded of the first key, so the next host still continues.
 */
export function agentReminderKey(cell, hop, called) {
  const missing = agentKeys(cell).find((key) => !called.has(key));
  if (missing !== undefined) return missing;
  return cell.scenario === 'handoff' && hop < cell.hops.length - 1 ? agentKeys(cell)[0] : undefined;
}

/** Ask for one schema-valid call at a time on deployments that require a named tool. */
export function explicitLookupPrompt(key) {
  return key === undefined ? 'Reply briefly using the lookup results.' : `Call lookup with exactly ${JSON.stringify({ key })}.`;
}

/** The user turn that reminds the model to call the tool for `key`. */
export function agentReminder(dialect, key) {
  const text = `Call the lookup tool for the key "${key}" now, before you answer.`;
  return dialect === 'google.generate-content' ? { role: 'user', parts: [{ text }] } : { role: 'user', content: text };
}

/** The cell a turn is served by: a handoff's n-th host (its last for any later hop), else the cell itself. */
export const turnCell = (cell, hop) => cell.scenario === 'handoff' ? cell.hops[Math.min(hop, cell.hops.length - 1)] : cell;

/** Whether a host's catalogue bindings admit replaying signed thinking. */
export const admitsSignedThinking = (cell) => cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('signed-reasoning-state'));

/**
 * Recorded provider answers for replay, in each turn's deployment's own
 * dialect: the tool calls a model makes for this scenario, then its answer.
 * A handoff's turns before the last carry thinking, signed unless a later host
 * does not admit signed thinking: that host refuses it, so only a conversation
 * whose earlier hosts leave thinking unsigned reaches it.
 */
export function agentFixtures(cell, answer = 'The lookups are complete.') {
  const keys = agentKeys(cell);
  const turns = cell.scenario === 'handoff' || cell.requiresExplicitToolChoice ? [...keys.map((key) => [key]), []] : [['alpha', 'beta'], []];
  // The last host serves every turn from its own on, so it receives its own thinking too.
  const signsAt = (turn) => turns.every((_, later) => later <= turn || admitsSignedThinking(turnCell(cell, later)));
  return turns.map((keys, index) => providerTurn(turnCell(cell, index), keys, keys.length === 0 ? answer : '',
    cell.scenario === 'handoff' && keys.length > 0 ? { signature: signsAt(index) ? `fixture-signature-${index}` : '' } : undefined, index));
}

function providerTurn(cell, keys, text, thinking, turn) {
  const model = cell.upstreamModelId;
  switch (cell.dialect) {
    case 'openai.chat-completions': return { json: { id: `chat-fixture-${turn}`, object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: keys.length === 0 ? text : null,
        ...(keys.length === 0 ? {} : { tool_calls: keys.map((key, index) => ({ id: `call_${turn}_${index}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ key }) } })) }) },
      finish_reason: keys.length === 0 ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } } };
    case 'anthropic.messages': {
      const content = [
        ...(thinking ? [{ type: 'thinking', thinking: 'Look up the next key.', ...thinking }] : []),
        ...(keys.length === 0 ? [{ type: 'text', text }] : keys.map((key, index) => ({ type: 'tool_use', id: `toolu_fixture_${turn}_${index}`, name: 'lookup', input: { key } }))),
      ];
      return { json: { id: `msg_fixture_${turn}`, type: 'message', role: 'assistant', model, content, stop_reason: keys.length === 0 ? 'end_turn' : 'tool_use', stop_sequence: null,
        usage: { input_tokens: 40, output_tokens: 12 } } };
    }
    case 'openai.responses': return { json: { object: 'response', id: `resp_fixture_${turn}`, created_at: 1, model, status: 'completed',
      output: keys.length === 0
        ? [{ type: 'message', id: `msg_fixture_${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }]
        : keys.map((key, index) => ({ type: 'function_call', id: `fc_fixture_${turn}_${index}`, call_id: `call_${turn}_${index}`, name: 'lookup', arguments: JSON.stringify({ key }), status: 'completed' })),
      usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 } } };
    case 'google.generate-content': return { json: { responseId: `google-fixture-${turn}`, modelVersion: model,
      // Gemini ids its calls, and signs the first of a turn.
      candidates: [{ index: 0, content: { role: 'model', parts: keys.length === 0 ? [{ text }] : keys.map((key, index) => ({ functionCall: { id: `call_${turn}_${index}`, name: 'lookup', args: { key } },
        ...(index === 0 ? { thoughtSignature: Buffer.from(`fixture-thought-signature-${turn}`).toString('base64') } : {}) })) }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, totalTokenCount: 52 } } };
    default: throw new Error(`no agent fixture for ${cell.dialect}`);
  }
}
