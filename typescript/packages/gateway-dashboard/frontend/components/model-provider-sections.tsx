/** @jsxRuntime automatic @jsxImportSource react */
import Link from 'next/link';
import { useState } from 'react';
import { DocumentationLink } from './documentation-link.js';
import { FormDrawer, useSubmission } from './model-form.js';
import {
  CALLER_ORDER_NOTE, CUSTOM_FOLLOW_UP_NOTE, FOLLOW_UP_NOTE, providerOrderChanged, providerRoutingText, saveProviderOrders,
  type DormantProviderOrder, type ModelProviderEntry, type ModelProviderRouting, type ProviderOrderChange, type ProviderOrderGroup,
} from './model-providers.js';
import type { ModelInventoryRow } from './models-inventory.js';
import { CopyButton } from './user-management/copy-button.js';
import { useUserManagement } from './user-management/features.js';
import { runChange } from './user-management/step-up.js';
import { useGateway } from './gateway.js';
import { ProviderStatus, providerPriceLine } from './model-provider-cells.js';
import { DormantOrderFieldset, HeaderNames, ProviderOrderFieldset, ProviderOrders, type OrderDraft } from './provider-order-view.js';

/** The providers that can serve a model, with their status, price and provider model id. */
export function ModelProvidersSection({ providers, place, providersHref, custom = false }: {
  providers: readonly ModelProviderEntry[];
  place: string | null;
  /** The Providers page, for a reader who may add a key there; null otherwise. */
  providersHref: string | null;
  custom?: boolean;
}) {
  const connected = providers.filter((provider) => provider.status === 'connected').length;
  const summary = providers.length === 1 ? '1 provider can serve this model.'
    : `${providers.length} providers can serve this model. ${connected === 0 ? 'None is' : connected === 1 ? '1 is' : `${connected} are`} connected.`;
  return <section aria-label="Providers"><h4>Providers</h4>
    <p className="muted models-row-note">{summary}</p>
    <ul className="models-provider-list">{providers.map((provider) => <li key={provider.id} className="models-provider">
      <div className="models-provider-top"><strong>{provider.name}</strong><ProviderStatus status={provider.status} place={place} /></div>
      <span className="models-row-note">{custom && provider.price === undefined && provider.free !== true ? 'No price' : providerPriceLine(provider.price, provider.free)}</span>
      <span className="muted mono models-row-note">{provider.id} · {provider.upstreamModelIds.join(', ')}</span>
      {provider.status === 'not_configured' && providersHref !== null && <Link className="models-name models-row-note" href={providersHref}>Add a key on Providers</Link>}
    </li>)}</ul>
  </section>;
}

/**
 * How the model picks a provider, and the way to change it for one who may:
 * each API format's providers in the order a request tries them, with who
 * set that order and each provider's catalogue list price, dragged into a
 * new order in place or changed in the editor. Where an order is saved for
 * an API format the editor cannot show, it offers to clear it.
 */
export function ProviderRoutingSection({ providers, routing, dormant, place, saved, locked = false, onChange, onReset, onSave, providersHref }: {
  providers: readonly ModelProviderEntry[];
  routing: ModelProviderRouting;
  /** The provider orders saved for the model that the editor does not list. */
  dormant: readonly DormantProviderOrder[];
  place: string | null;
  saved: boolean;
  /** The page is busy: the drag handles show but move nothing. */
  locked?: boolean;
  /** Opens the editor; absent for a reader who changes nothing. */
  onChange?: (() => void) | undefined;
  /** Clears one provider order the editor does not list; absent for a reader who changes nothing. */
  onReset?: ((order: DormantProviderOrder) => Promise<void>) | undefined;
  /** Saves orders dragged here, one edit per API format; absent for a reader who changes nothing. */
  onSave?: ((changes: readonly ProviderOrderChange[]) => Promise<void>) | undefined;
  providersHref: string | null;
}) {
  const { text, note } = providerRoutingText(providers, routing, place);
  const connected = providers.filter((provider) => provider.status === 'connected').length;
  const off = providers.some((provider) => provider.status === 'off');
  return <section aria-label="Provider routing"><h4>Provider routing</h4>
    <div className="stack-tight">
      {saved && <p className="models-saved" role="status">Provider routing saved.</p>}
      <p>{text}</p>
      {note !== null && <p className="muted models-row-note"><HeaderNames text={note} /></p>}
      <ProviderOrders routing={routing} dormant={dormant} place={place} locked={locked} onSave={onSave} onChange={onChange} onReset={onReset} />
      {connected === 0 && !off && providersHref !== null && <div><Link className="btn btn-secondary" href={providersHref}>Go to Providers</Link></div>}
    </div>
  </section>;
}

/** How a request names the providers allowed to serve it, with the header to copy. */
export function ProviderPinSection({ providers, playgroundHref }: { providers: readonly ModelProviderEntry[]; playgroundHref: string | null }) {
  const first = providers.find((provider) => provider.status === 'connected') ?? providers[0]!;
  const header = `x-tokedex-provider: ${first.id}`;
  return <section aria-label="Use a specific provider"><h4>Use a specific provider</h4>
    <div className="stack-tight">
      <p className="muted">A request can name the providers allowed to serve it. Only those are tried; if none of them can serve it, the request is refused rather than sent elsewhere.</p>
      <div className="models-pin"><code>{header}</code><CopyButton text={header} label="Copy header" /></div>
      <p className="muted models-row-note">Provider IDs: {providers.map((provider) => provider.id).join(', ')}. Separate several with commas. Every response names the provider that served it in the same header.</p>
      <p className="explainer-links">
        {playgroundHref !== null && <Link className="models-name" href={playgroundHref}>Try it in the Playground</Link>}
        <DocumentationLink slug="models" anchor="choose-a-provider">Examples for curl and the SDKs</DocumentationLink>
      </p>
    </div>
  </section>;
}

/**
 * The provider order editor: one order per API format of the model whose
 * Group has more than one provider, every provider of the Group listed with
 * or without a key and dragged or moved with ↑/↓, and a reset for each order
 * saved for an API format that now has one. Saving sends an edit only for the
 * API formats whose order changed or was reset; an order equal to the default
 * saves as no order.
 */
export function ProviderRoutingDrawer({ row, routing, dormant, onClose, onSaved, onPartial }: {
  row: ModelInventoryRow;
  routing: ModelProviderRouting;
  /** The provider orders saved for the model that the editor does not list. */
  dormant: readonly DormantProviderOrder[];
  onClose: () => void;
  onSaved: () => void;
  /** Rereads the inventory after a save that failed part way, so the details show what was saved. */
  onPartial: () => void;
}) {
  const { request } = useGateway();
  const userManagement = useUserManagement();
  const submission = useSubmission();
  const [drafts, setDrafts] = useState<Readonly<Record<string, readonly string[] | null>>>({});
  // The source Groups of the dormant orders to clear when the editor saves.
  const [resets, setResets] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const draftOf = (group: ProviderOrderGroup): OrderDraft => (Object.hasOwn(drafts, group.sourceGroupId) ? drafts[group.sourceGroupId] : undefined);
  const changes = routing.orders.flatMap((group) => {
    const draft = draftOf(group);
    return draft !== undefined && providerOrderChanged(group, draft) ? [{ group, order: draft }] : [];
  });
  const cleared = dormant.filter((order) => resets.has(order.sourceGroupId));
  return <FormDrawer title="Provider routing" subtitle={row.publicModelId} submitLabel="Save" submission={submission} onClose={onClose}
    submitDisabled={saving || (changes.length === 0 && cleared.length === 0)}
    onSubmit={() => {
      setSaving(true);
      void saveProviderOrders({ changes, resets: cleared }, (spec) => runChange(userManagement, () => request(spec)), onPartial)
        .then(onSaved, (error: unknown) => submission.fail(error instanceof Error ? error.message : String(error)))
        .finally(() => setSaving(false));
    }}>
    <p className="muted models-row-note">{routing.custom ? 'Fresh requests try providers in the order for their API. A retryable failure can move to another provider while attempts remain.'
      : 'Each request goes to the first provider in its API format’s order. The next one takes it when a provider fails, and one without a key here is skipped.'}</p>
    {routing.orders.map((group) => <ProviderOrderFieldset key={group.sourceGroupId} group={group} draft={draftOf(group)}
      onDraft={(draft) => setDrafts((previous) => ({ ...previous, [group.sourceGroupId]: draft }))} />)}
    {dormant.map((order) => <DormantOrderFieldset key={order.sourceGroupId} order={order} reset={resets.has(order.sourceGroupId)}
      onReset={() => setResets((previous) => new Set([...previous, order.sourceGroupId]))} />)}
    <p className="muted models-row-note">Applies in every workspace. <HeaderNames text={`${routing.custom ? CUSTOM_FOLLOW_UP_NOTE : FOLLOW_UP_NOTE} ${CALLER_ORDER_NOTE}`} /> A request that names providers in <span className="mono">x-tokedex-provider</span> uses only those.</p>
  </FormDrawer>;
}
