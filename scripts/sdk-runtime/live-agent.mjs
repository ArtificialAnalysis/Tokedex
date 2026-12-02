// An agentic live cell: the harness drives a tool loop the way an agent does,
// one request per turn in the cell's client API format, running the model's
// `lookup` calls itself and sending the results back with everything the model
// returned (reasoning, signatures, tool calls), until the model answers. A pass
// means every turn went to the expected deployment, the model called `lookup`
// for both keys and its answer carries both values, which only the tool results
// held. A `handoff` cell pins turn n to its n-th host, so each host continues a
// conversation another host's signed thinking began. live-cell.mjs runs it.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

export const AGENT_KEYS = Object.freeze(['alpha', 'beta']);
const HANDOFF_KEYS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon']);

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

/** At most this many model turns: every lookup, in one turn or one each, then the answer, with one spare. */
export const agentMaxTurns = (cell) => agentKeys(cell).length + 2;

const DESCRIPTION = 'Look up the value stored under a key.';
const PARAMETERS = { type: 'object', properties: { key: { type: 'string', description: 'The key to look up.' } }, required: ['key'] };

/**
 * The task. A handoff asks for arithmetic on the values too, so each turn has
 * something to think about. Providers refuse some phrasings of a handoff
 * outright, with an empty refusal stop, and not the same ones: Bedrock on Opus
 * 5.5 refuses the second below and the Anthropic API on Opus 5 the first. So
 * each attempt takes the next phrasing, and a refused one is retried in the
 * other.
 */
export function agentPrompt(cell, attempt = 0) {
  if (cell.scenario === 'handoff') {
    // Adaptive thinking skips a trivial tool call; arithmetic first makes the opening turn think.
    const keys = agentKeys(cell);
    const [first, ...rest] = keys;
    const two = keys.length === 2;
    // In words: Bedrock refuses the digit form on Opus 5.5 ("the 3 codes").
    const count = ['two', 'three', 'four'][keys.length - 2];
    const codes = `the ${count} codes joined by ${two ? 'a hyphen' : 'hyphens'}`;
    if (attempt % 2 === 0) {
      return `What is 4817 × 2963? After that, call the lookup tool for the key "${first}"`
        + rest.map((key, index) => index === 0 ? `, and once you have its result call it for the key "${key}"` : `, and once you have that result call it for the key "${key}"`).join('') + '. '
        + `Each value is a code followed by a number. Finally reply with three lines: ${codes}, `
        + `the product of the ${count} numbers the tool returned, and 4817 × 2963.`;
    }
    return `First work out 4817 × 2963. Then use the lookup tool to read the value stored under the key "${first}"`
      + rest.map((key, index) => index === 0 ? `, and after you have it, read the value under the key "${key}"` : `, and after that the value under the key "${key}"`).join('') + '. '
      + `Each value is a code followed by a number. Reply with three lines: ${codes}, the product of the ${count} numbers, and 4817 × 2963.`;
  }
  return 'Call the lookup tool for the key "alpha" and for the key "beta" (both at once or one after the other). '
    + 'Then reply with the two values joined by a hyphen, and nothing else.';
}

/** The values the tool returns this attempt: fresh each live attempt, fixed by the seed in replay. */
export function agentValues(seed) {
  const bytes = seed === undefined ? randomBytes(32) : createHash('sha256').update(seed).digest();
  const code = (index) => bytes.subarray(index * 2, index * 2 + 2).toString('hex').toUpperCase();
  // A handoff over more hosts reads the later keys; alpha and beta stay as they always were.
  return Object.fromEntries(HANDOFF_KEYS.map((key, index) => [key, { code: `${key[0].toUpperCase()}${code(index)}`, number: [17, 23, 29, 31, 37][index] + (bytes[index] % 50) }]));
}
const toolResult = (values, key) => `${values[key].code} ${values[key].number}`;

/** Whether the final answer carries what only the tool results held. */
export function agentAnswered(cell, values, text) {
  const keys = agentKeys(cell);
  if (!keys.every((key) => text.includes(values[key].code))) return false;
  if (cell.scenario !== 'handoff') return true;
  return text.replaceAll(/[,\s]/gu, '').includes(String(keys.reduce((product, key) => product * values[key].number, 1)));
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
      // A handoff needs signed thinking to hand off: adaptive thinking at high effort.
      ...(cell.scenario === 'handoff' ? { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } } : {}) };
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

/**
 * Read one turn: the tool calls the model made, its text, whether it carried
 * signed reasoning, and the transcript entries that send everything back.
 * `respond` answers a call (`{ text, error }`); by default the lookup itself.
 */
export function agentTurn(dialect, result, values, respond = (call) => lookup(values, call)) {
  const answer = (call) => respond(call);
  switch (dialect) {
    case 'openai.chat-completions': {
      const message = result?.choices?.[0]?.message ?? {};
      const calls = (message.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function?.name, input: argumentsOf(call.function?.arguments) }));
      return { calls, text: typeof message.content === 'string' ? message.content : '', signed: false,
        append: calls.length === 0 ? [] : [stripNulls(message), ...calls.map((call) => ({ role: 'tool', tool_call_id: call.id, content: answer(call).text }))] };
    }
    case 'anthropic.messages': {
      const content = result?.content ?? [];
      const calls = content.filter((block) => block.type === 'tool_use').map((block) => ({ id: block.id, name: block.name, input: block.input ?? {} }));
      return { calls, text: content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
        signed: content.some((block) => (block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '') || block.type === 'redacted_thinking'),
        append: calls.length === 0 ? [] : [{ role: 'assistant', content: content.map(stripNulls) },
          { role: 'user', content: calls.map((call) => { const { text, error } = answer(call); return { type: 'tool_result', tool_use_id: call.id, content: text, ...(error ? { is_error: true } : {}) }; }) }] };
    }
    case 'openai.responses': {
      const output = result?.output ?? [];
      const calls = output.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id, name: item.name, input: argumentsOf(item.arguments) }));
      const text = output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text).join('');
      return { calls, text, signed: output.some((item) => item.type === 'reasoning' && typeof item.encrypted_content === 'string'),
        append: calls.length === 0 ? [] : [...output.map(stripNulls), ...calls.map((call) => ({ type: 'function_call_output', call_id: call.id, output: answer(call).text }))] };
    }
    case 'google.generate-content': {
      const parts = result?.candidates?.[0]?.content?.parts ?? [];
      const calls = parts.filter((part) => part.functionCall).map((part) => ({ id: part.functionCall.id, name: part.functionCall.name, input: part.functionCall.args ?? {} }));
      return { calls, text: parts.filter((part) => !part.thought && typeof part.text === 'string').map((part) => part.text).join(''),
        signed: parts.some((part) => typeof part.thoughtSignature === 'string'),
        append: calls.length === 0 ? [] : [{ role: 'model', parts: parts.map(stripNulls) },
          { role: 'user', parts: calls.map((call) => { const { text, error } = answer(call); return { functionResponse: { ...(call.id === undefined ? {} : { id: call.id }), name: call.name, response: error ? { error: text } : { result: text } } }; }) }] };
    }
    default: throw new Error(`no agent loop for ${dialect}`);
  }
}

/**
 * Check one turn's tool calls, and for a handoff that a turn before the last
 * calls the tool, so the next host continues the conversation.
 */
export function checkAgentTurn(cell, turn, index, called) {
  for (const call of turn.calls) {
    assert.equal(call.name, 'lookup', `turn ${index + 1} called an unknown tool`);
    assert.ok(agentKeys(cell).includes(call.input?.key), `turn ${index + 1} looked up an unknown key ${JSON.stringify(call.input?.key)}`);
    called.add(call.input.key);
  }
  if (cell.scenario === 'handoff' && index < cell.hops.length - 1) {
    assert.ok(turn.calls.length > 0, `handoff turn ${index + 1} must call the tool, so the next host continues the conversation`);
  }
}

/** The cell a turn is served by: a handoff's n-th host (its last for any later turn), else the cell itself. */
export const turnCell = (cell, index) => cell.scenario === 'handoff' ? cell.hops[Math.min(index, cell.hops.length - 1)] : cell;

/**
 * Recorded provider answers for replay, in each turn's deployment's own
 * dialect: the tool calls a model makes for this scenario, then its answer.
 * A handoff's turns before the last carry signed thinking.
 */
export function agentFixtures(cell, values) {
  const keys = agentKeys(cell);
  const answer = cell.scenario === 'handoff'
    ? `${keys.map((key) => values[key].code).join('-')}\n${keys.reduce((product, key) => product * values[key].number, 1)}\n${4817 * 2963}`
    : `${values.alpha.code}-${values.beta.code}`;
  const turns = cell.scenario === 'handoff' ? [...keys.map((key) => [key]), []] : [['alpha', 'beta'], []];
  return turns.map((keys, index) => providerTurn(turnCell(cell, index), keys, keys.length === 0 ? answer : '', cell.scenario === 'handoff' && keys.length > 0, index));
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
        ...(thinking ? [{ type: 'thinking', thinking: 'Look up the next key.', signature: `fixture-signature-${turn}` }] : []),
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
