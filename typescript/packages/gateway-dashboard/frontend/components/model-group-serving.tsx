/** @jsxRuntime automatic @jsxImportSource react */
import { modelGroupServingLabel, type CompiledModelGroupInventory } from '../../src/client.js';
import { NativeBatchCapabilities } from './native-batch-capabilities.js';

/** A scan-friendly serving summary; per-route diagnostics remain available on demand. */
export function ModelGroupServing({ rows }: { rows: readonly CompiledModelGroupInventory[] }) {
  const routes = rows.flatMap((row) => row.clientDialects.map((dialect) => ({ row, dialect })));
  if (routes.length === 0) return <span className="muted">—</span>;
  const serving = routes.filter(({ row, dialect }) => row.enabled && dialect.available && dialect.gatewayStatus !== 'unsupported_by_gateway' && dialect.gatewayStatus !== 'disabled').length;
  const disabled = routes.every(({ row, dialect }) => !row.enabled || dialect.gatewayStatus === 'disabled');
  const status = disabled ? 'Disabled' : serving === routes.length ? 'Serving' : serving === 0 ? 'Not serving' : 'Partially serving';
  return (
    <div className="models-serving">
      <span className={`models-status ${serving === routes.length ? 'models-status-served' : serving > 0 ? 'models-status-partial' : ''}`}>
        {status}
      </span>
      <div className="muted models-serving-count">{serving} of {routes.length} routes serving</div>
      <details className="models-serving-details">
        <summary>Serving details</summary>
        <div className="models-serving-routes">
          {routes.map(({ row, dialect }) => (
            <div className="models-serving-route" key={`${row.modelGroupId}\0${dialect.clientDialectId}`}>
              {rows.length > 1 && <div className="mono">{row.publicModelId}</div>}
              <div><span className="mono">{dialect.clientDialectId}</span>: {modelGroupServingLabel(row, dialect)}</div>
              <div className="models-serving-batch">Native Batch: <NativeBatchCapabilities capabilities={dialect.nativeBatch} /></div>
              <div className="muted">
                {dialect.candidates.map((candidate) => `${candidate.modelId} ${candidate.available ? 'ready' : 'not ready'}`).join(' · ')}
              </div>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
