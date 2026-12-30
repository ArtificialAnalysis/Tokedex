import { type CanonicalResponseRequest, type ProviderEgressContext, FidelityError } from '@tokedex/core/ir';
import { type AnthropicMessagesWire, withThinkingBudgetField } from '../messages-wire.js';
import type { MessagesThinkingOrigin } from '../thinking-origin.js';
import { analyzeAnthropicRequest } from './analyze-request.js';
import { rewriteThinking, anthropicThinking } from './thinking.js';
import { encodeHistory, MESSAGES_PLACES } from './request-content.js';
import { carriedConversation } from '../../shared/conversation-details.js';
import { translatesAnthropicWebSearch, encodeTool } from './custom-tools.js';
import {
  hasSyntheticStructuredOutput,
  syntheticStructuredOutputPlan,
  anthropicToolChoice,
  anthropicMetadata,
  resolveMaxOutputTokens,
} from './request-controls.js';
import { messagesPassthroughBags, passthroughPath } from '../../shared/passthrough.js';
import { ownFieldsToWire, toWire } from '../../shared/wire.js';
import { encodeMcpServers } from '../mcp-servers.js';

export type AnthropicCanonicalBody = Readonly<Record<string, unknown>>;

export function encodeAnthropicRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
  purpose: 'generate' | 'count' = 'generate',
): AnthropicCanonicalBody {
  const profile = context.profile;
  const report = analyzeAnthropicRequest(request, profile, context.fidelity.policy, messagesWire, origin);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  // Cleared by the analysis above, so no rewrite can refuse any more.
  request = carriedConversation(rewriteThinking(request, messagesWire).request, profile, context.fidelity.policy, MESSAGES_PLACES);
  const history = encodeHistory(request, origin);
  if (messagesWire?.webSearchClient === 'cli' && translatesAnthropicWebSearch(request, context.fidelity.policy)) {
    const text = 'x-anthropic-billing-header: cc_entrypoint=cli;';
    const first = history.system?.[0] as { text?: string } | undefined;
    if (first?.text !== text) history.system = [{ type: 'text', text }, ...history.system ?? []];
  }
  const synthetic = hasSyntheticStructuredOutput(request, profile) ? syntheticStructuredOutputPlan(request) : undefined;
  const toolChoice = synthetic?.toolChoice ?? anthropicToolChoice(request, context.fidelity.policy);
  const metadata = anthropicMetadata(request);
  const thinking = anthropicThinking(request, messagesWire);
  const result: Record<string, unknown> = {
    model: request.model,
    ...history,
    max_tokens: purpose === 'count' ? undefined : resolveMaxOutputTokens(request, thinking, context.maxOutputTokens),
    ...(request.temperature != null ? { temperature: request.temperature } : {}),
    ...(request.topP != null ? { top_p: request.topP } : {}),
    ...(request.topK != null ? { top_k: request.topK } : {}),
    ...(request.stop != null ? { stop_sequences: typeof request.stop === 'string' ? [request.stop] : request.stop } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(synthetic !== undefined ? { tools: synthetic.tools } : request.tools != null ? { tools: request.tools.map(encodeTool) } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(request.serviceTier != null ? { service_tier: request.serviceTier } : {}),
    ...(request.contextManagement !== undefined
      ? { context_management: request.contextManagement === null ? null : { edits: request.contextManagement.map(ownFieldsToWire) } }
      : {}),
  };
  const options = request.providerOptions?.anthropic;
  const outputConfig = options?.outputConfig == null ? {} : ownFieldsToWire(options.outputConfig);
  const outputEffort = request.reasoning?.effort;
  if (outputEffort != null && outputEffort !== 'none') outputConfig['effort'] = outputEffort === 'minimal' ? 'low' : outputEffort;
  if (request.text?.format?.type === 'json_schema' && synthetic === undefined) outputConfig['format'] = { type: 'json_schema', schema: request.text.format.schema };
  if (Object.keys(outputConfig).length > 0) result['output_config'] = outputConfig;
  if (options !== undefined) {
    if (options.container != null) result['container'] = toWire(options.container);
    if (options.mcpServers != null) {
      result['mcp_servers'] = encodeMcpServers(options.mcpServers, context.sensitiveValues);
    }
  }
  // Provider-native knobs with no canonical home (cache_control, ...) are
  // shallow-merged onto the wire body, never over a field already there.
  for (const bag of messagesPassthroughBags(request)) {
    for (const key of Object.keys(bag.values)) {
      if (key in result) throw new FidelityError([{ path: passthroughPath(bag, key), feature: 'canonical field override', fidelity: 'unsupported' }]);
    }
    Object.assign(result, bag.values);
  }
  return purpose === 'count' ? result : withThinkingBudgetField(result, messagesWire);
}
