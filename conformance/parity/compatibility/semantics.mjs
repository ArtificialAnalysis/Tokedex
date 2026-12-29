// Handwritten native-wire expectations. These are intentionally independent
// of the codecs that encode the gateway and embedded SDK requests.
import { isDeepStrictEqual } from 'node:util';

function check(condition, reason) {
  if (!condition) throw Object.assign(Error(reason), { status: 'fail' });
}

function instructions(body) {
  const text = (part) =>
    typeof part === 'string' ? [part] : Array.isArray(part) ? part.flatMap(text) : part?.text ? [part.text] : [];
  const items = [...(body.messages ?? []), ...(Array.isArray(body.input) ? body.input : [])];
  return [
    ...text(body.instructions),
    ...text(body.system),
    ...text(body.systemInstruction?.parts),
    ...items.filter((x) => ['system', 'developer'].includes(x.role)).flatMap((x) => text(x.content)),
  ];
}

export function verifyInstructions(client, native) {
  const required = instructions(client);
  const projection = JSON.stringify([
    native.instructions,
    native.input,
    native.system,
    native.systemInstruction,
    native.messages,
    native.contents,
  ]);
  for (const line of required)
    check(projection.includes(JSON.stringify(line).slice(1, -1)), 'Lost agent instruction');
  return required.length;
}

export function verifyMedium(body, group, evidence, operation) {
  const approved = (suffix) =>
    evidence.applied === 'best_effort' &&
    operation.fidelityAdmission.degradationDecisions.some(
      ({ clientDialectId, resultContract: { reportCode } }) =>
        clientDialectId === group.clientDialectId &&
        reportCode.endsWith('.' + suffix) &&
        evidence.disclosures?.includes(reportCode),
    );
  const adaptive = group.clientDialectId === 'anthropic.messages';
  const efforts = {
    'openai.chat-completions': body.reasoning_effort,
    'openai.responses': body.reasoning?.effort,
    'anthropic.messages': body.output_config?.effort,
    'google.generate-content': body.generationConfig?.thinkingConfig?.thinkingLevel,
  };
  const present = Object.entries(efforts).filter(([, value]) => value !== undefined);
  check(
    present.every(([wire, value]) => wire === operation.providerDialectId && value === 'medium'),
    'Requested medium reasoning effort changed or sent on the wrong wire',
  );
  check(body.enable_thinking !== false && body.thinking?.type !== 'disabled', 'Reasoning was disabled');
  const manual = body.thinking?.type === 'enabled';
  if (manual) {
    // The medium tier is 4096. Messages caps output at 4096 in this
    // scenario, leaving room for the next lower reviewed tier, 1024.
    check(
      operation.providerDialectId === 'anthropic.messages' &&
        body.thinking.budget_tokens === (adaptive ? 1024 : 4096) &&
        approved(adaptive ? 'adaptive_thinking_manual_budget' : 'reasoning_effort_manual_budget'),
      'Unapproved manual reasoning budget',
    );
  }
  check(
    present.length === 1 ||
      (manual ? approved('reasoning_effort_manual_budget') : approved('reasoning_effort_omitted')),
    'Reasoning effort lost without its reviewed disclosure',
  );
  if (adaptive && !manual)
    check(
      (operation.providerDialectId === 'anthropic.messages' && body.thinking?.type === 'adaptive') ||
        (!body.thinking && approved('reasoning_control_omitted')),
      'Adaptive thinking changed',
    );
}

export function verifyDeclaration(body, task, client) {
  if (!['tools', 'required', 'named', 'serial-tools', 'namespace'].includes(task)) return;
  const tools = body.tools ?? body.toolConfig?.tools;
  const tool = tools?.[0];
  const names = [task === 'namespace' && !tool?.tools ? 'files__read_note' : 'read_note'];
  if (client?.tools?.some((t) => t.defer_loading)) names.push('list_notes');
  const entries = tool?.tools ?? tool?.functionDeclarations ?? tools;
  check(
    entries?.length === names.length && (entries === tools || tools.length === 1),
    'Expected function declarations for ' + names.join(', '),
  );
  for (const [index, name] of names.entries()) {
    const entry = entries[index];
    const declaration = entry.function ?? entry.toolSpec ?? entry;
    check(declaration.name === name, 'Expected function ' + name);
    verifySchema(declaration);
  }
}

function verifySchema(declaration) {
  const schema =
    declaration.input_schema ??
    declaration.parameters ??
    declaration.parametersJsonSchema ??
    declaration.inputSchema?.json;
  check(
    isDeepStrictEqual(schema, {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
      additionalProperties: false,
    }),
    'Function input schema changed',
  );
}

// Capture the ID after replay has made it unique. A client may see a
// reversible public ID, but the provider must receive its original link.
export function nativeCallId(reply) {
  const id =
    reply.choices?.[0]?.message?.tool_calls?.[0]?.id ??
    reply.message?.tool_calls?.[0]?.id ??
    reply.output?.find?.((i) => ['function_call', 'custom_tool_call'].includes(i.type))?.call_id ??
    reply.content?.find((part) => part.type === 'tool_use')?.id ??
    reply.output?.message?.content.find((p) => p.toolUse)?.toolUse.toolUseId ??
    reply.candidates?.[0].content.parts.find((p) => p.functionCall)?.functionCall.id;
  check(typeof id === 'string' && id.length, 'Missing original provider call ID');
  return id;
}

function parseArguments(args) {
  if (typeof args !== 'string') return args;
  try {
    return JSON.parse(args);
  } catch {
    check(false, 'Invalid function arguments');
  }
}

export function verifyArguments(fn) {
  check(
    fn?.name === 'read_note' &&
      isDeepStrictEqual(parseArguments(fn.input ?? fn.args ?? fn.arguments), { note: 'proof' }),
    'Function name or arguments changed',
  );
}

export function verifyResult(body, originalId, deployment, patch) {
  const messages = body.input ?? body.messages ?? body.contents;
  check(Array.isArray(messages), 'Provider lost tool history');
  const [assistant, user] = messages.slice(-2);
  const parts = assistant?.parts ?? assistant?.content;
  const use = Array.isArray(parts) && parts.find((p) => p.type === 'tool_use' || p.toolUse || p.functionCall);
  const call = assistant?.tool_calls?.[0] ?? use?.toolUse ?? use?.functionCall ?? (use || assistant);
  const fn = call?.function ?? call?.custom ?? call;
  const id = call?.call_id ?? call?.id ?? call?.toolUseId;
  const result =
    user?.parts?.[0]?.functionResponse ??
    user?.content?.[0]?.toolResult ??
    (user?.content?.[0]?.type === 'tool_result' ? user.content[0] : user);
  const linked = result?.tool_use_id ?? result?.call_id ?? result?.tool_call_id ?? result?.toolUseId ?? result?.id;
  // A catalogue-bound positional wire replaces both IDs with the
  // function's ordinal. This scenario executes exactly one call.
  const positional = deployment.operations.some((op) =>
    op.effectiveBehaviorBindings.some((b) => b.behaviorContractId === 'behavior.chat.kimi-tool-call-ids.v1'),
  );
  const expected = positional ? 'functions.' + fn?.name + ':0' : originalId;
  check(originalId && id === expected && linked === id, 'Tool result no longer links to its original provider call');
  if (patch === undefined) verifyArguments(fn);
  else {
    const input = fn?.input ?? parseArguments(fn?.args ?? fn?.arguments);
    check(
      fn?.name === 'patch' && (input === patch || isDeepStrictEqual(input, { input: patch })),
      'Custom tool input changed',
    );
  }
  const output = result.output ?? result.response?.result ?? result.content;
  check(
    (!result.name || result.name === fn.name) &&
      (Array.isArray(output)
        ? output.length === 1 && output[0]?.text === 'tool-result-872'
        : output === 'tool-result-872'),
    'Tool result changed',
  );
}
