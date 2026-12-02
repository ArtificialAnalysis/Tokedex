import { useId, useMemo, useState } from 'react';
import type { UsageSeriesInterval } from '../../../src/observability-dto.js';
import { bucketLabel, formatUsd, seriesChartModel, type ChartSeriesInput, type SeriesMetric } from '../../../src/user-management/shared.js';

// The plot's own units: it stretches to the card's width at a fixed height, so
// its columns fill the width and the day labels beneath stay at their size.
const WIDTH = 640;
const HEIGHT = 200;
/** The space between two columns, in the plot's units: about 1px on a phone, 5px on a desktop. */
const GAP = 3;

export function formatMetric(metric: SeriesMetric, value: number): string {
  if (metric === 'costUsd') return formatUsd(value);
  return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

/**
 * Stacked columns of a usage series (or any series in its shape, such as the
 * Spend report's days), in inline SVG with its geometry in SVG attributes
 * (never a style). Each column is focusable and names its values; the
 * legend toggles a series; and the same numbers are one click away as a
 * table.
 */
export function UsageChart({
  response,
  metric,
  label = (name) => name,
  otherLabel,
  title,
}: {
  response: ChartSeriesInput & { readonly interval: UsageSeriesInterval };
  metric: SeriesMetric;
  label?: (name: string) => string;
  /** What the fold of the rest is called; "Everything else" unless said. */
  otherLabel?: string;
  title: string;
}) {
  const id = useId();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [focus, setFocus] = useState('');
  const [table, setTable] = useState(false);
  const model = useMemo(() => seriesChartModel(response, metric, hidden, label, otherLabel), [response, metric, hidden, label, otherLabel]);
  const named = (series: string) => model.legend.find((entry) => entry.series === series)?.label ?? series;
  const slot = model.columns.length === 0 ? 0 : WIDTH / model.columns.length;
  const barWidth = Math.max(1, slot - Math.min(GAP, slot * 0.3));
  const tick = Math.max(1, Math.ceil(model.columns.length / 8));
  const describe = (column: (typeof model.columns)[number]) =>
    `${bucketLabel(column.bucket, response.interval)}: ${formatMetric(metric, column.total)}${column.segments.length > 1 ? ` (${column.segments.map((segment) => `${named(segment.series)} ${formatMetric(metric, segment.value)}`).join(', ')})` : ''}`;
  return (
    <div className="chart">
      <div className="row-between">
        <div className="chart-legend" role="group" aria-label="Series">
          {model.legend.map((entry) => (
            <button
              key={entry.series}
              type="button"
              className="legend-item"
              aria-pressed={!entry.hidden}
              onClick={() => {
                const next = new Set(hidden);
                if (next.has(entry.series)) next.delete(entry.series);
                else next.add(entry.series);
                setHidden(next);
              }}
            >
              <span className={`legend-swatch series-${entry.colour}`} aria-hidden="true" />
              {entry.label}
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-ghost" aria-pressed={table} onClick={() => setTable(!table)}>
          {table ? 'View as chart' : 'View as table'}
        </button>
      </div>
      {table ? (
        <div className="tbl-scroll">
          <table className="tbl" aria-label={title}>
            <thead>
              <tr>
                <th>Time (UTC)</th>
                {model.legend.filter((entry) => !entry.hidden).map((entry) => (
                  <th key={entry.series} className="num">
                    {entry.label}
                  </th>
                ))}
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {model.columns.map((column) => (
                <tr key={column.bucket}>
                  <td>{bucketLabel(column.bucket, response.interval)}</td>
                  {model.legend.filter((entry) => !entry.hidden).map((entry) => (
                    <td key={entry.series} className="num">
                      {formatMetric(metric, column.segments.find((segment) => segment.series === entry.series)?.value ?? 0)}
                    </td>
                  ))}
                  <td className="num">{formatMetric(metric, column.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="group" aria-labelledby={`${id}-title`}>
            <title id={`${id}-title`}>{title}</title>
            {model.columns.map((column, index) => {
              const x = index * slot + (slot - barWidth) / 2;
              return (
                <g
                  key={column.bucket}
                  className="chart-col"
                  tabIndex={0}
                  aria-label={describe(column)}
                  onFocus={() => setFocus(describe(column))}
                  onMouseEnter={() => setFocus(describe(column))}
                >
                  <rect className="chart-hit" x={index * slot} y={0} width={slot} height={HEIGHT} vectorEffect="non-scaling-stroke" />
                  {column.segments.map((segment) => (
                    <rect
                      key={segment.series}
                      className={`series-${segment.colour}`}
                      x={x}
                      y={HEIGHT - (segment.from + segment.height) * HEIGHT}
                      width={barWidth}
                      height={Math.max(0.5, segment.height * HEIGHT)}
                    />
                  ))}
                </g>
              );
            })}
            <line className="chart-axis" x1={0} y1={HEIGHT} x2={WIDTH} y2={HEIGHT} vectorEffect="non-scaling-stroke" />
          </svg>
          {/* One cell beneath each column, every few named (half as many on a phone): the same grid as the columns, in the page's own type size. */}
          <div className="chart-ticks" aria-hidden="true">
            {model.columns.map((column, index) => (
              <span key={column.bucket} className={index % (tick * 2) === tick ? 'tick-alternate' : undefined}>
                {index % tick === 0 ? bucketLabel(column.bucket, response.interval) : ''}
              </span>
            ))}
          </div>
        </div>
      )}
      <p className="chart-tooltip" aria-live="polite">
        {table ? '' : focus || 'Hover over or tab to a column for its values.'}
      </p>
    </div>
  );
}
