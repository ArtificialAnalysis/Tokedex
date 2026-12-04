import type { PlaygroundEndpoint } from '../../src/client.js';

interface PlaygroundModelSelection {
  readonly model: string;
  readonly endpoint: PlaygroundEndpoint;
  /** The provider the draft names in `x-tokedex-provider`; blank for any. */
  readonly provider: string;
}

const PROVIDER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/** Only link API formats that the Playground can actually submit; `provider` drafts a request pinned to it. */
export function playgroundModelHref(publicModelId: string, clientDialectId: string, provider?: string): string | null {
  const endpoint = clientDialectId === 'openai.chat-completions' ? 'chat'
    : clientDialectId === 'openai.responses' ? 'responses'
      : clientDialectId === 'anthropic.messages' ? 'messages' : null;
  if (endpoint === null || publicModelId.trim() === '') return null;
  return `/playground/?${new URLSearchParams({ model: publicModelId, endpoint, ...(provider === undefined ? {} : { provider }) })}`;
}

/** Query parameters select a draft; they never authorize an inference request. */
export function playgroundModelSelection(search: string): PlaygroundModelSelection | null {
  const params = new URLSearchParams(search);
  const models = params.getAll('model');
  const endpoints = params.getAll('endpoint');
  const providers = params.getAll('provider');
  if (models.length !== 1 || endpoints.length !== 1 || !models[0]!.trim() || providers.length > 1) return null;
  const endpoint = endpoints[0];
  if (endpoint !== 'chat' && endpoint !== 'responses' && endpoint !== 'messages') return null;
  const provider = providers[0] ?? '';
  return { model: models[0]!, endpoint, provider: PROVIDER_ID.test(provider) ? provider : '' };
}

/** Preserve the prompt and all unrelated preferences when a model link is opened. */
export function selectPlaygroundModel(
  fields: Record<string, string | boolean>,
  selection: PlaygroundModelSelection | null,
): Record<string, string | boolean> {
  if (selection === null || (fields['test-model'] === selection.model && fields['test-endpoint'] === selection.endpoint && (fields['pg-provider'] ?? '') === selection.provider)) return fields;
  return { ...fields, 'test-model': selection.model, 'test-endpoint': selection.endpoint, 'pg-provider': selection.provider, 'example-modified': true };
}

/** A provider the Playground offers to pin a request to, with whether it can serve for this key. */
export interface PlaygroundProviderOption {
  readonly id: string;
  readonly name: string;
  readonly status: 'connected' | 'not_configured' | 'off';
}

const OPTION_RANK = { connected: 0, off: 1, not_configured: 2 } as const;

/**
 * The providers a request for a model may be pinned to: those `/v1/models`
 * says this key can be served by (`providerIds`), and those the key's
 * workspace's availability names for the model, with their status there.
 */
export function playgroundProviderOptions(providerIds: readonly string[], workspace: {
  readonly modelProviders: readonly string[];
  readonly providers: readonly { readonly id: string; readonly displayName: string; readonly status: PlaygroundProviderOption['status'] }[];
} | null): readonly PlaygroundProviderOption[] {
  const reported = new Map(workspace?.providers.map((provider) => [provider.id, provider]));
  return [...new Set([...providerIds, ...(workspace?.modelProviders ?? [])])].map((id): PlaygroundProviderOption => ({
    id, name: reported.get(id)?.displayName ?? id,
    status: reported.get(id)?.status ?? (providerIds.includes(id) ? 'connected' : 'not_configured'),
  })).sort((left, right) => OPTION_RANK[left.status] - OPTION_RANK[right.status] || left.name.localeCompare(right.name));
}

/** What a pin does to the request, warning when it will be refused. */
export function playgroundProviderHint(provider: string, options: readonly PlaygroundProviderOption[], place: string | null): { readonly text: string; readonly warn: boolean } {
  if (provider === '') return { text: 'Any provider: the gateway picks one by this model’s provider routing.', warn: false };
  const option = options.find((entry) => entry.id === provider);
  if (option === undefined) return { text: `${provider} does not serve this model for this key, so this request will be refused.`, warn: true };
  if (option.status === 'not_configured') return { text: `${option.name} has no key on this gateway, so this request will be refused.`, warn: true };
  if (option.status === 'off') return { text: `${option.name} is turned off${place === null ? '' : ` in ${place}`}, so this request will be refused.`, warn: true };
  return { text: `Sends x-tokedex-provider: ${option.id}. Only ${option.name} can answer.`, warn: false };
}

/** One deployment's price, as a workspace's availability lists it for a model. */
interface PlaygroundPrice {
  readonly provider: string;
  readonly free: boolean;
  readonly price: { readonly output: string } | null;
}

/**
 * The cheapest output price, USD per million tokens, a Playground request could
 * be served at: among the pinned provider, or else the providers discovery lists
 * for the model on the chosen API. 0 when one of them is free; undefined when
 * none is priced.
 */
export function playgroundOutputUsdPerMillion(prices: readonly PlaygroundPrice[], pinned: string, apiProviders: readonly string[] | undefined): number | undefined {
  const reachable = prices.filter((entry) => (pinned !== '' ? entry.provider === pinned : apiProviders === undefined || apiProviders.includes(entry.provider)));
  if (reachable.some((entry) => entry.free)) return 0;
  const priced = reachable.flatMap((entry) => (entry.price === null ? [] : [Number(entry.price.output)])).filter(Number.isFinite);
  return priced.length === 0 ? undefined : Math.min(...priced);
}
