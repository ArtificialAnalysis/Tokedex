import { ConfigurationError } from '@tokedex/core';
import {
  FidelityError,
  fidelityReport,
  mergeFidelityReports,
  type BinarySource,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityReport,
  type InputContentPart,
  type InputItem,
} from '@tokedex/core/ir';
import {
  anthropicContentHas,
  INPUT_MODALITIES,
  rawDocumentInImagePath,
  rawEncoding,
  rawInputPath,
  requestedInputPath,
  sentItems,
  wireModel,
  type InputModality,
} from './input-modalities.js';
import { REVIEWED_INPUT_MODALITIES } from './reviewed-input-modalities.generated.js';

export type { InputModality } from './input-modalities.js';

// A direct client's admission of image, document, audio and video input, from
// the catalogue's per-model authority as the SDK projection carries it. A
// compiled client's guard holds its deployment's authority instead.

/**
 * The input kinds the catalogue reviews for a model on a provider's wire, or
 * undefined when it reviews none. A wire may span ProviderAPIs (Vertex's
 * global and regional addresses); the catalogue serves a model on one of them.
 */
export function reviewedInputModalities(providerId: string, providerDialectId: string, model: string): { readonly kinds: readonly InputModality[]; readonly providerApiId: string } | undefined {
  const wire = REVIEWED_INPUT_MODALITIES.find((entry) => entry.providerId === providerId && entry.providerDialectId === providerDialectId && entry.models.has(model));
  const kinds = wire?.models.get(model);
  return wire === undefined || kinds === undefined ? undefined : { kinds, providerApiId: wire.providerApiId };
}

const FEATURES: Readonly<Record<InputModality, { readonly code: string; readonly feature: string }>> = {
  image: { code: 'provider.image_input.unsupported', feature: 'image input' },
  file: { code: 'provider.document_input.unsupported', feature: 'document input' },
  audio: { code: 'provider.audio_input.unsupported', feature: 'audio input' },
  video: { code: 'provider.video_input.unsupported', feature: 'video input' },
};

/**
 * How a client admits image, document, audio and video input:
 * - a model the catalogue reviews under `providerId` on this dialect takes
 *   exactly the kinds it reviews, whatever the client declares;
 * - any other model takes the kinds the client declares;
 * - with nothing declared, `unreviewed: 'refuse'` sends such a model no
 *   such input, and `'encoder'` leaves it to the encoder and the upstream.
 */
export interface InputModalityPolicy {
  /** The provider the catalogue reviews this client's models under; absent for a client it does not review. */
  readonly providerId?: string;
  readonly providerDialectId: string;
  /** The `providerOptions.other` namespace the encoder merges onto its body, when not the dialect's own. */
  readonly other?: string;
  readonly declared?: readonly InputModality[];
  readonly unreviewed: 'refuse' | 'encoder';
  /** The model id the catalogue reviews, for a client that accepts aliases. */
  readonly reviewedModel?: (model: string) => string;
  /**
   * Whether the wire reads a raw image part only as an image, so a document
   * declared in one is refused whatever the model may take: OpenAI's own Chat
   * Completions, which carries a PDF in a `file` part.
   */
  readonly imagePartsHoldImages?: boolean;
}

/** A client's declared kinds, which must be distinct reviewed names, frozen against later change. */
export function declaredInputModalities(value: unknown, owner: string): readonly InputModality[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((kind) => !INPUT_MODALITIES.includes(kind as InputModality)) || new Set(value).size !== value.length) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `${owner}: inputModalities must list distinct kinds from ${INPUT_MODALITIES.join(', ')}` });
  }
  return Object.freeze([...value] as InputModality[]);
}

interface InputAuthority {
  readonly accepted: ReadonlySet<InputModality>;
  readonly reason: (feature: string) => string;
}

/** What a model may be sent on this route, or undefined when the encoder alone decides. */
function inputAuthority(policy: InputModalityPolicy, model: string): InputAuthority | undefined {
  const reviewed = policy.providerId === undefined ? undefined : reviewedInputModalities(policy.providerId, policy.providerDialectId, policy.reviewedModel?.(model) ?? model);
  if (reviewed !== undefined) {
    return { accepted: new Set(reviewed.kinds), reason: (feature) => `the catalogue does not admit ${feature} for ${model} on ${reviewed.providerApiId}` };
  }
  if (policy.declared !== undefined) {
    return { accepted: new Set(policy.declared), reason: (feature) => `${model} has no reviewed input authority, and this client's inputModalities do not declare ${feature}` };
  }
  return policy.unreviewed === 'encoder' ? undefined
    : { accepted: new Set(), reason: (feature) => `${model} has no reviewed input authority; declare inputModalities on the client to send it ${feature}` };
}

function authorityIssues(authority: InputAuthority | undefined, locate: (kind: InputModality) => string | undefined): FidelityIssue[] {
  if (authority === undefined) return [];
  return INPUT_MODALITIES.flatMap((kind): FidelityIssue[] => {
    if (authority.accepted.has(kind)) return [];
    const path = locate(kind);
    if (path === undefined) return [];
    const { code, feature } = FEATURES[kind];
    return [{ code, path, feature, fidelity: 'unsupported', reason: authority.reason(feature) }];
  });
}

/**
 * Request-phase issues for the input kinds this route cannot take, one per
 * kind at the first place the wire body carries it. `conversation` marks a
 * Chat-lane encoding, whose raw fields replace the ones the encoder writes:
 * the request's attachments in a replaced field are never sent, and so are
 * not judged.
 */
export function inputModalityIssues(request: CanonicalResponseRequest, policy: InputModalityPolicy, options: { readonly conversation?: boolean } = {}): FidelityIssue[] {
  const encoding = rawEncoding(policy.providerDialectId, {
    ...(options.conversation === true ? { conversation: true } : {}),
    ...(policy.other !== undefined ? { other: policy.other } : {}),
  });
  const sent = sentItems(request, encoding);
  // Authority is the model's the wire names, which a passthrough may change.
  const issues = authorityIssues(inputAuthority(policy, wireModel(request, encoding)), (kind) => requestedInputPath(request, kind, policy.providerDialectId, sent) ?? rawInputPath(request, encoding, kind));
  const misplaced = policy.imagePartsHoldImages === true ? rawDocumentInImagePath(request, encoding) : undefined;
  return misplaced === undefined ? issues : [...issues, {
    code: 'provider.document_input.in_image_url',
    path: misplaced,
    feature: 'document in image_url (send it in a file part)',
    fidelity: 'unsupported',
    reason: 'an image_url part carries only an image, whatever the model accepts; send a document in a file part',
  }];
}

/** Refuses, before dispatch, a request carrying input this route cannot take. */
export function refuseUnsupportedInput(request: CanonicalResponseRequest, policy: InputModalityPolicy, options: { readonly conversation?: boolean } = {}): void {
  const issues = inputModalityIssues(request, policy, options);
  if (issues.length > 0) throw new FidelityError(issues, 'request');
}

/** A provider analysis with this route's input refusals added. */
export function withInputModalityIssues<T extends FidelityReport>(analysis: T, request: CanonicalResponseRequest, policy: InputModalityPolicy | undefined, options: { readonly conversation?: boolean } = {}): T {
  const issues = policy === undefined ? [] : inputModalityIssues(request, policy, options);
  return issues.length === 0 ? analysis : { ...analysis, ...mergeFidelityReports(analysis, fidelityReport(issues, analysis.policy)) };
}

const CHAT_PART_TYPES: Readonly<Record<string, InputContentPart['type']>> = { image: 'input_image', audio: 'input_audio', file: 'input_file', video: 'input_video' };

/** A `ChatRequest` binary source as canonical, keeping the MIME it declares; bytes need no data to be classified. */
function canonicalSource(source: unknown): BinarySource | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  const value = source as { readonly type?: unknown; readonly url?: unknown; readonly mediaType?: unknown; readonly data?: unknown; readonly fileId?: unknown };
  const mediaType = typeof value.mediaType === 'string' ? value.mediaType : undefined;
  if (value.type === 'url' && typeof value.url === 'string') return { type: 'url', url: value.url, ...(mediaType !== undefined ? { mediaType } : {}) };
  if (value.type === 'file_id' && typeof value.fileId === 'string') return { type: 'file_id', fileId: value.fileId, ...(mediaType !== undefined ? { mediaType } : {}) };
  return mediaType === undefined ? undefined : { type: 'base64', mediaType, data: typeof value.data === 'string' ? value.data : '' };
}

/**
 * The attachments of `ChatRequest` messages as canonical input, item for
 * message and part for part, so each is classified by the MIME its caller
 * declared, which a native translation may not carry.
 */
function chatMessagesAsInput(messages: readonly unknown[]): InputItem[] {
  return messages.map((message): InputItem => {
    const content = typeof message === 'object' && message !== null ? (message as { readonly content?: unknown }).content : undefined;
    const parts = (Array.isArray(content) ? content : []).map((part: unknown): InputContentPart => {
      const value = (typeof part === 'object' && part !== null ? part : {}) as { readonly type?: unknown; readonly source?: unknown; readonly filename?: unknown };
      const type = typeof value.type === 'string' ? CHAT_PART_TYPES[value.type] : undefined;
      const source = canonicalSource(value.source);
      if (type === undefined || source === undefined) return { type: 'input_text', text: '' };
      return { type, source, ...(type === 'input_file' && typeof value.filename === 'string' ? { filename: value.filename } : {}) } as InputContentPart;
    });
    return { type: 'message', role: 'user', content: parts };
  });
}

/**
 * Issues for a Messages body built outside the canonical encoder, by the
 * `ChatRequest` translator: its attachments as the caller declared them, and
 * what the body it sends carries, whatever provider options it merged in, for
 * the model that body names.
 */
export function anthropicBodyInputIssues(
  body: { readonly model?: unknown; readonly system?: unknown; readonly messages?: unknown },
  request: { readonly model: string; readonly messages?: readonly unknown[] },
  policy: InputModalityPolicy,
): FidelityIssue[] {
  const model = typeof body.model === 'string' ? body.model : request.model;
  const declared: CanonicalResponseRequest = { model, input: chatMessagesAsInput(request.messages ?? []) };
  const messages: readonly unknown[] = Array.isArray(body.messages) ? body.messages : [];
  return authorityIssues(inputAuthority(policy, model), (kind) => {
    const asDeclared = requestedInputPath(declared, kind, policy.providerDialectId);
    if (asDeclared !== undefined) return asDeclared.replace(/^\$\.input\[/u, '$.messages[');
    if (anthropicContentHas(body.system, kind)) return '$.system';
    const index = messages.findIndex((message) => typeof message === 'object' && message !== null && anthropicContentHas((message as { readonly content?: unknown }).content, kind));
    return index < 0 ? undefined : `$.messages[${index}].content`;
  });
}
