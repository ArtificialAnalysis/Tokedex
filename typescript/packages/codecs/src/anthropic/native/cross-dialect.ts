import { type CanonicalResponseRequest, type InputItem, type FidelityDegradation, type ToolDefinition, type JsonObject, nativeRequestPreservationCapability, FidelityError } from '@tokedex/core/ir';
import { bodiesByCapability, headersByCapability, fingerprint, hasCompiledAnthropicMessageEffort } from './request-state.js';
import { type NativeObject, bad } from './wire-values.js';
import { COMPILED_NATIVE_KEYS } from './decode-request.js';
import { withRemainingSearchUses } from '../web-search.js';
import { cacheControlPaths } from './cache-control.js';
import { withoutBreakpointParts, withoutCacheBreakpoints } from '../../shared/foreign-cache-breakpoint.js';
import { cloneRequest } from '../../shared/strict-schema.js';
import { askedNativeBody } from './inert-fields.js';

export const ANTHROPIC_BETA_DEGRADATION_PATH = '$.publicDialect.anthropicBeta';

export const ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH = '$.promptCacheBreakpoint';

export const ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH = '$.publicDialect.anthropicToolDeferral';

export interface CompiledCrossDialectAdmission {
  readonly policy: 'strict' | 'best_effort';
  /** The admitted search destination also speaks Messages. */
  readonly nativeSearch?: boolean;
  readonly degradationDecisions: readonly {
    readonly when: { readonly canonicalPath: string };
    readonly action: 'omit' | 'provider_default' | 'approximate' | 'forward_unhonoured';
    readonly resultContract: { readonly reportCode: string };
  }[];
}

const isMarked = (value: unknown): boolean => (value as { readonly promptCacheBreakpoint?: unknown }).promptCacheBreakpoint !== undefined;

// The canonical request holds a breakpoint wherever the Messages API takes one.
// Counting them keeps one that a new block type has no carrier for from being
// ignored without a word.
function carriedCacheBreakpoints(request: CanonicalResponseRequest): number {
  const items = Array.isArray(request.input) ? request.input as readonly InputItem[] : [];
  const parts = items.flatMap((item): readonly unknown[] => {
    const own = item.type === 'message' ? item.content : item.type === 'function_call_output' ? item.output : undefined;
    return Array.isArray(own) ? own : [];
  });
  const searches = [...request.tools ?? [], ...items].flatMap((node) => cacheControlPaths(node.extensions?.['anthropic.messages'], '$'));
  return [...request.tools ?? [], ...items, ...parts].filter(isMarked).length + searches.length;
}

/** The marked searches whose result is marked too: a search is one item, so the mark at its end stands for both. */
function sharedSearchBreakpoints(request: CanonicalResponseRequest, body: JsonObject): number {
  const kept = new Set((Array.isArray(request.input) ? request.input as readonly InputItem[] : []).flatMap((item) => item.type === 'web_search_call' && item.extensions?.['anthropic.messages']?.['cache_control'] !== undefined ? [item.id] : []));
  const blocks = (body.messages as readonly JsonObject[]).flatMap(({ content }) => Array.isArray(content) ? content as readonly JsonObject[] : []).filter((block) => block.cache_control != null);
  const marked = new Set(blocks.map((block) => block.tool_use_id));
  return blocks.filter((block) => block.type === 'server_tool_use' && typeof block.id === 'string' && kept.has(block.id) && marked.has(block.id)).length;
}

/** The node without the breakpoint a search tool or its history keeps among its Messages fields. */
function withoutSearchBreakpoint<Node extends ToolDefinition | InputItem>(node: Node): Node {
  const { ['anthropic.messages']: fields, ...others } = node.extensions ?? {};
  if (fields?.['cache_control'] === undefined) return node;
  const { cache_control: _mark, ...kept } = fields;
  const extensions = Object.keys(kept).length === 0 ? others : { ...others, 'anthropic.messages': kept };
  const { extensions: _extensions, ...rest } = node;
  return (Object.keys(extensions).length === 0 ? rest : { ...rest, extensions }) as Node;
}

/** The request a target without breakpoints is sent: the same as if the caller had placed none. */
function unmarked(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const input = Array.isArray(request.input)
    ? (request.input as readonly InputItem[]).map((item) => withoutSearchBreakpoint(item.type === 'function_call_output' ? { ...item, output: withoutBreakpointParts(item.output) } : item))
    : request.input;
  return withoutCacheBreakpoints({ ...request, input, ...(request.tools == null ? {} : { tools: request.tools.map(withoutSearchBreakpoint) }) });
}

export interface CompiledCrossDialectRequest {
  readonly request: CanonicalResponseRequest;
  readonly degradations: readonly FidelityDegradation[];
}

function approvedDrop(
  admission: CompiledCrossDialectAdmission | undefined,
  canonicalPath: string,
): CompiledCrossDialectAdmission['degradationDecisions'][number] | undefined {
  if (admission === undefined || admission.policy !== 'best_effort') return undefined;
  return admission.degradationDecisions.find((decision) => decision.when.canonicalPath === canonicalPath);
}

/**
 * Drop a native-only envelope only after this codec has retained evidence that
 * it parsed the complete public request and admitted its bounded headers.
 * The returned request is canonical data only, so it cannot later be
 * rehydrated as an Anthropic request by a different native target.
 */
export function canonicalizeCompiledAnthropicRequest(
  request: CanonicalResponseRequest,
  admission?: CompiledCrossDialectAdmission,
): CompiledCrossDialectRequest {
  const capability = nativeRequestPreservationCapability(request);
  const retained = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (
    capability === undefined ||
    retained === undefined ||
    !headersByCapability.has(capability) ||
    retained.fingerprint !== fingerprint(request)
  ) {
    throw new FidelityError([{ path: '$', feature: 'compiled Anthropic canonicalization admission', fidelity: 'unsupported' }]);
  }
  if (hasCompiledAnthropicMessageEffort(request)) {
    throw new FidelityError([{ path: '$.messages.output_config', feature: 'Anthropic per-message effort on a cross-dialect Group', fidelity: 'unsupported' }], 'request');
  }
  const headers = headersByCapability.get(capability)!;
  const nativeSearch = admission?.nativeSearch === true && admission.policy === 'best_effort'
    && (request.tools?.some((tool) => tool.type === 'web_search')
      || (Array.isArray(request.input) && request.input.some((item) => item.type === 'web_search_call')));
  const degradations: FidelityDegradation[] = [];
  if (!nativeSearch && headers.betas !== undefined && headers.betas.length > 0) {
    const decision = approvedDrop(admission, ANTHROPIC_BETA_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError([{ path: '$.headers.anthropic-beta', feature: 'Anthropic beta semantics on a cross-dialect Group', fidelity: 'unsupported' }]);
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_BETA_DEGRADATION_PATH,
      ...((retained.originalBody.thinking as NativeObject | undefined)?.display === 'updates' ? { relatedPaths: ['$.thinking.display'] } : {}),
      feature: 'Anthropic beta header',
      action: decision.action,
      source: 'anthropic.messages.anthropic-beta',
      target: 'provider_default',
      reason: `A non-Anthropic target has no carrier for any anthropic-beta value, so every requested value is dropped: ${headers.betas.join(', ')}.`,
    });
  }
  for (const key of Object.keys(askedNativeBody(retained.originalBody))) if (!COMPILED_NATIVE_KEYS.has(key)) bad('Anthropic provider parameters are not installed on this gateway');
  const eager = (Array.isArray(retained.originalBody.tools) ? retained.originalBody.tools : [])
    .flatMap((tool, index) => (typeof tool === 'object' && tool !== null && (tool as NativeObject).eager_input_streaming === true ? [`$.tools[${index}].eager_input_streaming`] : []));
  if (eager.length > 0) {
    throw new FidelityError(eager.map((path) => ({ path, feature: 'Anthropic eager input streaming on a cross-dialect Group', fidelity: 'unsupported' as const })));
  }
  const deferred = (Array.isArray(retained.originalBody.tools) ? retained.originalBody.tools : [])
    .flatMap((tool, index) => (typeof tool === 'object' && tool !== null && (tool as NativeObject).defer_loading === true ? [`$.tools[${index}].defer_loading`] : []));
  if (deferred.length > 0) {
    const decision = approvedDrop(admission, ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError(deferred.map((path) => ({ path, feature: 'Anthropic deferred tool loading on a cross-dialect Group', fidelity: 'unsupported' as const })), 'request');
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH,
      relatedPaths: deferred,
      feature: 'Anthropic deferred tool loading',
      action: decision.action,
      source: 'anthropic.messages.tools.defer_loading',
      target: 'provider_default',
      reason: 'The target dialect cannot defer a tool, so every declared tool is loaded with the request.',
    });
  }
  let canonical = cloneRequest(request);
  if (nativeSearch) {
    canonical = withRemainingSearchUses(canonical);
    if (headers.betas?.length) {
      const options = canonical.providerOptions;
      canonical = { ...canonical, providerOptions: { ...options, anthropic: { ...options?.anthropic, betas: headers.betas } } };
    }
  }
  const cached = cacheControlPaths(retained.originalBody, '$');
  if (cached.length > 0 && !(nativeSearch && carriedCacheBreakpoints(canonical) === cached.length - sharedSearchBreakpoints(canonical, retained.originalBody))) {
    const decision = approvedDrop(admission, ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError(cached.map((path) => ({ path, feature: 'Anthropic prompt-cache breakpoint on a cross-dialect Group', fidelity: 'unsupported' as const })));
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH,
      feature: 'Anthropic prompt-cache breakpoint',
      action: decision.action,
      source: 'anthropic.messages.cache_control',
      target: 'provider_default',
      reason: 'The target dialect has no per-block cache breakpoint, so the caller-chosen boundaries are not forwarded.',
    });
    canonical = unmarked(canonical);
  }
  return { request: canonical, degradations: Object.freeze(degradations) };
}
