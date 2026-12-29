import type { CanonicalResponseRequest, FidelityIssue, ProviderDegradationRule, ProviderRequestFeature, ToolDefinition } from '@tokedex/core/ir';
import { LEGACY_CHAT_SHAPE } from '../openai-chat/chat-scope.js';

// `strict: true` asks the provider to hold a tool's arguments, or the answer,
// to its schema exactly.

type OmittedCode = `provider.degradation.${string}.strict_tool_schema_omitted`;

const FEATURE: ProviderRequestFeature = 'tools.strict_schema';
// The compiled lane reports the loss at this path too.
const PATH = '$.strictTools';

// Tools the `tool()` helper marked strict because their schema fits a strict
// mode. No caller asked for it, so a target without one loses nothing. A gateway
// is sent the same field either way, so there it counts as the caller's own:
// `strict` refuses it where the provider has no strict mode, and the refusal says
// to use `best_effort` or a tool without `strict`.
const STRICT_BY_SCHEMA = new WeakSet<ToolDefinition>();

export function markStrictBySchema(tool: ToolDefinition): ToolDefinition {
  STRICT_BY_SCHEMA.add(tool);
  return tool;
}

const isStrictBySchema = (tool: ToolDefinition): boolean => STRICT_BY_SCHEMA.has(tool);

/** The note for tools only the `tool()` helper marked strict, on a target with no strict mode: nothing the caller asked for is lost. */
export function strictBySchemaNotes(request: CanonicalResponseRequest, reason: string): readonly FidelityIssue[] {
  return request.tools?.some((tool) => tool.type === 'function' && tool.strict === true && isStrictBySchema(tool)) === true
    ? [{ path: PATH, feature: 'strict tool schema', reason, code: LEGACY_CHAT_SHAPE, fidelity: 'native' }] : [];
}

/** A deep copy that still tells the helper's strict tools from a caller's. */
export function cloneRequest(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const copy = structuredClone(request);
  request.tools?.forEach((tool, index) => { if (STRICT_BY_SCHEMA.has(tool)) markStrictBySchema(copy.tools![index]!); });
  return copy;
}

/** The issue for strict tools on a target that promises no tool call matches its schema, and the feature that lets a reviewed rule omit it. A note where only the `tool()` helper marked them. */
export function omittedStrictTools(
  request: CanonicalResponseRequest,
  code: OmittedCode,
  reason: string,
): { readonly issues: readonly FidelityIssue[]; readonly features: readonly ProviderRequestFeature[] } {
  const relatedPaths = (request.tools ?? []).flatMap((tool, index) => tool.type === 'function' && tool.strict === true && !isStrictBySchema(tool) ? [`$.tools[${index}].strict`] : []);
  return relatedPaths.length > 0
    ? { issues: [{ path: PATH, feature: 'strict tool schema', reason, code, relatedPaths, fidelity: 'unsupported' }], features: [FEATURE] }
    : { issues: strictBySchemaNotes(request, reason), features: [] };
}

export function strictToolDegradation(code: OmittedCode, reason: string): ProviderDegradationRule {
  return {
    code, when: { all: [FEATURE] }, path: PATH, feature: 'strict tool schema', action: 'omit', semantic: 'operational',
    source: FEATURE, target: 'provider_default', reason,
  };
}

/**
 * The note for a strict JSON format on an API with no field for `strict`,
 * where sending a schema already asks for it. Nothing is lost, so strict
 * routing serves it too; a host that ignores the schema is reported apart.
 */
export function impliedStrictJsonIssues(request: CanonicalResponseRequest, code: `provider.${string}.json_schema_strict_implied`, target: string): FidelityIssue[] {
  const format = request.text?.format;
  return format?.type === 'json_schema' && format.strict === true
    ? [{ code, path: '$.text.format.strict', feature: 'strict JSON schema', fidelity: 'native', reason: `${target} has no strict field on a JSON schema: sending the schema already asks for an answer that matches it.` }]
    : [];
}

/** The note for a request for encrypted reasoning on a target that returns its reasoning state either way. */
export function signedReasoningIssues(asked: boolean, code: `provider.${string}.reasoning_state_in_signatures`, target: string): FidelityIssue[] {
  return asked
    ? [{ code, path: '$.include', feature: 'encrypted reasoning request', fidelity: 'native', reason: `${target} returns no encrypted reasoning item; the signature on its reasoning comes back as the encrypted content.` }]
    : [];
}
