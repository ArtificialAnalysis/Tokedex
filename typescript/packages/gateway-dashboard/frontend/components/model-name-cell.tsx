/** @jsxRuntime automatic @jsxImportSource react */
import { newModelLabel, type ModelInventoryRow } from './models-inventory.js';
import type { ReactNode } from 'react';

/**
 * A Models row's first cell: the model ID that opens its details, a New mark beside it (never inside it)
 * for a catalogue model added in the last few days at `now`, and what kind of model it is.
 */
export function ModelNameCell({ row, now, onSelect, selection }: { row: ModelInventoryRow; now: number; onSelect: (id: string) => void; selection?: ReactNode }) {
  const label = newModelLabel(row.addedAt, now);
  return <td><div className="models-name-row">{selection}<div>
    <button className="models-name" onClick={() => onSelect(row.publicModelId)}>{row.publicModelId}</button>
    {label !== null && <span className="chip chip-accent models-new">{label}</span>}
    <div className="muted models-row-note">{row.typeLabel}{row.listed === 'unlisted' ? ' · Hidden from model list' : row.listed === 'mixed' ? ' · Visibility varies by API' : ''}</div>
  </div></div></td>;
}
