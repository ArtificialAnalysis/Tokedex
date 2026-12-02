/** @jsxRuntime automatic @jsxImportSource react */
import { newModelLabel, type ModelInventoryRow } from './models-inventory.js';

/**
 * A Models row's first cell: the model ID that opens its details, a New mark beside it (never inside it)
 * for a catalogue model added in the last few days at `now`, and what kind of model it is.
 */
export function ModelNameCell({ row, now, onSelect }: { row: ModelInventoryRow; now: number; onSelect: (id: string) => void }) {
  const label = newModelLabel(row.addedAt, now);
  return <td>
    <button className="models-name" onClick={() => onSelect(row.publicModelId)}>{row.publicModelId}</button>
    {label !== null && <span className="chip chip-accent models-new">{label}</span>}
    <div className="muted models-row-note">{row.typeLabel}{row.listed === 'unlisted' ? ' · Hidden from model list' : row.listed === 'mixed' ? ' · Visibility varies by API' : ''}</div>
  </td>;
}
