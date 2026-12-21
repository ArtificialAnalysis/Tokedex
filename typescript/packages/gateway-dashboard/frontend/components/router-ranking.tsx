/** @jsxRuntime automatic @jsxImportSource react */
import type * as client from '../../src/client.js';
import { explainedValue, rankedMemberRow, strategyRanking, type RankingField, type RouterStrategyKind } from './model-group-setup.js';

const ICONS: Readonly<Record<RouterStrategyKind, string>> = {
  ordered: 'M9 6h11 M9 12h11 M9 18h11 M4 6h.01 M4 12h.01 M4 18h.01',
  cost: 'M12 2v20 M17 6.5C17 4.6 14.8 3 12 3S7 4.6 7 6.5 9.2 10 12 10s5 1.6 5 3.5S14.8 17 12 17s-5-1.6-5-3.5',
  quality: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  'cost-per-task': 'M6 2h12v20l-3-2-3 2-3-2-3 2z M9 7h6 M9 11h6 M9 15h4',
  'time-per-task': 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18 M12 7v5l3 2',
  custom: 'M14 2H6v20h14V8z M14 2v6h6 M9 13h6 M9 17h4',
};

export function StrategyIcon({ kind }: { kind: RouterStrategyKind | null }) {
  return (
    <span className="rt-icon" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d={ICONS[kind ?? 'custom']} />
      </svg>
    </span>
  );
}

const COLUMN: Record<RankingField, string> = {
  intelligence: 'Index', 'cost-per-task': 'Cost / task', 'time-per-task': 'Est. time / task', price: 'Price / 1M tokens',
};

function metricValue(field: RankingField, member: client.ExplainedStrategyMember, variant: client.RankingVariant | undefined, price?: number): string {
  const actual = explainedValue(member, field);
  if (field === 'intelligence') {
    const index = variant?.intelligenceIndex;
    return String(actual ?? (index && !index.estimated ? index.value : '—'));
  }
  if (field === 'time-per-task') {
    const seconds = actual ?? variant?.timePerTask?.seconds;
    return seconds === undefined ? '—' : seconds.toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' s';
  }
  const amount = actual ?? (field === 'price' ? price : variant?.costPerTask == null ? undefined : Number(variant.costPerTask.usd));
  if (amount === undefined) return '—';
  return '$' + (amount > 0 && amount < 0.01 ? amount.toPrecision(2) : amount.toFixed(2));
}

export function RankingTable({ label, tree, members, preview }: {
  label: string;
  tree: unknown;
  members: readonly client.ExplainedStrategyMember[];
  preview: client.ModelGroupPreview | null;
}) {
  const models = new Map(preview?.members.map((model) => [model.modelId, model]));
  const custom = new Map(preview?.customMembers?.map((model) => [model.modelId, model.customModel]));
  const rows = members.map((member) => {
    const model = models.get(member.model);
    const variant = model?.rankingVariants.find((entry) => entry.variantId === (member.rankingVariantId ?? model.rankingVariantId));
    return {
      ...rankedMemberRow(member), member, variant, price: model?.rankingPrice,
      name: model?.displayName ?? custom.get(member.model) ?? member.model,
    };
  }).sort((a, b) => (a.member.position ?? Infinity) - (b.member.position ?? Infinity));
  const rule = preview === null ? null : strategyRanking(tree);
  const measured = rule?.fields.some((field) => field !== 'price');
  const efforts = new Set(rows.map(({ variant }) => variant?.effort));
  const effort = measured && efforts.size === 1 ? rows[0]?.variant?.effort : null;
  const table = (
    <div className="tbl-scroll">
      <table className="tbl rt-rank-tbl" aria-label={label}>
        <thead><tr>
          <th>Model</th>
          {rule?.fields.map((field) => <th key={field} className="rt-number">{COLUMN[field]}</th>)}
          <th className="rt-result">Result</th>
          {!rule && <th>Why</th>}
        </tr></thead>
        <tbody>
          {rows.map(({ member, variant, price, name, ranked, result, why }) => {
            const first = member.position === 1 && ranked;
            const showReason = member.reason !== 'filter' || !rule?.singleFilter
              || !rule.fields.some((field) => explainedValue(member, field) !== undefined);
            return (
              <tr key={member.model} className={first ? 'rt-first' : ranked ? '' : 'rt-excluded'}>
                <td className="rt-model">{name}
                  {measured && efforts.size > 1 && variant && <small>{variant.effort ? variant.effort + ' effort' : variant.reasoning ? 'Default effort' : 'No reasoning'}</small>}
                </td>
                {rule?.fields.map((field) => (
                  <td key={field} className="rt-number">{metricValue(field, member, variant, price)}</td>
                ))}
                <td className="rt-result">
                  <span className={`chip ${first ? 'rt-winner' : ranked ? 'chip-accent' : 'chip-neutral'}`} title={why}>{result}</span>
                  {rule && !ranked && showReason && <small>{why}</small>}
                </td>
                {!rule && <td>{why}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
  if (!rule) return table;
  return <section className="rt-benchmark" aria-label={rule.title}>
    <div className="rt-card-head">
      <StrategyIcon kind="custom" />
      <h4>{rule.title}</h4>
      {effort && <span className="chip chip-accent">{effort.charAt(0).toUpperCase() + effort.slice(1)} effort</span>}
    </div>
    {rule.subtitle && <p className="rt-card-desc">{rule.subtitle}</p>}
    {table}
  </section>;
}
