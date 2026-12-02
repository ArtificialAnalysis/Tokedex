// `/pricing/`: where every model's price comes from, how many are priced,
// and your own prices. A model with no price is refused under a budget until
// it is marked free or given a price, which is the one fix this page exists
// to make quick. The calls a model served before it had a price are listed
// apart, and a price set here can charge them too, in the days they were made.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  CACHE_RATE_NAMES,
  controlRequests,
  endpointPriceEditHref,
  estimateUnpricedCost,
  estimatedCallsText,
  formatUsd,
  normalisePerMillion,
  parsePricing,
  parseReprice,
  parseUnpricedUsage,
  priceSourceLabel,
  reviewedFactLabel,
  shortUtcDate,
  spendInWords,
  unpricedModelName,
  unpricedOf,
  type CacheRate,
} from '../../../src/user-management/shared.js';
import type { PriceRatesView, PricingRowView, RepriceView, UnpricedModelView } from '../../../src/user-management/shared-dto.js';
import { CacheRateFields } from '../cache-rate-fields.js';
import { Drawer, ErrorMessage, Field, PageHead, Stats } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { useGateway } from '../gateway.js';
import { useAlertsUnread } from './alerts-provider.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { DataTable, type Column } from './data-table.js';
import { useRequiredUserManagement } from './features.js';
import { UserManagementPage, useQueryState } from './page.js';
import { useAction, useLoaded } from './use-loaded.js';

export function PricingPage() {
  return (
    <UserManagementPage id="pricing" title="Pricing">
      <Pricing />
    </UserManagementPage>
  );
}

function perMillion(value: string | undefined): string {
  return value === undefined ? '—' : `${formatUsd(value)} / 1M`;
}

function Pricing() {
  const um = useRequiredUserManagement();
  const router = useRouter();
  const { request } = useGateway();
  const query = useQueryState();
  const pricing = useLoaded(controlRequests.pricing(), parsePricing);
  const unpriced = useLoaded(controlRequests.unpricedUsage(), parseUnpricedUsage);
  const action = useAction();
  const [editing, setEditing] = useState<PricingRowView | null>(null);
  const [freeing, setFreeing] = useState<PricingRowView | null>(null);
  const [repricing, setRepricing] = useState<UnpricedModelView | null>(null);
  // What the last price charged to calls already made, said once on the page.
  const [priced, setPriced] = useState<string | null>(null);
  // A price set here can clear the Alerts badge's count of models with no price: read it again too.
  const alerts = useAlertsUnread();
  const reload = () => {
    pricing.reload();
    unpriced.reload();
    alerts.refresh();
  };
  /** The price-list row a model's unpriced calls are priced through, or one for a model the list no longer has. */
  const rowFor = (row: UnpricedModelView): PricingRowView => pricing.value?.data.find((candidate) => candidate.provider === row.provider && candidate.model === row.model && candidate.source !== 'deployment')
    ?? { deploymentId: '', provider: row.provider, model: row.model, source: null, price: null, free: false, catalogueCapturedAt: null, catalogueReviewed: [], override: null };
  const manage = um.can('pricing.manage');
  const manageEndpoint = ['catalogue.manage', 'credentials.manage', 'credentials.read', 'pricing.manage'].every((permission) => um.canInstallWide(permission));
  // A budget's warning links here to fix one model: open what it asked for.
  useEffect(() => {
    const row = pricing.value?.data.find((candidate) => candidate.deploymentId === query.get('deployment'));
    if (row === undefined || !manage) return;
    if (row.source === 'deployment') {
      if (manageEndpoint) void router.push(endpointPriceEditHref(row.deploymentId, pricing.value?.models ?? [], row.provider));
      return;
    }
    if (query.get('action') === 'free') setFreeing(row);
    else if (query.get('action') === 'price') setEditing(row);
    query.set({ deployment: '', action: '' });
  }, [pricing.value]);
  // An alert about a model serving calls with no price links here: open its price.
  useEffect(() => {
    const named = query.get('unpriced');
    const row = unpriced.value?.data.find((candidate) => `${candidate.provider}:${candidate.model}` === named);
    if (row === undefined || pricing.value === null || !manage) return;
    if (row.uncoveredCalls > 0) setEditing(rowFor(row));
    else setRepricing(row);
    query.set({ unpriced: '' });
  }, [pricing.value, unpriced.value]);
  const value = pricing.value;
  const initialLoad = value === null && pricing.error === '';
  const columns: Column<PricingRowView>[] = [
    { id: 'model', header: 'Model', cell: (row) => <span className="mono">{row.model}</span>, sort: (row) => row.model },
    { id: 'provider', header: 'Provider', cell: (row) => row.provider, sort: (row) => row.provider },
    {
      id: 'source',
      header: 'Price from',
      cell: (row) => <span className={`chip ${row.source === null ? 'chip-warn' : row.source === 'override' ? 'chip-accent' : 'chip-neutral'}`}>{priceSourceLabel(row.source)}</span>,
      sort: (row) => row.source ?? '',
    },
    { id: 'input', header: 'Input', numeric: true, cell: (row) => (row.free ? 'Free' : perMillion(row.price?.input)) },
    // A price with no cache-read rate charges cached input at the input rate.
    { id: 'cached', header: 'Cached input', numeric: true, cell: (row) => (row.free ? 'Free' : row.price === null ? '—' : row.price.cachedInput === undefined ? 'Input rate' : perMillion(row.price.cachedInput)) },
    { id: 'output', header: 'Output', numeric: true, cell: (row) => (row.free ? 'Free' : perMillion(row.price?.output)) },
  ];
  if (manage) {
    columns.push({
      id: 'actions',
      header: 'Actions',
      className: 'actions',
      cell: (row) => row.source === 'deployment' ? (
        manageEndpoint ? <Link className="btn btn-ghost" href={endpointPriceEditHref(row.deploymentId, pricing.value?.models ?? [], row.provider)}>Edit endpoint price</Link>
          : <span className="notice">Managed with the custom endpoint</span>
      ) : (
        <span className="pricing-row-actions">
          {!row.free && (
            <button type="button" className="btn btn-ghost" onClick={() => setFreeing(row)}>
              Mark as free
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={() => setEditing(row)}>
            Set price
          </button>
          {row.override !== null && (
            <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => request(controlRequests.removePriceOverride(row.override!.id))).then((ok) => ok && reload())}>
              Use the default
            </button>
          )}
        </span>
      ),
    });
  }
  return (
    <div id="page-pricing" className="page">
      <PageHead title="Pricing" workspaceContext="shared" actions={<DocumentationLink slug="spend-and-usage" anchor="prices">Pricing guide</DocumentationLink>}>What each model costs, and where that price comes from. Budgets and usage reports count with these prices.</PageHead>
      <ErrorMessage error={pricing.error || action.error} retry={pricing.reload} />
      {/* Keep the summary above the table while its totals load. */}
      {(value !== null || initialLoad) && (
        <Stats
          values={[
            ['Models priced', value === null ? '—' : `${value.priced} of ${value.deployments}`],
            ['Calls this month', value?.month.calls.toLocaleString('en-US') ?? '—'],
            ['Calls with no price', value?.month.unpricedCalls.toLocaleString('en-US') ?? '—'],
            ['Estimated cost calls', value?.month.estimatedCalls.toLocaleString('en-US') ?? '—'],
          ]}
        />
      )}
      {value !== null && value.unpriced.length > 0 && (
        <p className="um-banner warn" role="status">
          {value.unpriced.length} model{value.unpriced.length === 1 ? ' has' : 's have'} no price. Under a budget, calls to {value.unpriced.length === 1 ? 'it are' : 'them are'} refused until you mark {value.unpriced.length === 1 ? 'it' : 'them'} free or set a price.
        </p>
      )}
      {priced !== null && (
        <p className="um-banner" role="status">
          {priced}
        </p>
      )}
      {unpriced.value !== null && unpriced.value.data.length > 0 && (
        <UnpricedCalls
          usage={unpriced.value.data}
          retentionDays={unpriced.value.retentionDays}
          manage={manage}
          onSetPrice={(row) => setEditing(rowFor(row))}
          onReprice={setRepricing}
        />
      )}
      {unpriced.value !== null && unpriced.value.data.length > 0 && <h3 className="section-title">Model prices</h3>}
      <DataTable
        label="Model prices"
        rows={value?.data ?? []}
        columns={columns}
        rowKey={(row) => row.deploymentId}
        loading={initialLoad}
        search={(row) => `${row.model} ${row.provider}`}
        // What the "Catalogue" in the Price from column means, on the table's own bar: a note about a column sits with its table.
        toolbar={<p className="notice tbl-note">Catalogue prices are the list prices captured for the models this gateway ships.</p>}
        empty={<p className="notice">This gateway has no models yet.</p>}
      />
      {editing !== null && (
        <PriceDrawer
          row={editing}
          unpriced={unpricedOf(unpriced.value, editing.provider, editing.model)}
          onClose={() => setEditing(null)}
          onSaved={(repriced) => {
            setEditing(null);
            setPriced(repriced === undefined ? null : repricedText(repriced));
            reload();
          }}
        />
      )}
      {repricing !== null && (
        <RepriceDialog
          row={repricing}
          onClose={() => setRepricing(null)}
          onPriced={(repriced) => {
            setRepricing(null);
            setPriced(repricedText(repriced));
            reload();
          }}
        />
      )}
      {freeing !== null && (
        <ConfirmDialog
          title={`Mark ${freeing.model} as free?`}
          body="Its calls then cost nothing in budgets and reports. Use this for a local or self-hosted model you do not pay per token for."
          confirmLabel="Mark as free"
          danger={false}
          onClose={() => setFreeing(null)}
          onConfirm={async () => {
            await um.withStepUp(() => request(controlRequests.markFree(freeing.provider, freeing.model)));
            reload();
          }}
        />
      )}
    </div>
  );
}

/** What pricing calls already made did, in a sentence for the page. */
function repricedText(repriced: RepriceView): string {
  if (repriced.calls === 0) return repriced.unpricedCalls === 0 ? 'The price is saved. No earlier calls were left to price.'
    : `The price is saved. ${repriced.unpricedCalls.toLocaleString('en-US')} earlier call${repriced.unpricedCalls === 1 ? '' : 's'} still ${repriced.unpricedCalls === 1 ? 'has' : 'have'} no price that covers ${repriced.unpricedCalls === 1 ? 'it' : 'them'}.`;
  const calls = `${repriced.calls.toLocaleString('en-US')} earlier call${repriced.calls === 1 ? '' : 's'}`;
  const cost = repriced.cost === null ? '' : `, adding ${spendInWords(repriced.cost)} to spend in the days they were made`;
  const estimated = estimatedCallsText(repriced.estimatedCalls, 'past');
  // Calls on a deployment the price does not reach stay as they were.
  const left = repriced.unpricedCalls === 0 ? '' : ` ${repriced.unpricedCalls.toLocaleString('en-US')} call${repriced.unpricedCalls === 1 ? ' still has' : 's still have'} no price that covers ${repriced.unpricedCalls === 1 ? 'it' : 'them'}.`;
  return `Priced ${calls}${cost}.${estimated}${left}`;
}

const day = (iso: string | null) => (iso === null ? '—' : shortUtcDate(new Date(iso)));

/** Calls served with no price, by provider model ID: what a price can still charge. */
function UnpricedCalls({ usage, retentionDays, manage, onSetPrice, onReprice }: {
  usage: readonly UnpricedModelView[];
  retentionDays: number;
  manage: boolean;
  onSetPrice: (row: UnpricedModelView) => void;
  onReprice: (row: UnpricedModelView) => void;
}) {
  const columns: Column<UnpricedModelView>[] = [
    {
      id: 'model',
      header: 'Model',
      cell: (row) => (
        <span className="stack-tight">
          <span className="mono">{unpricedModelName(row)}</span>
          {unpricedModelName(row) !== row.model && <span className="notice mono">{row.model}</span>}
        </span>
      ),
      sort: (row) => unpricedModelName(row),
    },
    { id: 'provider', header: 'Provider', cell: (row) => row.provider, sort: (row) => row.provider },
    { id: 'calls', header: 'Calls', numeric: true, cell: (row) => row.calls.toLocaleString('en-US'), sort: (row) => row.calls },
    { id: 'tokens', header: 'Tokens in / out', numeric: true, cell: (row) => `${row.inputTokens.toLocaleString('en-US')} / ${row.outputTokens.toLocaleString('en-US')}` },
    { id: 'first', header: 'First call', cell: (row) => day(row.firstSeenAt), sort: (row) => row.firstSeenAt ?? '' },
    { id: 'last', header: 'Last call', cell: (row) => day(row.lastSeenAt), sort: (row) => row.lastSeenAt ?? '' },
  ];
  if (manage) {
    columns.push({
      id: 'actions',
      header: 'Actions',
      className: 'actions',
      // Calls no price covers need one; calls a price covers can be charged with it.
      cell: (row) => row.uncoveredCalls > 0 ? (
        <button type="button" className="btn btn-secondary" onClick={() => onSetPrice(row)}>Set price</button>
      ) : (
        <button type="button" className="btn btn-secondary" onClick={() => onReprice(row)}>Price these calls</button>
      ),
    });
  }
  return (
    <section className="stack-tight" aria-labelledby="unpriced-calls-title">
      <h3 className="section-title" id="unpriced-calls-title">Calls with no price</h3>
      <p className="notice">
        Calls these models served before they had a price. They count as nothing in spend, and budgets refuse further calls until a price covers them. A price set here can also
        charge these calls, in the days they were made. Calls are kept to be priced for {retentionDays} days.
      </p>
      <DataTable
        label="Calls with no price"
        rows={usage}
        columns={columns}
        rowKey={(row) => `${row.provider}:${row.model}`}
        loading={false}
        empty={<p className="notice">Every call has a price.</p>}
      />
    </section>
  );
}

/** Prices a model's calls with no price at the price that covers it now, after saying what that charges. */
function RepriceDialog({ row, onClose, onPriced }: { row: UnpricedModelView; onClose: () => void; onPriced: (repriced: RepriceView) => void }) {
  const { request } = useGateway();
  const preview = useLoaded(controlRequests.repriceUnpriced(row.provider, row.model, true), parseReprice);
  const body = preview.value === null
    ? (preview.error === '' ? 'Working out what these calls cost…' : preview.error)
    : `${preview.value.calls.toLocaleString('en-US')} call${preview.value.calls === 1 ? '' : 's'} ${unpricedModelName(row)} served with no price are charged at the price that covers it now${preview.value.cost === null ? '' : `: ${spendInWords(preview.value.cost)}`}, in the days they were made. Budgets and reports count them from now on.${
      estimatedCallsText(preview.value.estimatedCalls, 'present')}`;
  return (
    <ConfirmDialog
      title={`Price the earlier calls of ${unpricedModelName(row)}?`}
      body={body}
      confirmLabel="Price calls"
      danger={false}
      onClose={onClose}
      onConfirm={async () => {
        onPriced(parseReprice(await request(controlRequests.repriceUnpriced(row.provider, row.model, false))));
      }}
    />
  );
}

function PriceDrawer({ row, unpriced, onClose, onSaved }: { row: PricingRowView; unpriced: UnpricedModelView | undefined; onClose: () => void; onSaved: (repriced: RepriceView | undefined) => void }) {
  const { request } = useGateway();
  const action = useAction();
  const [input, setInput] = useState(row.price?.input ?? '');
  const [output, setOutput] = useState(row.price?.output ?? '');
  const [note, setNote] = useState(row.override?.note ?? '');
  const [applyToUnpriced, setApplyToUnpriced] = useState(true);
  // Starts at the price it has now, so an override keeps the cache rates it does not change.
  const [cache, setCache] = useState<Record<CacheRate, string>>(() => ({ cachedInput: row.price?.cachedInput ?? '', cacheWrite: row.price?.cacheWrite ?? '', cacheWriteLong: row.price?.cacheWriteLong ?? '' }));
  const inputRate = normalisePerMillion(input);
  const outputRate = normalisePerMillion(output);
  // A blank cache rate is left out; one that is not a rate holds the save back.
  const cacheRate = (rate: CacheRate) => (cache[rate].trim() === '' ? undefined : normalisePerMillion(cache[rate]));
  const cacheInvalid = (rate: CacheRate) => cache[rate].trim() !== '' && cacheRate(rate) === null;
  const rates: PriceRatesView | null = inputRate === null || outputRate === null || CACHE_RATE_NAMES.some(cacheInvalid) ? null : {
    input: inputRate, output: outputRate,
    ...Object.fromEntries(CACHE_RATE_NAMES.flatMap((rate) => (cacheRate(rate) == null ? [] : [[rate, cacheRate(rate)!]]))),
  };
  const applying = unpriced !== undefined && applyToUnpriced;
  const spec = rates === null ? null : controlRequests.setPrice(row.provider, row.model, rates, note.trim() || undefined, applying);
  const estimate = unpriced === undefined || rates === null ? null : estimateUnpricedCost(unpriced, rates);
  return (
    <Drawer
      title={`Price for ${row.model}`}
      subtitle={`${row.provider} · now from ${priceSourceLabel(row.source).toLowerCase()}`}
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={spec === null || action.pending}
            onClick={() => {
              if (spec === null) return;
              let saved: unknown;
              void action.run(async () => { saved = await request(spec); }).then((ok) => {
                if (!ok) return;
                const repriced = applying && typeof saved === 'object' && saved !== null ? (saved as Record<string, unknown>)['repriced'] : undefined;
                onSaved(repriced === undefined ? undefined : parseReprice(repriced));
              });
            }}
          >
            Save price
          </button>
        </>
      }
    >
      <p className="notice">In US dollars per million tokens. This override wins over catalogue rates for this provider and upstream model, and replaces all of them: a cache rate left blank is charged at the input rate. Endpoint-specific prices take precedence and are edited with the custom endpoint.</p>
      <div className="field-row">
        <Field label="Input ($ per 1M tokens)">
          <input className="input" inputMode="decimal" value={input} onChange={(event) => setInput(event.target.value)} aria-invalid={input !== '' && inputRate === null} />
        </Field>
        <Field label="Output ($ per 1M tokens)">
          <input className="input" inputMode="decimal" value={output} onChange={(event) => setOutput(event.target.value)} aria-invalid={output !== '' && outputRate === null} />
        </Field>
      </div>
      <CacheRateFields unit="($ per 1M tokens)" values={cache} onChange={(rate, value) => setCache((held) => ({ ...held, [rate]: value }))} invalid={cacheInvalid} />
      <Field label="Note (optional)" hint="Where the price comes from: a contract or a price page.">
        <input className="input" value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
      {unpriced !== undefined && (
        <label className="field">
          <span className="field-label">
            <input type="checkbox" checked={applyToUnpriced} onChange={(event) => setApplyToUnpriced(event.target.checked)} /> Also price the {unpriced.calls.toLocaleString('en-US')} earlier call{unpriced.calls === 1 ? '' : 's'} with no price
          </span>
          <span className="field-hint">
            {unpriced.firstSeenAt === null ? 'They are' : `Made since ${day(unpriced.firstSeenAt)}, they are`} charged to the days they were made{estimate === null ? '' : `: ${estimate > 0 && estimate < 0.01 ? '' : 'about '}${spendInWords(estimate)} at these rates`}.
            {estimatedCallsText(unpriced.estimatedCalls, 'present')}
          </span>
        </label>
      )}
      {row.catalogueCapturedAt !== null && <p className="notice">The catalogue's list price was captured on {row.catalogueCapturedAt}.</p>}
      {row.catalogueReviewed.map((source) => (
        <a key={source.fact} className="doc-link" href={source.documentation} target="_blank" rel="noopener noreferrer">
          {reviewedFactLabel(source.fact)}: the provider's price page, read {source.retrievedAt} →
        </a>
      ))}
      <ErrorMessage error={action.error} />
    </Drawer>
  );
}
