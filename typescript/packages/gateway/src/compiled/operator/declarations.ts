// Operator-declared models: the unreviewed tier. A declaration comes from the
// admin configuration or a `--config` file; either way it is narrowed here, so
// both paths apply the same rules.

import { validateOperatorBaseUrl, OperatorOriginError, type OperatorOrigin, type OperatorOriginPolicy } from './address-policy.js';
import type { OperatorCredentialReference, OperatorInput, OperatorProtocol, ProviderHostedProtocol, ProviderHostedTemplate } from '@tokedex/custom-models';
import { OPERATOR_INPUTS, OPERATOR_MESSAGES_API_VERSION, ProviderHostedError, assertProviderHostedModelId, installedProviderHostedShadow, installedProviderHostedTemplate, isOperatorProtocol, isProviderHostedProtocol } from '@tokedex/custom-models';
import { parsePriceCardInput, PriceCardError } from '@tokedex/provider-configuration/pricing';
import { assertOperatorCredential, OperatorCredentialError } from './credentials.js';
import { parsePublicModelId } from '../public-model-id.js';
import { narrowOperatorQualification, type OperatorQualification } from './qualification-state.js';

/** Flat endpoint-specific rates, or an explicit declaration that all token usage is free. */
/**
 * A custom model's own price: explicit free, or flat rates in USD per million
 * tokens. Cache rates are optional: a cache read left out is charged at the
 * input rate, a cache write at the input rate, and an hour-long write at the
 * cache write rate.
 */
export type OperatorDeclaredPrice = { readonly free: true } | OperatorDeclaredRates;
export interface OperatorDeclaredRates {
  readonly input: string;
  readonly output: string;
  readonly cachedInput?: string;
  readonly cacheWrite?: string;
  readonly cacheWriteLong?: string;
}
/** The rates a declared price may name. */
export const OPERATOR_PRICE_RATES = ['input', 'output', 'cachedInput', 'cacheWrite', 'cacheWriteLong'] as const;

export interface OperatorModelDeclaration {
  readonly publicModelId: string;
  /**
   * A catalogue provider that serves the model through its reviewed API. Its
   * base URL, protocol (when the provider has one) and key are that API's, so
   * an author gives none of them; `baseUrl` and `credential` are derived.
   */
  readonly provider?: string;
  /** Inputs beyond text a provider-hosted model accepts. */
  readonly inputs?: readonly OperatorInput[];
  readonly baseUrl: string;
  readonly upstreamModelId: string;
  readonly protocol: ProviderHostedProtocol;
  readonly implicitProtocol?: boolean;
  readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: number };
  /**
   * Fixed headers sent with every request to a model on a server URL, by lower-case name. Administrators
   * can read them back, so they never hold a credential.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** The header that carries the conversation's session ID to a model on a server URL. */
  readonly sessionHeader?: string;
  readonly price?: OperatorDeclaredPrice;
  /** Server-owned qualification record; accepted from storage, never authored in an add/edit request. */
  readonly qualification?: OperatorQualification;
  /** Omitted: the upstream is called without an Authorization header. */
  readonly credential?: OperatorCredentialReference;
  readonly listed: boolean;
}

export type OperatorModelProblemCode =
  | 'invalid_declaration'
  | 'credential_not_allowed'
  | 'origin_not_allowed'
  | 'reserved_public_model_id'
  | 'duplicate_public_model_id'
  | 'reviewed_address_collision'
  | 'qualification_required'
  | 'stale_qualification'
  | 'operator_compile_failed';

/** One reason a custom model was refused or disabled, reported identically by the admin API, `--config` and readiness. */
export interface OperatorModelProblem {
  /** Position in the declared list; -1 when the list itself is at fault. */
  readonly index: number;
  readonly publicModelId?: string;
  readonly code: OperatorModelProblemCode;
  readonly message: string;
}

/** Declarations that break a rule checkable from the declarations alone. The whole list is refused. */
export class OperatorDeclarationError extends Error {
  constructor(readonly problems: readonly OperatorModelProblem[]) {
    super(`custom models refused: ${problems.map((problem) => `${problem.publicModelId ?? `entry ${problem.index}`}: ${problem.message}`).join('; ')}`);
    this.name = 'OperatorDeclarationError';
  }
}

export interface AdmittedOperatorModel {
  readonly declaration: OperatorModelDeclaration;
  /** Only server-URL models use operator-controlled egress. */
  readonly origin?: OperatorOrigin;
}

const DECLARATION_KEYS = new Set(['publicModelId', 'baseUrl', 'upstreamModelId', 'protocol', 'messages', 'headers', 'sessionHeader', 'credential', 'listed', 'price', 'qualification']);
const PROVIDER_DECLARATION_KEYS = new Set(['publicModelId', 'provider', 'upstreamModelId', 'protocol', 'messages', 'inputs', 'listed', 'price', 'qualification']);
export const RESERVED_ADDRESS_PREFIX = 'aa/';

// The upstream model id is disclosed in a response header. Visible ASCII is
// the portable subset a header carries exactly; an inner space is kept and
// one at either end is dropped.
const UPSTREAM_MODEL_ID_MAX_LENGTH = 512;
const HEADER_EXACT = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u;

const MAX_HEADERS = 16;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 1024;
const HEADER_NAME = /^[a-z0-9][a-z0-9_-]*$/u;
// Set by the gateway, its provider client or the connection itself.
const GATEWAY_HEADER = /^(?:authorization|api-key|x-api-key|cookie|set-cookie|accept|accept-encoding|anthropic-(?:beta|version)|connection|content-.*|expect|forwarded|host|keep-alive|proxy-.*|sec-.*|te|trailer|transfer-encoding|upgrade|via|x-forwarded-.*|x-tokedex-.*)$/u;
const CREDENTIAL_HEADER = /(?:^|[-_])(?:auth|authorization|cookie|credentials?|key|apikey|password|secret|token)(?:[-_]|$)/u;

function headerNameProblem(name: string): string | undefined {
  if (name.length > MAX_HEADER_NAME_LENGTH || !HEADER_NAME.test(name)) return 'must be a header name of letters, digits, hyphens and underscores';
  if (GATEWAY_HEADER.test(name)) return 'cannot name a header the gateway sets itself';
  return undefined;
}

/** The fixed headers by lower-case name, absent when none are declared, or why they are refused. */
function narrowHeaders(value: unknown): Readonly<Record<string, string>> | undefined | string {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return 'headers must be an object of header names and values';
  const entries = Object.entries(value).map(([name, header]) => [name.toLowerCase(), header] as const);
  if (entries.length > MAX_HEADERS) return `headers accepts at most ${MAX_HEADERS} entries`;
  const headers = new Map<string, string>();
  for (const [name, header] of entries) {
    const problem = headerNameProblem(name);
    if (problem !== undefined) return `each name in headers ${problem}`;
    if (CREDENTIAL_HEADER.test(name)) return 'headers cannot hold a credential; use credential for the server\'s key';
    if (headers.has(name)) return 'headers names a header twice; names ignore case';
    if (typeof header !== 'string' || header.length > MAX_HEADER_VALUE_LENGTH || !HEADER_EXACT.test(header)) {
      return `each value in headers must be 1 to ${MAX_HEADER_VALUE_LENGTH} visible ASCII characters, with no space at either end`;
    }
    headers.set(name, header);
  }
  return headers.size === 0 ? undefined : Object.freeze(Object.fromEntries(headers));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Stored entries remain opaque until admission; even malformed entries stay removable. */
export function storedOperatorModelId(value: unknown): string | undefined {
  return isRecord(value) && typeof value['publicModelId'] === 'string' ? value['publicModelId'] : undefined;
}

export function operatorDeclarationProvider(value: unknown): string | undefined {
  return isRecord(value) && typeof value['provider'] === 'string' ? value['provider'] : undefined;
}

function narrowCredential(value: unknown): OperatorCredentialReference | string {
  if (!isRecord(value)) return 'credential must be an object naming custody, environment, provider or pool';
  const keys = Object.keys(value);
  if (keys.length !== 1 || (keys[0] !== 'custody' && keys[0] !== 'environment' && keys[0] !== 'provider' && keys[0] !== 'pool')) {
    return 'credential must name exactly one of custody, environment, provider or pool; inline keys are not accepted';
  }
  const name = value[keys[0]];
  if (typeof name !== 'string') return 'credential name must be a string';
  return keys[0] === 'provider' ? { provider: name } : keys[0] === 'pool' ? { pool: name } : keys[0] === 'custody' ? { custody: name } : { environment: name };
}

/** A provider-hosted model's protocol and base URL, from the provider's reviewed API. */
function providerHosted(provider: unknown, protocol: unknown): ProviderHostedTemplate | string {
  if (typeof provider !== 'string' || provider.length === 0) return 'provider must name a catalogue provider';
  if (protocol !== undefined && !isProviderHostedProtocol(protocol)) return 'protocol must name a supported provider API';
  try {
    return installedProviderHostedTemplate(provider, protocol);
  } catch (error) {
    if (error instanceof ProviderHostedError) return error.message;
    throw error;
  }
}

/**
 * Shape-check one declaration; the policy checks run in `narrowOperatorDeclarations`.
 *
 * A provider-hosted declaration names `provider` in place of `baseUrl` and
 * `credential`, and is narrowed to the same shape with both derived. A model
 * on a server URL that borrows a provider's key (`credential: {provider}`)
 * stays a server-URL model.
 */
export function narrowOperatorDeclaration(value: unknown): OperatorModelDeclaration | string {
  if (!isRecord(value)) return 'declaration must be an object';
  const hostedForm = value['provider'] !== undefined;
  const unknown = Object.keys(value).filter((key) => !(hostedForm ? PROVIDER_DECLARATION_KEYS : DECLARATION_KEYS).has(key));
  if (unknown.length > 0) {
    return hostedForm && unknown.some((key) => key === 'baseUrl' || key === 'credential')
      ? 'a provider-hosted custom model takes its base URL and key from its provider; omit baseUrl and credential'
      : 'unknown fields are not accepted in a custom model declaration';
  }
  const { upstreamModelId, credential, listed, messages, price, qualification } = value;
  const publicModelId = parsePublicModelId(value['publicModelId']);
  if (!publicModelId.success) return `publicModelId ${publicModelId.problem}`;
  const provider = hostedForm ? value['provider'] : undefined;
  let protocol = value['protocol'];
  let baseUrl = value['baseUrl'];
  if (provider !== undefined) {
    const hosted = providerHosted(provider, protocol);
    if (typeof hosted === 'string') return hosted;
    // Said at save time, by name: the catalogue model is the one to call.
    const shadowed = typeof upstreamModelId === 'string' ? installedProviderHostedShadow(provider as string, upstreamModelId) : undefined;
    if (shadowed !== undefined) return `provider ${String(provider)} already serves ${String(upstreamModelId)} as catalogue model ${shadowed}; call that model instead`;
    if (typeof upstreamModelId === 'string') {
      try { assertProviderHostedModelId(hosted, upstreamModelId); }
      catch (error) { if (error instanceof ProviderHostedError) return error.message; throw error; }
    }
    protocol = hosted.protocol;
    baseUrl = hosted.deployment.providerApiOrigin;
  }
  let inputs: readonly OperatorInput[] | undefined;
  if (value['inputs'] !== undefined) {
    const declared = value['inputs'];
    if (!Array.isArray(declared) || declared.some((input) => !(OPERATOR_INPUTS as readonly unknown[]).includes(input)) || new Set(declared).size !== declared.length) {
      return `inputs must list distinct values from ${OPERATOR_INPUTS.join(', ')}`;
    }
    inputs = Object.freeze([...declared] as OperatorInput[]);
  }
  if (typeof baseUrl !== 'string') return 'baseUrl must be a string';
  if (typeof upstreamModelId !== 'string' || upstreamModelId.length > UPSTREAM_MODEL_ID_MAX_LENGTH || !HEADER_EXACT.test(upstreamModelId)) {
    return `upstreamModelId must be 1 to ${UPSTREAM_MODEL_ID_MAX_LENGTH} visible ASCII characters, with no space at either end`;
  }
  if (listed !== undefined && typeof listed !== 'boolean') return 'listed must be a boolean';
  if (!isProviderHostedProtocol(protocol) || (provider === undefined && !isOperatorProtocol(protocol))) return 'protocol must name Chat Completions, Responses or Messages';
  let messageProfile: OperatorModelDeclaration['messages'];
  if (protocol === 'anthropic.messages' && (provider === undefined || messages !== undefined)) {
    // Server URLs need their own profile. For hosted models it is an optional configured ceiling.
    const apiVersion = isRecord(messages) && provider !== undefined && messages['apiVersion'] === undefined ? OPERATOR_MESSAGES_API_VERSION : isRecord(messages) ? messages['apiVersion'] : undefined;
    if (!isRecord(messages) || Object.keys(messages).some((key) => key !== 'apiVersion' && key !== 'maxOutputTokens')
      || apiVersion !== OPERATOR_MESSAGES_API_VERSION
      || typeof messages['maxOutputTokens'] !== 'number' || !Number.isSafeInteger(messages['maxOutputTokens'])
      || messages['maxOutputTokens'] < 1 || messages['maxOutputTokens'] > 1_000_000) {
      return `Messages requires installed apiVersion ${OPERATOR_MESSAGES_API_VERSION} and maxOutputTokens from 1 to 1000000`;
    }
    messageProfile = Object.freeze({ apiVersion, maxOutputTokens: messages['maxOutputTokens'] });
  } else if (messages !== undefined) return 'messages profile requires the Messages protocol';
  const headers = narrowHeaders(value['headers']);
  if (typeof headers === 'string') return headers;
  let sessionHeader: string | undefined;
  if (value['sessionHeader'] !== undefined) {
    if (typeof value['sessionHeader'] !== 'string') return 'sessionHeader must be a string';
    sessionHeader = value['sessionHeader'].toLowerCase();
    const problem = headerNameProblem(sessionHeader);
    if (problem !== undefined) return `sessionHeader ${problem}`;
    if (headers !== undefined && Object.hasOwn(headers, sessionHeader)) return 'sessionHeader cannot also be one of headers';
  }
  let declaredPrice: OperatorDeclaredPrice | undefined;
  if (price !== undefined) {
    if (!isRecord(price)) return 'price must declare explicit free or flat input and output USD per million tokens';
    if (price['free'] === true && Object.keys(price).length === 1) declaredPrice = Object.freeze({ free: true });
    else {
      if (Object.keys(price).some((key) => !(OPERATOR_PRICE_RATES as readonly string[]).includes(key))) {
        return 'price accepts only explicit free or flat input and output rates, with optional cachedInput, cacheWrite and cacheWriteLong';
      }
      try {
        const parsed = parsePriceCardInput(price);
        if (Number(parsed.input) === 0 && Number(parsed.output) === 0) return 'zero input and output rates require explicit free';
        declaredPrice = Object.freeze(Object.fromEntries(OPERATOR_PRICE_RATES.flatMap((rate) => (parsed[rate] === undefined ? [] : [[rate, parsed[rate]]]))) as unknown as OperatorDeclaredRates);
      } catch (error) {
        if (!(error instanceof PriceCardError)) throw error;
        return 'price requires canonical nonnegative decimal USD per million token rates';
      }
    }
  }
  const evidence = qualification === undefined ? undefined : narrowOperatorQualification(qualification);
  if (typeof evidence === 'string') return evidence;
  let reference: OperatorCredentialReference | undefined = provider === undefined ? undefined : { provider: provider as string };
  if (credential !== undefined && provider === undefined) {
    const narrowed = narrowCredential(credential);
    if (typeof narrowed === 'string') return narrowed;
    reference = narrowed;
  }
  return Object.freeze({ publicModelId: publicModelId.data, ...(provider === undefined ? {} : { provider: provider as string }),
    ...(inputs === undefined ? {} : { inputs }), baseUrl, upstreamModelId, protocol,
    ...(provider !== undefined && value['protocol'] === undefined ? { implicitProtocol: true } : {}),
    ...(messageProfile === undefined ? {} : { messages: messageProfile }),
    ...(headers === undefined ? {} : { headers }),
    ...(sessionHeader === undefined ? {} : { sessionHeader }),
    ...(declaredPrice === undefined ? {} : { price: declaredPrice }),
    ...(evidence === undefined ? {} : { qualification: Object.freeze(evidence) }),
    ...(reference === undefined ? {} : { credential: Object.freeze(reference) }), listed: listed ?? true });
}

/**
 * A narrowed declaration as it is stored: a provider-hosted model keeps its
 * authored form, without the base URL and key its provider supplies, so a
 * later change to that provider's reviewed API reaches it.
 */
export function storedOperatorDeclaration(declaration: OperatorModelDeclaration): OperatorModelDeclaration | Omit<OperatorModelDeclaration, 'baseUrl' | 'credential' | 'protocol'> {
  if (declaration.provider === undefined) return declaration;
  const { baseUrl: _baseUrl, credential: _credential, implicitProtocol, protocol, ...stored } = declaration;
  return implicitProtocol ? stored : { ...stored, protocol };
}

export interface OperatorDeclarationContext {
  readonly policy: OperatorOriginPolicy;
  /** Credential names reviewed serving reads; see `reviewedCredentialNames`. */
  readonly reservedCredentialNames: ReadonlySet<string>;
  /** False in store-free `--config` mode. */
  readonly custody: boolean;
  /** Host-owned admitted mapping; absent hosts cannot accept provider references. */
  readonly providerCredential?: (declaration: OperatorModelDeclaration) => void;
}

/** Public model ids compare as this key: NFKC, then lower case. */
export const publicModelIdKey = (publicModelId: string) => publicModelId.normalize('NFKC').toLowerCase();

type DeclarationIdentity = Pick<OperatorModelDeclaration, 'publicModelId' | 'provider' | 'listed'>;

/** Address identity is shared; a provider owns at most one deployment on that address. */
export function operatorDeclarationConflict(existing: DeclarationIdentity, added: DeclarationIdentity): string | undefined {
  if (publicModelIdKey(existing.publicModelId) !== publicModelIdKey(added.publicModelId)) return undefined;
  const duplicate = `publicModelId ${added.publicModelId} is declared more than once`;
  if (existing.provider === undefined || added.provider === undefined) return duplicate;
  if (existing.provider === added.provider) return `${duplicate} on provider ${added.provider}`;
  if (existing.publicModelId !== added.publicModelId) return 'providers of a custom model must use the same spelling for its public model ID';
  if (existing.listed !== added.listed) return 'providers of a custom model must agree on whether it is listed';
  return undefined;
}

/** A qualification checks the model through a public API with a reviewed projection. */
export function operatorQualificationProtocol(declaration: Pick<OperatorModelDeclaration, 'protocol'>): OperatorProtocol {
  return isOperatorProtocol(declaration.protocol) ? declaration.protocol : 'openai.responses';
}

/**
 * Narrow a declared list and apply every rule checkable from the declarations
 * alone: schema, credential allowlist, URL policy, reserved and duplicate ids.
 * Any failure refuses the whole input, naming every problem: at `--config`
 * boot that stops the start. Stored entries use independent inspection; an
 * admin edit passes only the entry it adds.
 */
export function narrowOperatorDeclarations(input: unknown, context: OperatorDeclarationContext): readonly AdmittedOperatorModel[] {
  const result = inspectOperatorDeclarations(input, context);
  if (result.disabled.length > 0) throw new OperatorDeclarationError(result.disabled);
  return result.admitted;
}

/** Inspect stored entries independently; invalid entries never disable valid peers. */
export function inspectOperatorDeclarations(input: unknown, context: OperatorDeclarationContext): OperatorAdmission {
  if (!Array.isArray(input)) throw new OperatorDeclarationError([{ index: -1, code: 'invalid_declaration', message: 'custom models must be a list' }]);
  const problems: OperatorModelProblem[] = [];
  const models: { readonly index: number; readonly model: AdmittedOperatorModel }[] = [];
  input.forEach((entry: unknown, index) => {
    const declaration = narrowOperatorDeclaration(entry);
    if (typeof declaration === 'string') {
      const publicModelId = isRecord(entry) && typeof entry['publicModelId'] === 'string' ? entry['publicModelId'] : undefined;
      problems.push({ index, ...(publicModelId === undefined ? {} : { publicModelId }), code: 'invalid_declaration', message: declaration });
      return;
    }
    const problem = (code: OperatorModelProblemCode, message: string): void => {
      problems.push({ index, publicModelId: declaration.publicModelId, code, message });
    };
    if (publicModelIdKey(declaration.publicModelId).startsWith(RESERVED_ADDRESS_PREFIX)) {
      problem('reserved_public_model_id', 'publicModelId may not start with aa/, which is reserved for managed models');
      return;
    }
    if (declaration.credential !== undefined) {
      try {
        if (('provider' in declaration.credential || 'pool' in declaration.credential) && context.providerCredential !== undefined) context.providerCredential(declaration);
        else assertOperatorCredential(declaration.credential, context.reservedCredentialNames, { custody: context.custody });
      } catch (error) {
        if (!(error instanceof OperatorCredentialError)) throw error;
        problem('credential_not_allowed', error.message);
        return;
      }
    }
    try {
      const origin = declaration.provider === undefined ? validateOperatorBaseUrl(declaration.baseUrl, context.policy) : undefined;
      models.push({ index, model: Object.freeze({ declaration, ...(origin === undefined ? {} : { origin }) }) });
    } catch (error) {
      if (!(error instanceof OperatorOriginError)) throw error;
      problem('origin_not_allowed', error.message);
    }
  });
  const byPublicId = new Map<string, OperatorModelDeclaration[]>();
  for (const { model } of models) {
    const key = publicModelIdKey(model.declaration.publicModelId);
    const declarations = byPublicId.get(key) ?? [];
    declarations.push(model.declaration);
    byPublicId.set(key, declarations);
  }
  for (const { index, model } of models) {
    const all = byPublicId.get(publicModelIdKey(model.declaration.publicModelId)) ?? [];
    const message = all.filter((other) => other !== model.declaration).map((other) => operatorDeclarationConflict(other, model.declaration)).find((conflict) => conflict !== undefined);
    if (message !== undefined) problems.push({ index, publicModelId: model.declaration.publicModelId, code: 'duplicate_public_model_id', message });
  }
  const disabled = [...problems].sort((left, right) => left.index - right.index);
  const rejected = new Set(disabled.map(({ index }) => index));
  return { admitted: models.filter(({ index }) => !rejected.has(index)).map(({ model }) => model), disabled };
}

export interface OperatorAdmission {
  readonly admitted: readonly AdmittedOperatorModel[];
  readonly disabled: readonly OperatorModelProblem[];
}

/**
 * Hold valid declarations against the installed reviewed addresses. Reviewed
 * serving always wins: a custom model whose id matches a reviewed id or alias
 * on any dialect, ignoring case, is disabled and named.
 */
export function admitOperatorAddresses(models: readonly AdmittedOperatorModel[], reviewedAddresses: Iterable<string>): OperatorAdmission {
  const reviewed = new Set([...reviewedAddresses].map(publicModelIdKey));
  const admitted: AdmittedOperatorModel[] = [];
  const disabled: OperatorModelProblem[] = [];
  models.forEach((model, index) => {
    if (reviewed.has(publicModelIdKey(model.declaration.publicModelId))) {
      disabled.push({ index, publicModelId: model.declaration.publicModelId, code: 'reviewed_address_collision', message: `publicModelId ${model.declaration.publicModelId} is served by a reviewed model or alias` });
    } else {
      admitted.push(model);
    }
  });
  return { admitted, disabled };
}
