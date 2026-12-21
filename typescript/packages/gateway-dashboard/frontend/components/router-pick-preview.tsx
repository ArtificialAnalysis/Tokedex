/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useState } from 'react';
import * as client from '../../src/client.js';
import { useGateway } from './gateway.js';
import { apiFormatLabel } from './models-inventory.js';
import { RankingTable } from './router-ranking.js';
import { Drawer } from './common.js';
import { OptimaAction, routerChoice } from './optima-review.js';
import { CopyButton } from './user-management/copy-button.js';

const STRATEGY_LABEL: Record<client.ModelGroupPreview['selection'], string> = {
  price: 'Cheapest ready model', 'cost-per-task': 'Cheapest ready model',
  'time-per-task': 'Fastest ready model', intelligence: 'Smartest ready model',
  ordered: 'First ready model', custom: 'Selected by strategy',
};

function exclusionLabel(rank: client.ExplainedStrategyMember): string {
  if (rank.reason !== 'missing-fact') return 'Strategy excluded';
  switch (rank.detail) {
    case 'estimated-index': return 'Estimated index';
    case 'no-ranking-variant': return 'Choose variant';
    case 'unknown-variant': return 'Variant unavailable';
    case 'no-published-index': return 'No published index';
    case 'no-published-task-metric': return 'No task metric';
    case 'missing-price': return 'Price unavailable';
    case 'disagreeing-prices': return 'Prices disagree';
    default: return 'Ranking unavailable';
  }
}

function memberMetric(selection: client.ModelGroupPreview['selection'], rank: client.ExplainedStrategyMember | undefined) {
  if (rank?.outcome !== 'ranked' || selection === 'custom' || selection === 'ordered') return undefined;
  const value = typeof rank.metrics === 'object' && rank.metrics !== null ? (rank.metrics as Record<string, unknown>)[selection] : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(value);
  switch (selection) {
    case 'price': return { text: `$${number}/M`, title: 'Blended USD/million tokens' };
    case 'cost-per-task': return { text: `$${number} / task`, title: 'Estimated USD/task' };
    case 'time-per-task': return { text: `${number} s / task`, title: 'Estimated seconds/task' };
    case 'intelligence': return { text: `${number} index`, title: 'Intelligence Index' };
  }
}

/** Local engine evidence, without predicting request-specific admission or retries. */
export function RouterPickPreview({ result, enabled = true, inventory = [], saved = false }: {
  result: client.ModelGroupPreview; enabled?: boolean; saved?: boolean;
  inventory?: readonly client.CompiledModelGroupInventory[];
}) {
  const formats = [...new Set(result.members.flatMap((member) => Object.keys(member.sourceGroupIds)))];
  const [chosenFormat, setFormat] = useState('');
  const format = formats.includes(chosenFormat) ? chosenFormat : formats[0] ?? '';
  const projections = (formats.length === 0 ? [''] : formats).map((clientDialectId) => {
    const served = inventory.flatMap((row) => row.clientDialects).find((row) => row.clientDialectId === clientDialectId);
    const availableFormat = !saved || (served !== undefined && served.gatewayStatus !== 'unsupported_by_gateway' && served.gatewayStatus !== 'disabled');
    const ranking = saved ? served?.strategyExplanation : result.explanation;
    const explanation = new Map((ranking?.members ?? []).map((entry) => [entry.model, entry]));
    const readiness = saved ? served?.readiness : result.readiness?.find((entry) => entry.clientDialectId === clientDialectId);
    const rows = result.members.map((member) => {
      const rank = explanation.get(member.modelId);
      const inspected = readiness?.candidates.find((candidate) => candidate.modelId === member.modelId);
      const status = !enabled ? 'Router disabled' : !availableFormat || member.sourceGroupIds[clientDialectId] === undefined ? 'API not served'
        : !member.providerAllowed || inspected?.reason === 'provider-filter' ? 'Provider excluded'
          : rank?.outcome === 'excluded' ? exclusionLabel(rank)
            : inspected?.available === true && rank?.outcome === 'ranked' ? 'Ready now' : 'Readiness unknown';
      return { member, rank, status, available: status === 'Ready now' };
    }).sort((a, b) => (a.rank?.outcome === 'ranked' ? a.rank.position ?? Infinity : Infinity)
      - (b.rank?.outcome === 'ranked' ? b.rank.position ?? Infinity : Infinity));
    const pick = enabled && availableFormat ? readiness?.pick : undefined;
    const selected = rows.find((row) => row.member.modelId === pick && row.available);
    const alternatives = rows.filter((row) => row.available && row.member.modelId !== selected?.member.modelId).slice(0, 2);
    const headline = result.addressProblem !== undefined ? 'Router can’t connect'
      : !enabled ? 'Router disabled'
      : selected?.member.displayName ?? (!availableFormat ? 'API not served' : readiness === undefined ? 'Readiness unavailable' : 'No model is ready');
    return { clientDialectId, rows, selected, alternatives, headline, ranking };
  });
  const current = projections.find((projection) => projection.clientDialectId === format) ?? projections[0]!;
  const differing = projections.some((projection) => projection.headline !== projections[0]!.headline
    || projection.selected?.member.modelId !== projections[0]!.selected?.member.modelId);
  // When APIs share a pick, disclose only alternatives ready on every API.
  const alternatives = differing ? current.alternatives : current.alternatives.filter((row) => projections.every((projection) =>
    projection.rows.some((other) => other.member.modelId === row.member.modelId && other.available)));
  const showApis = differing || (saved && result.strategyTree !== undefined);
  const apiChoices = formats.length > 1 && <div className="rt-preview-apis" role="group" aria-label="Preview API">
    {formats.map((id) => <button type="button" key={id} className="btn btn-ghost" aria-pressed={id === format} onClick={() => setFormat(id)}>{apiFormatLabel(id)}</button>)}
  </div>;
  // A saved pick describes the selected API. Only use the overall dry run when no API is connected.
  const ranking = saved && inventory.length === 0 ? result.explanation : current.ranking;
  const panel = result.strategyTree !== undefined && ranking && ranking.members.length > 0 && (
    <div className="rt-rank-body">
      <RankingTable label="Strategy ranking" tree={result.strategyTree} members={ranking.members} preview={result} />
    </div>
  );
  return <section className="rt-preview" aria-label="Router pick preview">
    {showApis && apiChoices}
    <div className="rt-preview-answer" role="status">
      <h4 className={`rt-preview-headline${current.selected === undefined ? '' : ' rt-preview-picked'}`}>{current.headline}</h4>
      {result.addressProblem !== undefined && <p className="rt-preview-note">{result.addressProblem}</p>}
      {current.selected !== undefined && <p className="rt-preview-label">{STRATEGY_LABEL[result.selection]}</p>}
      {enabled && alternatives.length > 0 && <div className="rt-preview-alternatives"><span>Also ready</span>{alternatives.map((row) => <span className="rt-preview-chip" key={row.member.modelId}>{row.member.displayName}</span>)}</div>}
    </div>
    {current.selected && result.addressProblem === undefined && <OptimaAction source="router"
      choices={[current.selected, ...alternatives].map(({ member }) => routerChoice(member))} />}
    <details className="rt-preview-details">
      <summary>{current.rows.length} {current.rows.length === 1 ? 'model' : 'models'}</summary>
      {!showApis && apiChoices}
      <ul className="rt-preview-members" aria-label="Router members">
        {current.rows.map(({ member, rank, status, available }) => {
          const metric = memberMetric(result.selection, rank);
          const publicId = member.publicModelIds[format];
          return <li className="rt-preview-member" key={member.modelId}>
            <span className="rt-preview-name" title={member.displayName}>{member.displayName}</span>
            <span className={`rt-preview-dot${available ? ' rt-preview-ready' : ''}`} tabIndex={0} role="img" aria-label={status} data-tooltip={status} />
            {metric !== undefined && <span className="rt-preview-metric" tabIndex={0} data-tooltip={metric.title} aria-label={`${metric.title}: ${metric.text}`}>{metric.text}</span>}
            {publicId !== undefined && !publicId.startsWith('aa-release:')
              ? <CopyButton text={publicId} className="btn btn-ghost rt-preview-copy" label={<><span aria-hidden="true">⧉</span><span className="sr-only">Copy model id</span></>} />
              : <span tabIndex={0} data-tooltip="No public address" aria-label="Copy unavailable: no public address"><button type="button" className="btn btn-ghost rt-preview-copy" disabled aria-label="Copy model id"><span aria-hidden="true">⧉</span></button></span>}
          </li>;
        })}
      </ul>
    </details>
    {result.addressProblem === undefined && <p className="rt-preview-note">Can change per request.</p>}
    {saved ? panel : panel && <details><summary>See how it ranked</summary>{panel}</details>}
  </section>;
}

/** Saved reviewed and operator routers are looked up server-side, including routers without editable bodies. */
export function SavedRouterPickPreview({ modelGroupId, groups, enabled, inventory }: { modelGroupId: string; groups: readonly client.CompiledGroupView[]; enabled: boolean; inventory: readonly client.CompiledModelGroupInventory[] }) {
  const { request } = useGateway();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<client.ModelGroupPreview>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setResult(undefined); setError('');
    request(client.previewCompiledModelGroupRequest({ modelGroupId }), controller.signal)
      .then((json) => { if (!controller.signal.aborted) setResult(client.parseModelGroupPreview(json)); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [open, modelGroupId, groups, request]);
  return <div><button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>Show pick preview</button>
    {open && <Drawer title="Router pick preview" subtitle={inventory[0]?.publicModelId ?? modelGroupId} className="rt-preview-drawer" onClose={() => setOpen(false)}>
      {result === undefined ? <p role="status">{error || 'Loading pick preview…'}</p> : <RouterPickPreview result={result} enabled={enabled} inventory={inventory} saved />}
    </Drawer>}</div>;
}
