// An agentic live cell: the harness drives a tool loop the way an agent does,
// one request per turn in the cell's client API format, running the model's
// `lookup` calls itself and sending the results back with everything the model
// returned (reasoning, signatures, tool calls), until the model answers. A pass
// means every turn went to the expected deployment, the model called `lookup`
// for every key, and each following request carried those calls and their
// results through to a normal end. The final reply may be empty. A model
// that answers early gets a reminder on the same host. A `handoff` cell pins
// each tool-calling turn to the next host, carrying the tool exchange and
// any signed thinking across providers.
// live-cell.mjs runs it.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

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
  const calls = [];
  const results = [];
  const call = (id, name, input) => calls.push({ id, name, input: argumentsOf(input) });
  const result = (id, payload) => results.push({ id, payload, precedingCalls: calls.length });
  // Read only the transcript. A code or even a call-shaped object in another
  // field cannot prove the result reached the model.
  for (const item of body.messages ?? body.input ?? body.contents ?? []) {
    if (item.role === 'assistant') {
      for (const tool of item.tool_calls ?? []) call(tool.id, tool.type === 'function' && tool.function?.name, tool.function?.arguments);
      for (const block of Array.isArray(item.content) ? item.content : []) {
        if (block.type === 'tool_use') call(block.id, block.name, block.input);
        if (block.toolUse) call(block.toolUse.toolUseId, block.toolUse.name, block.toolUse.input);
      }
    }
    if (item.role === 'tool') result(item.tool_call_id, item.content);
    if (item.role === 'user') {
      for (const block of Array.isArray(item.content) ? item.content : []) {
        if (block.type === 'tool_result') result(block.tool_use_id, block.is_error ? undefined : block.content);
        if (block.toolResult) result(block.toolResult.toolUseId, block.toolResult.status === 'error' ? undefined : block.toolResult.content);
      }
    }
    if (item.type === 'function_call') call(item.call_id, item.name, item.arguments);
    if (item.type === 'function_call_output') result(item.call_id, item.output);
    for (const { functionCall: fn, functionResponse: reply } of item.parts ?? []) {
      if (item.role === 'model' && fn) call(fn.id, fn.name, fn.args);
      if (item.role === 'user' && reply) result(reply.id, reply.name === 'lookup' ? reply.response?.result : undefined);
    }
  }
  return { calls, results };
}

/** Require the entire lookup declaration, including the required key. */
export function agentToolOffered(body, dialect) {
  const tools = dialect === 'bedrock.converse' ? body.toolConfig?.tools : body.tools;
  if (tools?.length !== 1) return false;
  const [item] = tools;
  let tool, schema;
  if (dialect === 'anthropic.messages') {
    tool = item;
    schema = tool.input_schema;
  } else if (dialect === 'google.generate-content') {
    if (item.functionDeclarations?.length !== 1) return false;
    [tool] = item.functionDeclarations;
    schema = tool.parametersJsonSchema ?? tool.parameters;
  } else if (dialect === 'bedrock.converse') {
    tool = item.toolSpec;
    schema = tool?.inputSchema?.json;
  } else {
    if (item.type !== 'function') return false;
    tool = dialect === 'openai.responses' ? item : item.function;
    schema = tool?.parameters;
  }
  return tool?.name === 'lookup' && tool.description === DESCRIPTION && isDeepStrictEqual(schema, PARAMETERS);
}

// Explicit Chat selection alternates between a named call and "none". Other
// requests leave the choice to the model and must not be silently forced.
export function agentChoiceMatches(body, requested) {
  if (requested !== undefined) return isDeepStrictEqual(body.tool_choice, requested);
  const choice = body.tool_choice ?? body.toolConfig?.functionCallingConfig ?? body.toolConfig?.toolChoice;
  return choice === undefined || choice === 'auto' || isDeepStrictEqual(choice, { type: 'auto' }) || isDeepStrictEqual(choice, { mode: 'AUTO' });
}

/** Accept only the exact tool response in its provider's text or document wrapper. */
function resultText(payload) {
  if (!Array.isArray(payload)) return payload;
  if (payload.length !== 1) return undefined;
  const [part] = payload;
  return part.text ?? part.document?.data ?? part.json?.result;
}

/**
 * Every result must follow and answer its original call. When the earlier
 * responses are available, compare against those too, so changing a call
 * and its paired result together cannot pass.
 */
export function agentDelivered(cell, values, body, keys = agentKeys(cell), history) {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch { return false; }
  }
  const { calls, results } = toolExchange(parsed);
  if (calls.length !== results.length || (history !== undefined && !isDeepStrictEqual(calls, history.flat()))) return false;
  const delivered = new Set();
  let expectedCalls = 0;
  let turn = 0;
  for (const [index, { id, payload, precedingCalls }] of results.entries()) {
    const call = calls[index];
    const key = call.input?.key;
    if (history !== undefined) {
      if (index === expectedCalls) expectedCalls += history[turn++].length;
      if (precedingCalls !== expectedCalls) return false;
    }
    if ((id == null && !parsed.contents) || precedingCalls <= index || id !== call.id
      || call.name !== 'lookup' || !Object.hasOwn(values, key)) return false;
    if (resultText(payload) !== toolResult(values, key)) return false;
    delivered.add(key);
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

// A missing or malformed reply must not look like a valid empty one. Check
// both sides before agentTurn reads optional fields or fills in defaults.
export function assertAgentReply(dialect, reply, { upstream = false } = {}) {
  const ids = new Set();
  const checkCall = (id, name, input) => {
    if (id != null || dialect !== 'google.generate-content') {
      assert.ok(typeof id === 'string' && id.trim() && !ids.has(id), 'expected a distinct ID for each tool call');
      ids.add(id);
    }
    if (typeof input === 'string' && dialect.startsWith('openai.')) {
      try { input = JSON.parse(input); } catch { assert.fail('expected JSON arguments in the tool call'); }
    }
    assert.ok(typeof name === 'string' && name && input && typeof input === 'object' && !Array.isArray(input),
      'expected a tool name and a JSON object for its arguments');
  };
  const checkText = (text) => assert.ok(typeof text === 'string', 'expected text in the agent reply');
  if (dialect === 'openai.chat-completions') {
    const choice = reply?.choices?.[0];
    const message = choice?.message;
    assert.ok(reply?.choices?.length === 1 && message?.role === 'assistant'
      && (Object.hasOwn(message, 'content') || message.tool_calls?.length), 'expected a complete assistant message');
    for (const call of message.tool_calls ?? []) {
      assert.ok(call.type === 'function', 'expected a function call');
      checkCall(call.id, call.function?.name, call.function?.arguments);
    }
  } else if (dialect === 'anthropic.messages') {
    assert.ok(reply?.role === 'assistant' && Array.isArray(reply.content), 'expected assistant message content');
    for (const block of reply.content) {
      if (block.type === 'tool_use') checkCall(block.id, block.name, block.input);
      else if (block.type === 'text') checkText(block.text);
      else assert.ok(['thinking', 'redacted_thinking'].includes(block.type), 'unexpected agent message block');
    }
  } else if (dialect === 'openai.responses') {
    assert.ok(Array.isArray(reply?.output), 'expected response output');
    for (const item of reply.output) {
      if (item.type === 'function_call') checkCall(item.call_id, item.name, item.arguments);
      else if (item.type === 'message') {
        for (const part of item.content) {
          if (part.type === 'output_text') checkText(part.text);
          else assert.ok(part.type === 'refusal', 'unexpected response content');
        }
      } else assert.ok(item.type === 'reasoning', 'unexpected agent response item');
    }
  } else {
    const candidate = reply?.candidates?.[0];
    assert.ok(Array.isArray(reply?.candidates) && reply.candidates.length === 1
      && typeof candidate?.finishReason === 'string' && candidate.finishReason.trim(), 'expected one terminal candidate');
    // Gemini can omit an empty content message or its repeated parts. The public
    // response still carries a parts array. Compare stop and usage on both sides.
    const content = candidate.content;
    if (upstream && (content === undefined || (content !== null && typeof content === 'object' && !Array.isArray(content)
      && Object.keys(content).every((key) => key === 'role' && content.role === 'model')))) return;
    assert.ok(Array.isArray(content?.parts), 'expected a candidate with content');
    for (const part of content.parts) {
      if (part.functionCall) checkCall(part.functionCall.id, part.functionCall.name, part.functionCall.args);
      else checkText(part.text);
    }
  }
}

/** Only a normal end can complete a tool loop, with or without prose. */
export function agentAnswered(dialect, reply) {
  if (dialect === 'openai.chat-completions') return reply.choices[0].finish_reason === 'stop' && !reply.choices[0].message.refusal;
  if (dialect === 'anthropic.messages') return ['end_turn', 'stop_sequence'].includes(reply.stop_reason);
  if (dialect === 'openai.responses') return reply.status === 'completed' && !reply.output.some((item) => item.content?.some((part) => part.type === 'refusal'));
  return reply.candidates[0].finishReason === 'STOP';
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

/** A reminder stays in the conversation, so keep the later hosts' lookups in it. */
export function agentReminder(dialect, key, later) {
  const text = `Call the lookup tool for the key "${key}" now` + (later.length
    ? `. Then continue with ${later.join(', ')}, one lookup per turn. Reply only after all lookups.`
    : ', before you answer.');
  return dialect === 'google.generate-content' ? { role: 'user', parts: [{ text }] } : { role: 'user', content: text };
}

/** The cell a turn is served by: a handoff's n-th host (its last for any later hop), else the cell itself. */
export const turnCell = (cell, hop) => cell.scenario === 'handoff' ? cell.hops[Math.min(hop, cell.hops.length - 1)] : cell;

/** Whether a host's catalogue bindings admit replaying signed thinking. */
export const admitsSignedThinking = (cell) => cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('signed-reasoning-state'));

/**
 * Recorded provider answers for replay, in each turn's deployment's own
 * dialect: the tool calls a model makes for this scenario, then its answer.
 * A handoff's turns before the last carry signed thinking.
 */
export function agentFixtures(cell, answer = 'The lookups are complete.') {
  const keys = agentKeys(cell);
  const turns = cell.scenario === 'handoff' || cell.requiresExplicitToolChoice ? [...keys.map((key) => [key]), []] : [['alpha', 'beta'], []];
  return turns.map((keys, index) => providerTurn(turnCell(cell, index), keys, keys.length === 0 ? answer : '',
    cell.scenario === 'handoff' && keys.length > 0 ? { signature: `fixture-signature-${index}` } : undefined, index));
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
