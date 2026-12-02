// The value rules every User Management surface checks alike: display names,
// tags, identity-provider ids, model ids and bounded integers. Surfaces word
// their own refusals, so these are predicates; only the display-name refusal
// reads the same for the contract and the workspaces model, and that one is
// shared whole.

import { invalid } from './http.js';

/** C0, DEL and C1 control characters, refused in any one-line value. */
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
/** The same less the line feed, for free text that may wrap. */
export const TEXT_CONTROL_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

export const TAG_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,31}$/;
export const MAX_TAGS = 16;
/** An identity provider's id, as the providers file names it and a workspace binding names it back. */
export const IDENTITY_PROVIDER_ID_PATTERN = /^[a-z0-9-]{1,32}$/;
export const MODEL_ID_MAX = 256;
/** How many models one allow-list may name. */
export const MAX_ALLOWED_MODELS = 256;

/** 1 to `max` characters, no control characters, no surrounding spaces. */
export function isDisplayName(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !CONTROL_CHARACTERS.test(value) && value.trim() === value;
}

export function displayNameOf(raw: unknown, param: string, max: number): string {
  if (!isDisplayName(raw, max)) throw invalid(param, `${param} must be 1 to ${max} characters with no control characters or surrounding spaces`);
  return raw;
}

export function isTag(value: unknown): value is string {
  return typeof value === 'string' && TAG_PATTERN.test(value);
}

/** At most `MAX_TAGS` tags, none repeated. */
export function isTagList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= MAX_TAGS && value.every(isTag) && isDistinct(value);
}

export function isIdentityProviderId(value: unknown): value is string {
  return typeof value === 'string' && IDENTITY_PROVIDER_ID_PATTERN.test(value);
}

/** An upstream provider's id, as the provider configuration spells one (`ProviderIdSchema`); not an identity provider's. */
export const UPSTREAM_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function isUpstreamProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && UPSTREAM_PROVIDER_ID_PATTERN.test(value);
}

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MODEL_ID_MAX;
}

export function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function isDistinct(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}
