/** @jsxRuntime automatic @jsxImportSource react */
import { useState } from 'react';
import type { DormantProviderOrder, ModelProviderRouting } from './model-providers.js';
import { apiFormatLabel } from './models-inventory.js';

/** What a provider order saved for an API format that no longer has one to set means, as the details and the editor say it. */
export function dormantOrderNote(order: DormantProviderOrder): string {
  return `${apiFormatLabel(order.clientDialectId)} has a provider order saved from when it had more providers. It would apply again if a provider returns.`;
}

/**
 * The provider routing actions of a model's details: the way to change its
 * order where some API format has more than one provider to order, keys or
 * not, and the way to clear each order this gateway keeps saved for an API
 * format the editor cannot show, since it now has one provider.
 */
export function ProviderOrderControls({ routing, dormant = [], onChange, onReset }: {
  routing: ModelProviderRouting;
  /** The provider orders saved for the model that the editor does not list. */
  dormant?: readonly DormantProviderOrder[] | undefined;
  /** Opens the editor; absent for a reader who changes nothing. */
  onChange?: (() => void) | undefined;
  /** Clears one provider order the editor does not list; absent for a reader who changes nothing. */
  onReset?: ((order: DormantProviderOrder) => Promise<void>) | undefined;
}) {
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState('');
  const reset = (order: DormantProviderOrder) => {
    if (onReset === undefined) return;
    setResetting(true);
    setError('');
    void onReset(order).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => setResetting(false));
  };
  return <>
    {routing.orders.length > 0 && onChange !== undefined && <div><button type="button" className="btn btn-secondary" onClick={onChange}>Change provider routing</button></div>}
    {onReset !== undefined && dormant.map((order) => <div key={order.sourceGroupId} className="stack-tight">
      <p className="muted models-row-note">{dormantOrderNote(order)}</p>
      <div><button type="button" className="btn btn-secondary" aria-label={`Reset ${apiFormatLabel(order.clientDialectId)} to default`} disabled={resetting}
        onClick={() => reset(order)}>Reset to default</button></div>
    </div>)}
    {/* A reset whose reply failed may still have cleared the order, so its error stays once there is nothing left to reset. */}
    {error !== '' && <p className="models-row-note" role="alert">{error}</p>}
  </>;
}
