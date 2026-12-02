/** @jsxRuntime automatic @jsxImportSource react */
// A model's providers as a Models row and its details show them: by name,
// with their status where the page shows it, and their catalogue price.
import type { ModelProviderEntry, ModelProviderStatus } from './model-providers.js';
import type { ModelInventoryRow } from './models-inventory.js';
import { formatUsd } from '../../src/user-management/shared.js';

/** How many providers a Models row names before it says how many more there are. */
const SHOWN = 3;

/** A provider's status in words, as the Providers page says it. */
export function providerStatusWords(status: ModelProviderStatus, place: string | null): { readonly text: string; readonly tone: 'ok' | 'warn' | 'muted' } {
  if (status === 'connected') return { text: 'Connected', tone: 'ok' };
  if (status === 'off') return { text: place === null ? 'Turned off' : `Turned off in ${place}`, tone: 'warn' };
  return { text: 'Not configured', tone: 'muted' };
}

export function ProviderStatus({ status, place, children }: { status: ModelProviderStatus; place: string | null; children?: string }) {
  const words = providerStatusWords(status, place);
  return <span className={`avail avail-${words.tone}`}><span className="adot" aria-hidden="true" />{children ?? words.text}</span>;
}

/** A Models row's providers: the first few by name with their status, and how many more. */
export function ProvidersCell({ row, providers, place }: { row: ModelInventoryRow; providers: readonly ModelProviderEntry[]; place: string | null }) {
  if (providers.length === 0) {
    const text = row.typeLabel === 'Router' ? 'Depends on the model chosen' : row.typeLabel === 'Custom endpoint' ? 'Custom endpoint' : row.targets.join(', ') || 'Not configured';
    return <span className="muted models-destinations">{text}</span>;
  }
  return <span className="models-providers">
    {providers.slice(0, SHOWN).map((provider) => <ProviderStatus key={provider.id} status={provider.status} place={place}>{provider.name}</ProviderStatus>)}
    {providers.length > SHOWN && <span className="muted">+{providers.length - SHOWN} more</span>}
  </span>;
}

/** A catalogue price per million tokens, in words. */
export function providerPriceLine(price: ModelProviderEntry['price'], free = false): string {
  if (free) return 'Free';
  if (price === undefined) return 'No catalogue price';
  const cached = price.cachedInput === undefined ? '' : ` · ${formatUsd(price.cachedInput)} cached in`;
  return `${formatUsd(price.input)} in · ${formatUsd(price.output)} out${cached} per 1M tokens`;
}
