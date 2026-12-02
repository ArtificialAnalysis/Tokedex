import Link from 'next/link';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import * as client from '../../../src/client.js';
import { Empty } from '../common.js';

export const ranges = [
  ['all', 'All time'],
  ['1h', '1 hour'],
  ['24h', '24 hours'],
  ['7d', '7 days'],
  ['30d', '30 days'],
] as const;
export function TimeRange({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="select">
      <select
        className="input"
        aria-label="Time range"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {ranges.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </div>
  );
}
export function rangeWindow(range: string) {
  return client.timeRangeWindow(
    ranges.some(([r]) => r === range)
      ? (range as client.TimeRangePreset)
      : 'all',
    Date.now(),
  );
}
export function Raw({ value }: { value: unknown }) {
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="output-wrap">
      <button
        className="copy-btn"
        onClick={() => void navigator.clipboard?.writeText(text)}
      >
        Copy
      </button>
      <pre>{text}</pre>
    </div>
  );
}
/**
 * A bar placed on the timeline in percent. The geometry is set through the
 * CSSOM, which a CSP without 'unsafe-inline' permits, so no style attribute
 * ever reaches the markup.
 */
export function TimelineBar({ className, left, width }: { className: string; left: number; width: number }) {
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    bar.current?.style.setProperty('left', `${left}%`);
    bar.current?.style.setProperty('width', `${width}%`);
  }, [left, width]);
  return <div ref={bar} className={className} />;
}

export function KeyValues({
  values,
}: {
  values: readonly (readonly [string, ReactNode])[];
}) {
  return (
    <dl className="kv">
      {values.map(([key, value]) => (
        <div key={key} className="contents">
          <dt>{key}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
export function SmallTable({
  title,
  headers,
  rows,
}: {
  title: string;
  headers: string[];
  rows: ReactNode[][];
}) {
  return (
    <div className="card">
      <div className="card-head">
        <h3>{title}</h3>
      </div>
      <div className="tbl-scroll">
        <table className="tbl">
          <thead>
            <tr>
              {headers.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length ? (
              rows.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => (
                    <td key={j}>{v}</td>
                  ))}
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={headers.length}>
                  <Empty title="No activity recorded" />
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
export function compare(a: string | number, b: string | number, asc: boolean) {
  return (
    (typeof a === 'number' && typeof b === 'number'
      ? a - b
      : String(a).localeCompare(String(b))) * (asc ? 1 : -1)
  );
}
/** A fix button's client-side link to another dashboard page. */
export function FixPageLink({ href, className, label }: { href: string; className: string; label: string }) {
  return (
    <Link className={className} href={href}>
      {label}
    </Link>
  );
}
