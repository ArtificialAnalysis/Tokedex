import { REQUEST_PROVIDER_SOURCE } from './provider-pin.js';
import { requestedDocumentType, requestedFileReferences, requestedInputPath } from '@tokedex/codecs/internal/input-modalities';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { declaredToolFamily, type ToolDeclaration } from '../contracts/tool-families.js';
import { GatewayError, SIGNED_SEARCH_RECOVERY } from '../contracts/errors.js';
import { FidelityError, type CanonicalResponseRequest, type ToolDefinition } from '@tokedex/core/ir';
import { CANONICAL_PARAMETER_PATHS } from '../contracts/canonical-parameters.js';
import type { CompiledPublicGroup } from './approved-groups.js';

/** Portable authenticated-scope refusal; gateways own status and error framing. */
export class CompiledTargetPermissionError extends FidelityError {
  constructor(path: string) {
    super([{ code: 'router.target.permission_denied', path, feature: 'native fallback target permission', fidelity: 'unsupported' }], 'request');
    this.name = 'CompiledTargetPermissionError';
  }
}

/**
 * Portable caller-authority refusal: every member that could serve the request
 * is on a provider this call excludes. Gateways own status and error framing.
 */
export class CompiledProviderExcludedError extends FidelityError {
  /** Whether what was excluded is a router member another authority owns, which the caller may not reach, rather than a provider it turned off. */
  readonly foreignMember: boolean;
  constructor(options: { readonly foreignMember?: boolean } = {}) {
    super([{ code: 'router.provider.excluded', path: '$.model', feature: 'provider excluded by caller authority', fidelity: 'unsupported' }], 'request');
    this.name = 'CompiledProviderExcludedError';
    this.foreignMember = options.foreignMember === true;
  }
}

export type CompiledGroupErrorKind = 'Configuration' | 'Request' | 'UnsupportedRequest' | 'NotFound';

/**
 * Closed discriminators for admission refusals a client dialect may name to
 * the caller. One carries no Group id and no Error text; every gateway variant words it
 * from `COMPILED_GROUP_PUBLIC_REASON_MESSAGES`.
 */
export const COMPILED_GROUP_PUBLIC_REASONS = Object.freeze([
  'provider-confined',
  'chat-tools-require-effort-none',
  'chat-tools-require-effort-none-or-best-effort',
  'forced-tool-choice-requires-effort-none',
  'forced-tool-choice-requires-effort-none-or-best-effort',
  'parallel-tool-calls-false-requires-best-effort',
  'schema-shape-unsupported',
  'schema-guarantee-unavailable',
  'reasoning-effort-unadmitted',
  'reasoning-effort-requires-best-effort',
  'reasoning-effort-value-unadmitted',
  'reasoning-control-unadmitted',
  'reasoning-summary-unadmitted',
  'reasoning-summary-value-unadmitted',
  'output-limit-required',
  'unadmitted-tool',
  'unadmitted-tool-control',
  'unadmitted-nested-tool',
  'unnestable-tool',
  'opaque-declaring-item',
  'web-search-unsupported',
  'cached-web-search-only',
  'tool-requires-best-effort',
  'hosted-tool-choice-auto-only',
  'replayed-tool-signature-requires-best-effort',
  'continuation-state-unavailable',
  'file-reference-incompatible-route',
  'file-reference-ambiguous-owner',
  'capability-unadmitted',
] as const);

export type CompiledGroupPublicReason = (typeof COMPILED_GROUP_PUBLIC_REASONS)[number];

/**
 * The declared tool a tool refusal names: its position in the public `tools`
 * array and its canonical type. The type comes from the closed canonical tool
 * union, never from caller text, so a gateway may render it verbatim.
 */
export interface CompiledGroupPublicTool {
  readonly index: number;
  readonly type: ToolDefinition['type'];
}

/**
 * A strict refusal of a degradation the Group reviews for best effort: a
 * request-phase FidelityError like any other, naming the path and the
 * degradation's code. It also carries the closed reason a gateway may name, so
 * the caller learns how to get the request served.
 */
export class CompiledFidelityRefusal extends FidelityError {
  readonly publicReason: CompiledGroupPublicReason;

  constructor(issues: ConstructorParameters<typeof FidelityError>[0], publicReason: CompiledGroupPublicReason) {
    super(issues, 'request');
    this.publicReason = publicReason;
  }
}

/** Portable refusal retaining the actual authority layer that blocked dispatch. */
export class CompiledProviderConfinementError extends CompiledFidelityRefusal {
  readonly source: string;

  constructor(source: string) {
    super([{ code: 'router.provider.confined', path: '$.model', feature: `provider limit: ${source}`, fidelity: 'unsupported' }], 'provider-confined');
    this.name = 'CompiledProviderConfinementError';
    this.source = source;
  }
}

/** Why a request's own provider pin left nothing that can serve it. */
export type CompiledProviderNotServedReason = 'not-serving' | 'not-ready' | 'continuation' | 'unservable';

/**
 * A request's own provider pin (`x-tokedex-provider`, or an SDK's `providers`
 * option) leaves no provider that can serve it. It names the providers that
 * could, for this caller, so the caller can pin one of them or drop the pin.
 * It is a provider limit like any other authority's, so every walk that moves
 * past a confined candidate moves past it too.
 */
export class CompiledProviderNotServedError extends CompiledProviderConfinementError {
  /** The pin the request carried. */
  readonly requested: readonly string[];
  /**
   * The providers this caller can dispatch to that admit the request, sorted:
   * each one has a ready key, is within the caller's provider limits and
   * serves the request as sent.
   */
  readonly providers: readonly string[];
  readonly reason: CompiledProviderNotServedReason;
  /**
   * When no provider qualifies, why the providers that do have keys here
   * refuse the request: the setting to change. Public messages add it.
   */
  readonly refusal: unknown;

  constructor(requested: readonly string[], providers: readonly string[], reason: CompiledProviderNotServedReason, refusal?: unknown) {
    super(REQUEST_PROVIDER_SOURCE);
    this.name = 'CompiledProviderNotServedError';
    this.requested = Object.freeze([...requested]);
    this.providers = Object.freeze([...new Set(providers)].sort());
    this.reason = reason;
    this.refusal = this.providers.length === 0 ? refusal : undefined;
    this.message = providerNotServedMessage(this.requested, this.providers, reason);
  }
}

function providerNotServedMessage(requested: readonly string[], providers: readonly string[], reason: CompiledProviderNotServedReason): string {
  const named = requested.join(', ');
  const plural = requested.length > 1;
  const alternatives = `Providers that can serve it here: ${providers.length === 0 ? 'none' : providers.join(', ')}.`;
  switch (reason) {
    case 'not-serving': return `${named} ${plural ? 'do' : 'does'} not serve this model on this API. ${alternatives}`;
    case 'not-ready': return `${named} ${plural ? 'are' : 'is'} not configured here: no ready provider key. ${alternatives}`;
    case 'continuation': return `This conversation continues on ${providers.join(', ')}, which the request's provider pin (${named}) leaves out.`;
    case 'unservable': return `None of the requested providers (${named}) can serve this request. ${alternatives}`;
  }
}

// Embedded callers receive the error directly. Keep their remedy identical
// to the one the gateway sends, including the narrower cached-only contract.
const SEARCH_GUIDANCE = 'Choose a compatible model or turn off web search in your client if it supports that option.';

export const WEB_SEARCH_UNSUPPORTED = `This route cannot preserve the requested web search. ${SEARCH_GUIDANCE}`;

export function unsupportedSearchMessage(control?: string): string {
  if (control === 'signed-history') return SIGNED_SEARCH_RECOVERY;
  return control === 'max_uses'
    ? 'This route cannot enforce the web search limit (max_uses). Choose a model that supports limited web search through Anthropic Messages.'
    : WEB_SEARCH_UNSUPPORTED;
}

export function cachedSearchOnlyMessage(path = 'this request'): string {
  return `${path} requires a different search mode. This model supports only web_search with external_web_access set to false and tool_choice omitted or "auto". ${SEARCH_GUIDANCE}`;
}

export class CompiledGroupError extends Error {
  readonly kind: CompiledGroupErrorKind;
  readonly publicReason: CompiledGroupPublicReason | undefined;
  readonly publicTool: CompiledGroupPublicTool | undefined;
  /**
   * The values the Group's reviewed domain admits, for a reason about a
   * value outside it, or code-owned paths and closed tool types. These are
   * never free-form caller text.
   */
  readonly publicValues: readonly string[] | undefined;
  /** The request omitted the field the reason names, which changes only the reason's wording. */
  readonly publicFieldOmitted: boolean;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly kind?: CompiledGroupErrorKind;
      readonly publicReason?: CompiledGroupPublicReason;
      readonly publicTool?: CompiledGroupPublicTool;
      readonly publicValues?: readonly string[];
      readonly publicFieldOmitted?: boolean;
    },
  ) {
    super(options?.publicReason === 'web-search-unsupported' ? unsupportedSearchMessage(options.publicValues?.[0])
      : options?.publicReason === 'cached-web-search-only' ? cachedSearchOnlyMessage(options.publicValues?.[0])
      : `compiled public group: ${message}`, options);
    this.name = 'CompiledGroupError';
    this.kind = options?.kind ?? 'Configuration';
    this.publicReason = options?.publicReason;
    this.publicTool = options?.publicTool;
    this.publicValues = options?.publicValues;
    this.publicFieldOmitted = options?.publicFieldOmitted ?? false;
  }
}

/**
 * The addressed model has nothing this call can dispatch to: it is turned
 * off, or none of its providers has a credential and a valid endpoint. A
 * ModelGroup walk skips it like any unavailable candidate; a caller hears
 * that the model is unavailable, not that a path is missing.
 */
export class CompiledModelUnavailableError extends CompiledGroupError {
  constructor(message: string) {
    super(message, { kind: 'NotFound' });
  }
}

export function requestError(message: string): CompiledGroupError {
  return new CompiledGroupError(message, { kind: 'Request' });
}

// A reasoning control the Group has no carrier for is named by its canonical
// path, so the caller knows which one to stop sending.
export function unadmittedReasoningControl(message: string, parameterId: string): CompiledGroupError {
  if (parameterId === 'reasoning.effort') return unsupportedRequestError(message, 'reasoning-effort-unadmitted');
  const path = CANONICAL_PARAMETER_PATHS[parameterId];
  if (path === undefined) return unsupportedRequestError(message);
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest',
    publicReason: 'reasoning-control-unadmitted',
    publicValues: [path],
  });
}

export function unsupportedRequestError(message: string, publicReason?: CompiledGroupPublicReason): CompiledGroupError {
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest',
    ...(publicReason === undefined ? {} : { publicReason }),
  });
}

export function unsupportedToolControl(message: string, path: string, type: string): CompiledGroupError {
  const search = type === 'googleSearch' || type === 'web_search_call' || type === 'web_search' || type === 'web_search_preview';
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest', publicReason: search ? 'web-search-unsupported' : 'unadmitted-tool-control', publicValues: [path, type],
  });
}

// Tool projection flattens namespaces and translates hosted search, so a
// refusal raised on the projected request counts positions in a list the
// caller never sent. Every tool it can name passed through projection
// unchanged, so its position in the caller's own list is found by identity;
// one that cannot be found keeps its reason but not a position.
export function callerToolPosition(error: unknown, caller: CanonicalResponseRequest, projected: CanonicalResponseRequest): unknown {
  if (!(error instanceof CompiledGroupError) || error.publicTool === undefined || caller.tools === projected.tools) return error;
  const tool = projected.tools?.[error.publicTool.index];
  const index = tool === undefined ? -1 : caller.tools?.indexOf(tool) ?? -1;
  return new CompiledGroupError(error.message.replace(/^compiled public group: /u, ''), {
    kind: error.kind,
    ...(error.publicReason === undefined ? {} : { publicReason: error.publicReason }),
    ...(index >= 0 ? { publicTool: { index, type: error.publicTool.type } } : {}),
    cause: error.cause,
  });
}

// A refusal of one declared tool names that tool, so a client that sends a
// list of tools (Codex, Copilot) can tell which one the model cannot take.
export function unsupportedToolError(
  message: string,
  publicReason: 'unadmitted-tool' | 'unadmitted-nested-tool' | 'web-search-unsupported' | 'tool-requires-best-effort' | 'hosted-tool-choice-auto-only',
  index: number,
  tool: ToolDefinition,
): CompiledGroupError {
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest', publicTool: { index, type: tool.type },
    publicReason: declaredToolFamily(tool.type)?.capabilityId === 'tools.web-search' ? 'web-search-unsupported' : publicReason,
  });
}

// A top-level tool is named by its index; one replayed in an input item, by its path.
export function unsupportedDeclarationError(
  message: string,
  publicReason: 'unadmitted-tool' | 'unadmitted-nested-tool',
  declaration: ToolDeclaration,
): CompiledGroupError {
  return declaration.index === undefined
    ? unsupportedToolControl(message, declaration.path, declaration.tool.type)
    : unsupportedToolError(message, publicReason, declaration.index, declaration.tool);
}

export function searchRefusal(error: unknown): error is CompiledGroupError {
  return error instanceof CompiledGroupError && (error.publicReason === 'web-search-unsupported' || error.publicReason === 'cached-web-search-only');
}

export function admissionRefusalCode(error: unknown): string {
  if (error instanceof FidelityError) return 'fidelity_unsupported';
  if (error instanceof CompiledGroupError) return error.publicReason ?? (error.kind === 'Request' ? 'invalid_request' : 'unsupported_request');
  return 'refused';
}

// A Request refusal can be candidate-specific too (a control only one native
// protocol carries), so it skips like any other; a request malformed for
// every candidate still gets the first authored candidate's own refusal.
export function admissionRefusal(error: unknown): boolean {
  return error instanceof FidelityError
    || (error instanceof GatewayError && error.kind === 'CapabilityUnsupported')
    || (error instanceof CompiledGroupError && (error.kind === 'UnsupportedRequest' || error.kind === 'Request'));
}

/** A refusal raised before any native attempt: admission's, or core's request-phase fidelity check. */
export function preDispatchRefusal(error: unknown): boolean {
  return (error instanceof FidelityError && error.phase === 'request') || admissionRefusal(error);
}

const INPUT_MODALITY_REASONS = Object.freeze({
  'input.image': 'image-input-unsupported',
  'input.file': 'document-input-unsupported',
  'input.audio': 'audio-input-unsupported',
  'input.video': 'video-input-unsupported',
} as const);

// Availability can exclude the only member that accepts an input. In that
// case name the route, without disclosing members or claiming the model
// never accepts that input.
export function inputModalityRefusal(capabilityId: keyof typeof INPUT_MODALITY_REASONS) {
  return (group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): GatewayError => {
    const dialect = slice.providerDialectId;
    // A file of unknown type also requires image authority. Point the caller
    // to that reference only if it was the part that required the capability.
    const path = capabilityId === 'input.image' ? requestedInputPath(request, 'image')
      : capabilityId === 'input.file' ? requestedInputPath(request, 'file', dialect) : undefined;
    const reference = path !== undefined && requestedFileReferences(request).some((ref) =>
      ref.kind === 'file' && ref.path === `${path}.source`);
    return new CompiledInputModalityRefusal(INPUT_MODALITY_REASONS[capabilityId], group.group.publicModelId,
      capabilityId === 'input.file' ? requestedDocumentType(request, dialect) : undefined,
      reference ? 'file-reference' : group.group.capabilities.includes(capabilityId) ? 'route' : 'model');
  };
}

export type CompiledInputModalityReason = typeof INPUT_MODALITY_REASONS[keyof typeof INPUT_MODALITY_REASONS];

/** A refusal that names the public model addressed and the input it cannot take. */
export class CompiledInputModalityRefusal extends GatewayError {
  readonly publicReason: CompiledInputModalityReason;
  /** Catalogue authority, never caller text. */
  readonly publicModelId: string;
  /** A validated MIME token from the request, when one was declared. */
  readonly mediaType: string | undefined;

  readonly scope: 'model' | 'route' | 'file-reference';

  constructor(publicReason: CompiledInputModalityReason, publicModelId: string, mediaType?: string, scope: CompiledInputModalityRefusal['scope'] = 'model') {
    super('CapabilityUnsupported', 'request is not supported');
    this.publicReason = publicReason;
    this.publicModelId = publicModelId;
    this.mediaType = mediaType;
    this.scope = scope;
  }
}

export function isCompiledGroupError(error: unknown): error is CompiledGroupError {
  return error instanceof CompiledGroupError;
}
