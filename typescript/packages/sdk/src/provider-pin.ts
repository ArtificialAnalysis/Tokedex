import {
  CompiledProviderNotServedError,
  PROVIDER_PIN_HEADER,
  providerNotServedPublicMessage,
  ProviderPinError,
  intersectProviderPins,
  providerPin,
  providerPinFromHeader,
  servedDisclosure,
  type CompiledServingReceipt,
  type DisclosureIndex,
} from '@tokedex/engine';

/** The provider that served a call, as the `x-tokedex-provider` response headers name it. */
export interface Served {
  /** The provider ID, such as `fireworks`: a value the `providers` option can name. */
  readonly provider: string;
  /** The provider's own model ID. */
  readonly upstreamModel: string;
  /** The catalogue deployment that served. */
  readonly deployment?: string;
  /** The routing strategy that chose it, such as `routing.ordered.v1`. */
  readonly strategy?: string;
  /** Why the call used a different provider API from the preferred one. */
  readonly apiSelection?: string;
}

/**
 * The call named providers to serve it, and none of them can: a provider that
 * does not serve the model on this API, has no key, or does not hold the
 * conversation a follow-up continues. Raised the same way by an embedded
 * Router and a gateway; nothing was sent to a provider.
 */
export class ProviderNotServedError extends Error {
  readonly status = 422;
  readonly code = 'provider_not_served';

  constructor(
    message: string,
    /** The providers the call named. */
    readonly requested: readonly string[],
    /**
     * The providers that can serve this call as sent, each with a key here:
     * pin one of them, or drop the pin. Empty when none can; the message then
     * says what the providers that have keys refuse.
     */
    readonly providers: readonly string[],
  ) {
    super(message);
    this.name = 'ProviderNotServedError';
  }
}

/** The typed `providers` option, refused locally when it is not a list of provider ids. */
function typedPin(providers: readonly string[] | undefined): readonly string[] | undefined {
  if (providers === undefined) return undefined;
  if (!Array.isArray(providers)) throw new TypeError('providers must be a list of provider ids');
  try {
    return providerPin(providers);
  } catch (error) {
    if (error instanceof ProviderPinError) throw new TypeError(`providers must be provider ids, such as ['fireworks']: ${error.message}`);
    throw error;
  }
}

/**
 * The pin a call carries: its `providers` option, its `x-tokedex-provider`
 * header, or both, which narrow to their intersection. Two that share no
 * provider are refused here, before anything is sent. A header alone is read
 * as a gateway reads it.
 */
export function callProviderPin(providers: readonly string[] | undefined, header: string | null | undefined): readonly string[] | undefined {
  const typed = typedPin(providers);
  if (typed === undefined) return header === null || header === undefined ? undefined : providerPinFromHeader(header);
  const pinned = intersectProviderPins(typed, header === null || header === undefined ? undefined : headerPin(header));
  if (pinned !== undefined && pinned.length === 0) {
    throw new TypeError(`providers and ${PROVIDER_PIN_HEADER} name no provider in common`);
  }
  return pinned;
}

function headerPin(header: string): readonly string[] {
  try {
    return providerPinFromHeader(header)!;
  } catch (error) {
    if (error instanceof ProviderPinError) throw new TypeError(error.message);
    throw error;
  }
}

/** Who served, from the response headers a gateway sends with every served call. */
/** An embedded refusal of the call's own pin, as the caller sees it: the same error a gateway's raises. */
export function callerPinError(error: unknown): unknown {
  return error instanceof CompiledProviderNotServedError ? new ProviderNotServedError(providerNotServedPublicMessage(error), error.requested, error.providers) : error;
}

export function servedFromHeaders(headers: Headers): Served | undefined {
  const provider = headers.get('x-tokedex-provider');
  const upstreamModel = headers.get('x-tokedex-model');
  if (provider === null || upstreamModel === null) return undefined;
  const deployment = headers.get('x-tokedex-deployment');
  const strategy = headers.get('x-tokedex-strategy');
  const apiSelection = headers.get('x-tokedex-api-selection');
  return Object.freeze({ provider, upstreamModel, ...(apiSelection === null ? {} : { apiSelection }), ...(deployment === null ? {} : { deployment }), ...(strategy === null ? {} : { strategy }) });
}

/** Who served, from the receipt an embedded call's serving deployment issues. */
export function servedFromReceipt(index: DisclosureIndex, receipt: CompiledServingReceipt): Served | undefined {
  const served = servedDisclosure(index, receipt, undefined);
  if (served === undefined) return undefined;
  return Object.freeze({
    provider: served.provider, upstreamModel: served.model,
    ...(served.deployment === undefined ? {} : { deployment: served.deployment }),
    ...(served.strategy === undefined ? {} : { strategy: served.strategy }),
  });
}

/** A gateway's `provider_not_served` body, in any of its dialect envelopes. */
export function providerNotServedFrom(error: Readonly<Record<string, unknown>> | undefined, message: string, requested: readonly string[]): ProviderNotServedError | undefined {
  if (error === undefined) return undefined;
  const list = (value: unknown): readonly string[] | undefined => Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
  if (error.code === 'provider_not_served') return new ProviderNotServedError(message, requested, list(error.providers) ?? []);
  // Gemini's envelope carries the refusal as an ErrorInfo detail, its providers comma-separated.
  const details = Array.isArray(error.details) ? error.details as unknown[] : [];
  const info = details.find((detail): detail is { metadata?: { providers?: unknown } } => typeof detail === 'object' && detail !== null && (detail as { reason?: unknown }).reason === 'PROVIDER_NOT_SERVED');
  if (info === undefined) return undefined;
  const joined = info.metadata?.providers;
  return new ProviderNotServedError(message, requested, typeof joined === 'string' && joined !== '' ? joined.split(',') : []);
}
