/** @jsxRuntime automatic @jsxImportSource react */
import type { NativeBatchCapability } from '../../src/client.js';

const BATCH_REASON: Readonly<Record<string, string>> = {
  unsupported: 'upstream Batch is unsupported',
  unverified: 'upstream Batch has not been verified',
  disabled: 'route is disabled',
  'wire-binding-unavailable': 'provider wire does not support this Batch binding',
  'batch-configuration-unavailable': 'Batch provider wire or host settings are unavailable',
  'credentials-unavailable': 'provider credentials are unavailable',
};

export function NativeBatchCapabilities({ capabilities = [] }: {
  readonly capabilities?: readonly NativeBatchCapability[] | undefined;
}) {
  return capabilities.length === 0 ? <span className="muted">Unavailable on this route</span> : <>
    {capabilities.map((capability) => <div key={capability.operation}>
      <span className="mono">{capability.operation}</span>: {capability.status}
      {capability.available ? ' · ready' : ` · ${BATCH_REASON[capability.unavailableReason ?? ''] ?? 'unavailable'}`}
    </div>)}
  </>;
}
