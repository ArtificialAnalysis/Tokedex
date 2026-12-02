import supportData from "@/data/language-support.json";
import { JsonPill } from "./json-pill";

/**
 * Honest per-language support matrix (DESIGN phase-2 §3) — surfaces × TS/Rust/
 * Python, hand-authored in src/data/language-support.json and rendered here.
 * Status is conveyed by SHAPE + WORD (not colour alone): ● stable · ◐ partial ·
 * ○ stub · — n/a. Machine-readable twin at /language-support.json (JsonPill).
 * Rendered from the markdown `support-matrix` block on /for-agents.
 */

type Status = "stable" | "partial" | "stub" | "na";
type Surface = { id: string; label: string; ts: Status; rust: Status; python: Status; note?: string };

const STATUS: Record<Status, { glyph: string; label: string }> = {
  stable: { glyph: "●", label: "Stable" },
  partial: { glyph: "◐", label: "Partial" },
  stub: { glyph: "○", label: "Stub" },
  na: { glyph: "—", label: "n/a" },
};
const LEGEND_ORDER: Status[] = ["stable", "partial", "stub", "na"];

const surfaces = (supportData.surfaces ?? []) as unknown as Surface[];

function Badge({ status }: { status: Status }) {
  const meta = STATUS[status] ?? STATUS.na;
  return (
    <span className={`lsm-badge lsm-badge-${status}`}>
      <span className="lsm-glyph" aria-hidden>
        {meta.glyph}
      </span>
      <span className="lsm-status">{meta.label}</span>
    </span>
  );
}

export function LanguageSupportMatrix() {
  return (
    <div className="lsm" role="group" aria-label="Language support matrix">
      <div className="lsm-head">
        <ul className="lsm-legend">
          {LEGEND_ORDER.map((s) => (
            <li key={s} className={`lsm-legend-item lsm-badge-${s}`}>
              <span className="lsm-glyph" aria-hidden>
                {STATUS[s].glyph}
              </span>
              <span className="lsm-legend-label">{STATUS[s].label}</span>
            </li>
          ))}
        </ul>
        <JsonPill href="/language-support.json" label="language-support.json" />
      </div>
      <div className="table-wrap lsm-table-wrap">
        <table className="lsm-table">
          <thead>
            <tr>
              <th scope="col">Surface</th>
              <th scope="col" className="lsm-lang">
                TypeScript
              </th>
              <th scope="col" className="lsm-lang">
                Rust
              </th>
              <th scope="col" className="lsm-lang">
                Python
              </th>
            </tr>
          </thead>
          <tbody>
            {surfaces.map((s) => (
              <tr key={s.id}>
                <th scope="row" className="lsm-surface">
                  <span className="lsm-surface-label">{s.label}</span>
                  {s.note ? <span className="lsm-surface-note">{s.note}</span> : null}
                </th>
                <td className="lsm-cell">
                  <Badge status={s.ts} />
                </td>
                <td className="lsm-cell">
                  <Badge status={s.rust} />
                </td>
                <td className="lsm-cell">
                  <Badge status={s.python} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
