import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import {
  memberSlice,
  deploymentOperation,
} from '@tokedex/provider-configuration/group-operations';
import { requireProof } from './recordings.mjs';

// An inbound Messages or Chat file ID carries its provider. Responses
// does not identify an owner. Check all accounts, including cold fallbacks.
function fileCarriers({ api, groups }, deployments) {
  const owner = { messages: 'anthropic', chat: 'openai' }[api];
  const ids = groups.flatMap((group) => group.deploymentIds);
  const carriers = new Map();
  for (const id of ids) {
    const d = deployments.get(id);
    const wire = deploymentOperation(d).providerDialectId;
    if (owner && d.providerId !== owner) continue;
    if (
      wire === 'openai.responses' ||
      (wire === 'openai.chat-completions' && d.providerId === 'openai') ||
      (wire === 'anthropic.messages' && d.providerId === 'anthropic')
    )
      carriers.set(
        id,
        JSON.stringify([
          d.providerId,
          d.providerTenantId,
          d.credentialResolverRef,
          d.providerApiOrigin,
          d.slots,
          d.slotResolverRefs,
        ]),
      );
  }
  return new Set(carriers.values()).size === 1 ? carriers : new Map();
}

export function requestEffort(body) {
  return body.thinking?.type === 'disabled'
    ? 'none'
    : (body.reasoning?.effort ?? body.reasoning_effort ?? body.output_config?.effort);
}

export const echoRefusal = 'request cannot be represented by this deployment without losing required state: $.messages';

// A Chat member can keep the unsigned reasoning echo under strict. This
// Messages host was the sole ready member and served the original call.
// See the Chat history contract in docs-website/content/sdk/translation.md.
export function verifyEchoRefusal({ api, group, wire, ready, id }, evidence, body, issue) {
  const assistant = body.messages?.at(-2);
  const result = body.messages?.at(-1);
  requireProof(
    api === 'chat' && wire === 'messages' && ready.length === 1 && ready[0] === id &&
      group?.operations.some(op => op.providerDialectId === 'openai.chat-completions') &&
      group.operations.some(op => op.providerDialectId === 'anthropic.messages') &&
      group.projectionContract.requestInputOmissions?.includes('chat.unsigned-reasoning-echo') &&
      assistant?.role === 'assistant' && typeof assistant.reasoning_content === 'string' && assistant.reasoning_content.length &&
      result?.role === 'tool' && result.tool_call_id && assistant.tool_calls?.some(call => call.id === result.tool_call_id) &&
      evidence.sent === 'strict' && evidence.applied === 'strict' && evidence.served === id &&
      evidence.attempts.length === 1 && evidence.attempts[0] === id &&
      evidence.http === 422 && issue?.code === 'unsupported' && issue.type === 'invalid_request_error' &&
      issue.message === echoRefusal,
    'Unexpected reasoning echo follow-up refusal',
  );
}

function limitations({ capabilities, domains }, group, d, body, sent, headers, fileAccess) {
  const id = d.deploymentId;
  const slice = memberSlice(group, d);
  const op = deploymentOperation(d);
  const bindings = [slice, op].map((v) => v.effectiveBehaviorBindings);
  const values = (field, cap) =>
    bindings
      .map((rows) =>
        rows.flatMap((b) =>
          !cap || capabilities.get(b.behaviorContractId) === cap
            ? b.parameterBindings
                .filter((p) => p.parameterId === field)
                .flatMap((p) => domains.get(p.parameterDomainId) ?? [])
            : [],
        ),
      )
      .reduce((group, member) => group.filter((v) => member.includes(v)));
  const has = (cap) => bindings.every((rows) => rows.some((b) => capabilities.get(b.behaviorContractId) === cap));
  const exact = (cap) =>
    has(cap) &&
    !bindings.some((rows) =>
      rows.some(
        (b) =>
          capabilities.get(b.behaviorContractId) === cap &&
          b.parameterBindings.some(
            (p) => p.parameterId === 'control.honoring' && !domains.get(p.parameterDomainId)?.includes('EXACT'),
          ),
      ),
    );
  const approval = (name, operation = op) =>
    operation.fidelityAdmission.degradationDecisions.find(
      (x) => x.degradationId === name && x.clientDialectId === group.clientDialectId,
    );
  const mode = !sent || sent === 'omitted' ? 'best_effort' : sent;
  const strict = mode === 'strict' || !slice.fidelityAdmission.requestModes.includes(mode);
  const wire = d.native?.messagesWire;
  const chat = op.providerDialectId === 'openai.chat-completions';
  const responses = op.providerDialectId === 'openai.responses';
  const messages = op.providerDialectId === 'anthropic.messages';
  // The native OpenAI Responses contract includes structured output and
  // parallel-call controls even on operations predating separate bindings.
  const nativeResponses = responses && ['openai', 'azure'].includes(d.providerId);
  const can = (name) =>
    !strict &&
    [slice, op].every((operation) => approval(name, operation));
  const reasons = [];
  function blocked(label, pattern) {
    reasons.push({ label, pattern });
  }
  if (body.stream && !has('streaming.lifecycle')) blocked('streaming', /^streaming is not supported\b/i);
  const input = body.input ?? body.messages ?? [];
  const instructionCount = (value) => Array.isArray(value) ? value.length : Number(!!value);
  const systemTurns = instructionCount(body.system);
  const parts = Array.isArray(input) ? input.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) : [];
  for (const part of parts) {
    const src = part.source ?? part.file ?? part;
    const type = src.media_type ?? (src.file_data ?? '').split(';')[0].slice(5);
    if (['image', 'image_url', 'input_image'].includes(part.type) && !has('input.image'))
      blocked('image input', /(?:accept|support)(?: this)? image input\b/i);
    if (part.type === 'input_audio' && !has('input.audio')) blocked('audio input', /audio input\b/i);
    if (type === 'video/mp4' && !has('input.video')) blocked('video input', /video input\b/i);
    if (src.file_id && (!has('input.file') || !fileAccess().has(id)))
      blocked('file reference', /(?:file reference|uploaded file ID)\b/i);
    if (type === 'application/pdf' && !has('input.file')) blocked('PDF input', /document input \(application\/pdf\)/i);
    if (type === 'text/plain' && !chat && !has('input.file'))
      blocked('text file input', /document input \(text\/plain\)/i);
    // Bare Messages signatures and redacted data belong to Claude. A
    // different domain needs permission to omit them, even if it can
    // replay its own signed state. A router label needs separate proof.
    const state = part.type === 'thinking' ? part.signature : part.type === 'redacted_thinking' ? part.data : undefined;
    if (
      messages && group.clientDialectId === 'anthropic.messages' &&
      op.continuationDomainId !== 'anthropic.messages.conversation' &&
      typeof state === 'string' && state.length > 0 && !state.startsWith('tokedex.') &&
      !can('drop-foreign-reasoning-replay')
    )
      blocked('foreign thinking', /cannot replay reasoning state from another provider or model/);
    if (
      part.type === 'thinking' &&
      (!has('reasoning.signed-state') || op.continuationDomainId === 'minimax.messages.conversation') &&
      !(op.providerDialectId !== 'cohere.chat' && can('drop-foreign-reasoning-replay'))
    ) {
      const position = input.findIndex((m) => Array.isArray(m.content) && m.content.includes(part));
      const index = systemTurns + position;
      blocked('signed reasoning', new RegExp(String.raw`carries signed reasoning|\$\.input\[${index}\]\.providerState\b`));
    }
    if (
      part.type === 'redacted_thinking' &&
      !has('reasoning.redacted-state') &&
      !(
        (!messages || op.continuationDomainId === 'minimax.messages.conversation') &&
        op.providerDialectId !== 'cohere.chat' &&
        can('drop-foreign-reasoning-replay')
      )
    )
      blocked('redacted reasoning', /carries redacted reasoning/);
  }
  if (body.input?.[0]?.type === 'compaction' && (!responses || (d.providerId === 'xai' && strict))) {
    // Messages and GenerateContent count the leading Responses instructions
    // in their input positions. Other translations keep those fields separate.
    const index = messages || op.providerDialectId === 'google.generate-content' ? instructionCount(body.instructions) : 0;
    const item = new RegExp(String.raw`: \$\.input\[${index}\]$`);
    blocked('compaction', responses ? /: \$\.input$/ : item);
  }
  // Leading instructions can share the top-level system field. Only a later
  // one needs to keep its position in a native Messages conversation.
  const nativePlacement = group.clientDialectId === 'anthropic.messages' && wire?.midConversationSystem === 'accepted';
  if (strict && messages && !nativePlacement && Array.isArray(input)) {
    let started = false;
    for (const item of input) {
      const message = item.type === undefined || item.type === 'message';
      if (message && (item.role === 'system' || item.role === 'developer')) {
        if (started) {
          blocked('system instruction', /: \$\.input(?:,|$)/);
          break;
        }
      } else if (item.type !== 'context_compaction' || item.encrypted_content != null) started = true;
    }
  }
  if (body.prompt_cache_options && !has('conversation.explicit-cache-breakpoints'))
    blocked('cache breakpoint', /prompt cache breakpoints are not supported/);
  if (strict && body.prompt_cache_key && approval('drop-prompt-cache-hint'))
    blocked('prompt cache key', /\$\.promptCache\b/);
  if (
    strict &&
    headers?.has('anthropic-beta') &&
    (op.providerDialectId !== 'anthropic.messages' || approval('drop-anthropic-no-op-beta'))
  )
    blocked('Anthropic beta header', /\$\.headers\.anthropic-beta\b/);
  if (
    strict &&
    (body.system?.some?.((p) => p.cache_control) ||
      parts.some((p) => p.cache_control) ||
      body.tools?.some((p) => p.cache_control)) &&
    op.providerDialectId !== 'anthropic.messages'
  )
    blocked('cache control', /\$\.(?:tools|messages|system)\[\d+\].*\.cache_control\b/);

  const effort = requestEffort(body);
  const efforts = values('reasoning.effort');
  // Messages and Responses can request a budget or adaptive thinking.
  // An effort on its own does not request either control.
  const budget = body.thinking?.type === 'enabled' ? body.thinking.budget_tokens : body.reasoning?.budget_tokens;
  const adaptive = body.thinking?.type === 'adaptive' || body.reasoning?.mode === 'adaptive';
  if (
    messages && Number.isInteger(budget) &&
    ((!effort && budget < wire?.minimumThinkingBudgetWithoutEffort) ||
      (wire?.thinkingBudget === 'ignored' && !can('forward-unhonoured-thinking-budget')))
  )
    blocked('thinking budget', /\$\.reasoning\.budgetTokens\b/);
  // Leading instructions are part of the initial prompt in every API.
  // Only conversation state or tools can put this request outside the
  // reviewed default. Inspect the caller's input before translation.
  const instruction = (item) =>
    (!item.type || item.type === 'message') && ['system', 'developer'].includes(item.role);
  const hasHistory =
    (Array.isArray(body.instructions) && !body.instructions.every(instruction)) ||
    (Array.isArray(input) && (input.at(-1)?.role !== 'user' || !input.slice(0, -1).every(instruction)));
  const unverifiedOff =
    effort === 'none' &&
    (hasHistory || body.tools?.length || body.previous_response_id) &&
    op.effectiveBehaviorBindings.some((b) => b.behaviorContractId === 'behavior.chat.reasoning-off-by-default.v1');
  // Messages has an independent disabled-thinking switch. A deployment
  // whose only effort is off can default non-off requests when approved.
  const switchOnly =
    efforts.every((value) => value === 'none') &&
    op.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
      ['behavior.chat.disable-thinking-switch.v1', 'behavior.chat.reasoning-off-by-default.v1'].includes(
        behaviorContractId,
      ),
    );
  const unbound =
    effort === 'none'
      ? wire?.disabledThinking === 'accepted' && has('reasoning.control')
      : (!efforts.length || switchOnly) && can('drop-unbound-reasoning-effort');
  if (
    effort &&
    (unverifiedOff ||
      (messages && effort === wire?.refusedEffortWithThinking && (adaptive || Number.isInteger(budget))) ||
      (!efforts.includes(effort) && !unbound) ||
      (strict && effort !== 'none' && approval('approximate-reasoning-effort-manual-budget')))
  )
    blocked('reasoning effort', /\$\.reasoning\.effort\b/);
  if (
    body.thinking?.type === 'adaptive' &&
    !can('default-adaptive-reasoning') &&
    !can('approximate-adaptive-thinking-manual-budget') &&
    (op.providerDialectId !== 'anthropic.messages' || wire?.adaptiveThinking !== 'accepted')
  )
    blocked('adaptive thinking', /\$\.reasoning\.mode\b/);
  if (
    body.reasoning?.summary &&
    !can('drop-reasoning-summary') &&
    (!values('reasoning.summary').includes(body.reasoning.summary) || (strict && approval('drop-reasoning-summary')))
  )
    blocked('reasoning summary', /reasoning\.summary\b/);

  const format = body.response_format ?? body.text?.format ?? body.output_config?.format;
  // Every catalogue member needs schema authority, even on a native wire.
  if (format?.type === 'json_schema' && !exact('output.json-schema') && !can('forward-unhonoured-json-schema'))
    blocked('structured output', body.output_config?.format
      ? /\$\.output_config\.format\.schema\b/
      : /\$\.text\.format\b/);
  if (
    format?.type === 'json_object' &&
    op.providerDialectId !== 'google.generate-content' &&
    !(nativeResponses && !has('output.json-object')) &&
    !can('forward-unhonoured-json-object') &&
    !exact('output.json-object')
  )
    blocked('structured output', /\$\.text\.format\b/);
  const tools = body.tools ?? [];
  const choice = body.tool_choice?.type ?? body.tool_choice ?? 'auto';
  const search = tools.find((v) => v.type?.startsWith('web_search')) ?? body.web_search_options;
  if (search) {
    const cached = search.external_web_access === false;
    const native = has('tools.web-search') || (cached && has('tools.cached-web-search'));
    if (search.max_uses && (!native || op.providerDialectId !== 'anthropic.messages'))
      blocked('web search limit', /cannot enforce the web search limit \(max_uses\)/);
    const translation = cached ? 'translate-cached-web-search' : 'translate-hosted-web-search';
    const translated = choice === 'auto' && (can(translation) || can(translation + '-explicit'));
    if (
      !translated &&
      (!native || (strict && approval(translation)) || (choice !== 'auto' && !has('tools.hosted-tool-choice')))
    )
      blocked(
        cached ? 'cached search' : 'hosted search',
        /cannot preserve the requested web search|requires a different search mode/,
      );
  }
  // Converse has no "none" control. A reviewed Chat host refusal applies
  // only on that wire, never to the same provider's Messages deployments.
  if (
    choice === 'none' &&
    (op.providerDialectId === 'bedrock.converse' ||
      (chat && openAiCompatibleHost(d.providerId)?.noneToolChoiceRefused))
  )
    blocked('disabled tool choice', /: \$\.toolChoice$/);
  if (tools.length && choice === 'auto' && op.requiresExplicitToolChoice)
    blocked('automatic tool choice', /\$\.toolChoice\b/);
  if (['required', 'any', 'function', 'tool'].includes(choice)) {
    const cap = ['required', 'any'].includes(choice) ? 'tools.required-choice' : 'tools.named-function-choice';
    if (approval('pin-reasoning-effort-none-with-forced-tool-choice') && effort !== 'none')
      blocked('tool choice requires reasoning off', /required or named tool_choice.*reasoning effort/);
    if (
      ((chat || (responses && has(cap))) && !exact(cap)) ||
      ['refused', 'unsupported', 'ignored'].includes(wire?.toolChoice) ||
      (op.providerDialectId === 'cohere.chat' && ['function', 'tool'].includes(choice))
    )
      blocked('tool choice', /\$\.toolChoice\b/);
  }
  if (
    (body.parallel_tool_calls === false || body.tool_choice?.disable_parallel_tool_use) &&
    !can('forward-unhonoured-parallel-false') &&
    !(nativeResponses && !has('tools.parallel-calls-disabled')) &&
    (!messages || wire?.parallelToolUse === 'ignored') &&
    !exact('tools.parallel-calls-disabled')
  )
    blocked('parallel tool control', /\$\.parallelToolCalls\b/);
  for (const tool of tools) {
    if ((!tool.type || ['function', 'namespace'].includes(tool.type)) && !has('tools.function-roundtrip'))
      blocked('function tools', /function tools and tool calls are not supported/);
    if (tool.type === 'namespace') {
      if (tool.tools?.some((v) => v.type === 'custom') && !has('tools.namespaced-custom-roundtrip'))
        blocked('namespaced custom tool', /"namespace" contains a tool type/);
      if ((!has('tools.namespace') || approval('flatten-tool-namespace')) && !can('flatten-tool-namespace'))
        blocked('namespace', /"namespace" is (?:served|not supported)/);
    }
    if (
      tool.type === 'custom' &&
      (!has('tools.custom-roundtrip') ||
        ((approval('custom-tool-as-string-function', slice) ||
          approval('custom-tool-as-string-function-explicit', slice)) &&
          !(can('custom-tool-as-string-function') || can('custom-tool-as-string-function-explicit'))))
    )
      blocked('custom tool', /"custom" is (?:served|not supported)|: \$\.tools$/);
    if (
      ['code_interpreter', 'image_generation', 'tool_search'].includes(tool.type) &&
      !has('tools.' + tool.type.replace('_', '-'))
    )
      blocked(tool.type, new RegExp('of type "' + tool.type + '" is not supported'));
  }
  return reasons;
}

export function refusalProof(input) {
  // Independently bind a refusal to a field the caller actually supplied and a
  // documented limit of the available deployment. Never infer a limit from the
  // gateway's error, its admission trace, or another deployment in the Group.
  const deployments = new Map(input.deployments.map((d) => [d.deploymentId, d]));
  const capabilities = new Map(input.behaviorContractDefinitions.map((d) => [d.behaviorContractId, d.capabilityId]));
  const domains = new Map(input.parameterDomainDefinitions.map((d) => [d.parameterDomainId, d.domain.values]));

  const facts = { capabilities, domains };
  return function justifyRefusal(target, task, issue, body, sent, headers) {
    requireProof(issue?.code === 'unsupported' && issue.message?.length, 'Missing capability refusal');
    const ready = new Set(target.ready);
    const ranked = target.ranked && new Set(target.ranked);
    if (
      ranked?.size === 0 &&
      (body.reasoning_effort || body.reasoning?.effort || body.thinking?.type) &&
      /reasoning (?:control|effort)|thinking/i.test(issue.message)
    )
      return 'no ranked reasoning match';
    let carriers;
    const fileAccess = () => (carriers ??= fileCarriers(target, deployments));
    let match;
    for (const group of target.groups) {
      for (const id of group.deploymentIds) {
        if (!ready.has(id) || (ranked?.size && !ranked.has(id))) continue;
        const causes = limitations(facts, group, deployments.get(id), body, sent, headers, fileAccess);
        requireProof(causes.length, 'Refused without an independent catalogue limitation · ' + task);
        match ??= causes.find((c) => c.pattern.test(issue.message));
      }
    }
    requireProof(match, 'Refusal did not match an unsupported request field · ' + task);
    return match.label;
  };
}
