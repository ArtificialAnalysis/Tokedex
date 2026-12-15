/** @jsxRuntime automatic @jsxImportSource react */
import Link from 'next/link';
import { useEffect, useId, useState } from 'react';
import type * as client from '../../src/client.js';
import { Drawer, Empty, ErrorMessage, Field } from './common.js';
import { useGateway } from './gateway.js';
import {
  apiFormatLabel,
  availabilityFilters,
  availabilityMatches,
  filterModelInventory,
  modelRouteActions,
  playgroundLink,
  providerOptions,
  type AvailabilityFilter,
  type ModelInventoryRow,
  type ModelInventoryRoute,
} from './models-inventory.js';
import { modelToggleKey, type ModelToggleDrafts, type ModelToggleField, type ModelToggleKind } from './model-toggle-drafts.js';
import { ModelNameCell } from './model-name-cell.js';
import { MAX_OPTIMA_MODELS, OptimaAction } from './optima-review.js';
import { dormantProviderOrders, modelProviderRouting, modelProviders, type DormantProviderOrder, type ModelProviderContext, type ProviderOrderChange } from './model-providers.js';
import { ProvidersCell } from './model-provider-cells.js';
import { ModelProvidersSection, ProviderPinSection, ProviderRoutingSection } from './model-provider-sections.js';
import { NativeBatchCapabilities } from './native-batch-capabilities.js';
import { playgroundModelHref } from './models-playground.js';
import { CopyButton } from './user-management/copy-button.js';
import { ConfirmDialog } from './user-management/confirm-dialog.js';
import { useUserManagement } from './user-management/features.js';
import type { ModelsAvailability } from './user-management/model-access.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';
import { controlRequests, parseUnpricedUsage, ratesInWords, scopedHref, shortUtcDate, unpricedOf, unpricedPriceHref } from '../../src/user-management/shared.js';
import { useCapabilityRead } from './user-management/use-loaded.js';
import { modelPriceLine, modelPriceText, type ModelAvailabilityStatus, type ModelPriceView } from '../../src/user-management/workspaces.js';
import { providerModelPrice } from './models-inventory.js';

type StageToggle = (kind: ModelToggleKind, id: string, field: ModelToggleField, value: boolean) => void;
const PAGE_SIZE = 50;
const FILTERS = ['All models', 'Enabled', 'Needs attention', 'Disabled'] as const;
const STATUS_FILTERS = ['all', 'enabled', 'needs-attention', 'disabled'] as const;

function Status({ row }: { row: Pick<ModelInventoryRow, 'status' | 'statusLabel'> }) {
  const tone = row.status === 'available' ? 'served' : row.status === 'needs-attention' ? 'partial' : row.status;
  return <span className={`models-status models-status-${tone}`}>{row.statusLabel}</span>;
}

function Pager({ page, count, onChange }: { page: number; count: number; onChange: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  return <div className="models-pagination">
    <span className="muted" role="status">{count === 0 ? 'No results' : `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, count)} of ${count}`}</span>
    {pages > 1 && <div className="actions"><button className="btn btn-secondary" disabled={page === 0} onClick={() => onChange(page - 1)}>Previous</button><span className="muted">Page {page + 1} of {pages}</span><button className="btn btn-secondary" disabled={page + 1 >= pages} onClick={() => onChange(page + 1)}>Next</button></div>}
  </div>;
}

const AVAILABILITY_WORDS: Readonly<Record<ModelAvailabilityStatus, { readonly label: string; readonly tone: string }>> = {
  workspace_paused: { label: 'Workspace paused', tone: 'warn' },
  available: { label: 'Available', tone: 'ok' },
  restricted: { label: 'Restricted', tone: 'warn' },
  not_listed: { label: 'Not on its list', tone: 'muted' },
  provider_off: { label: 'Provider off', tone: 'warn' },
  needs_provider_key: { label: 'Needs a provider key', tone: 'muted' },
};

/** What a model's providers are read against: the inventory's deployments, and the selected workspace's provider statuses and names. */
export function providerContext(deployments: readonly client.CompiledDeploymentView[], availability: ModelsAvailability | null): ModelProviderContext {
  const reported = new Map((availability?.place === null ? [] : availability?.providers ?? []).map((provider) => [provider.id, provider]));
  return { deployments, statusOf: (id) => reported.get(id)?.status, nameOf: (id) => reported.get(id)?.displayName };
}

/** One public model ID per row; route detail and editing are disclosed on demand. */
export function ModelsBrowser({ rows, deployments = [], query, onQueryChange, provider, onProviderChange, onSelect, onAdd, onQualifyCustom, locked, availability = null, now = Date.now() }: {
  rows: readonly ModelInventoryRow[];
  /** The deployments the inventory reports, which name and price each model's providers. */
  deployments?: readonly client.CompiledDeploymentView[];
  query: string;
  onQueryChange: (value: string) => void;
  /** A provider id the rows are filtered to, or empty; one no row names filters nothing. */
  provider: string;
  onProviderChange: (value: string) => void;
  onSelect: (id: string) => void;
  onAdd?: (() => void) | undefined;
  onQualifyCustom?: ((model: client.CustomModelRow) => void) | undefined;
  locked: boolean;
  /** With user management: what the selected workspace can call, and which models are restricted. */
  availability?: ModelsAvailability | null;
  /** The time recently added models are judged new at; the current time by default. */
  now?: number;
}) {
  const titleId = useId();
  const emptyId = useId();
  const [status, setStatus] = useState<(typeof STATUS_FILTERS)[number]>('all');
  const [dialect, setDialect] = useState('');
  const [requestedPage, setPage] = useState(0);
  const [checked, setChecked] = useState<readonly string[]>([]);
  const { authSignal } = useGateway();
  const scope = useWorkspaceScope();
  // Only the session shell has a workspace selector. Let it settle before accepting a selection.
  const choosing = scope?.settled === false;
  useEffect(() => setChecked([]), [authSignal, scope?.id]);
  // Selections follow the full inventory, independent of search, filters and pagination.
  const byId = new Map(rows.map((row) => [row.publicModelId, row]));
  const selections = checked.map((name) => ({ name, releaseSlug: byId.get(name)?.releaseSlug }));
  const atLimit = selections.length >= MAX_OPTIMA_MODELS;
  useEffect(() => setPage(0), [query, provider]);
  const dialects = [...new Set(rows.flatMap((row) => row.routes.map((route) => route.clientDialectId)))].sort();
  const activeDialect = dialects.includes(dialect) ? dialect : '';
  // The providers the gateway reports for the selected workspace's models, named as it names them.
  const context = providerContext(deployments, availability);
  const providerName = (id: string) => context.nameOf?.(id) ?? deployments.find((deployment) => deployment.providerId === id && deployment.providerName !== undefined)?.providerName ?? id;
  const providers = providerOptions(rows, providerName);
  const activeProvider = providers.some((option) => option.id === provider) ? provider : '';
  const [reach, setReach] = useState<AvailabilityFilter>('all');
  const reachFilters = availability === null ? [] : availabilityFilters(availability.place);
  const reachOf = (candidates: readonly ModelInventoryRow[], filter: AvailabilityFilter) => (availability === null ? candidates : candidates.filter((row) => availabilityMatches(row, availability, filter)));
  const filtered = reachOf(filterModelInventory(rows, { query, status, clientDialectId: activeDialect || undefined, provider: activeProvider || undefined }), reach);
  const inPlace = availability !== null && availability.place !== null;
  const showsAccess = availability !== null && availability.accessOf(rows[0]?.publicModelId ?? '') !== undefined;
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
  return <section aria-labelledby={titleId} className="models-browser">
    <div className="models-browser-heading">
      <div><h3 id={titleId} className="sr-only">Models</h3><p className="muted">Select models to compare on your own tasks in Optima.</p></div>
      <div className="row">
        {atLimit && <span role="status">Limit of {MAX_OPTIMA_MODELS} models</span>}
        {selections.length > 0 && <button type="button" className="btn btn-ghost" onClick={() => setChecked([])}>Clear selection</button>}
        <OptimaAction source="models" choices={selections} />
        {onAdd && <button className="btn btn-primary" disabled={locked} onClick={onAdd}>+ Add model</button>}
      </div>
    </div>
    <div className="models-quick-filters" role="group" aria-label="Filter model status">
      {FILTERS.map((label, index) => <button key={label} className={`btn ${status === STATUS_FILTERS[index] ? 'btn-primary' : 'btn-secondary'}`} aria-pressed={status === STATUS_FILTERS[index]} onClick={() => { setStatus(STATUS_FILTERS[index]!); setPage(0); }}>{label}<span className="models-filter-count">{filterModelInventory(rows, { status: STATUS_FILTERS[index] }).length}</span></button>)}
    </div>
    {reachFilters.length > 0 && <div className="models-quick-filters" role="group" aria-label="Filter by workspace availability">
      {reachFilters.map(([id, label]) => <button key={id} className={`btn ${reach === id ? 'btn-primary' : 'btn-secondary'}`} aria-pressed={reach === id} onClick={() => { setReach(id); setPage(0); }}>{label}{availability?.loaded !== false && <span className="models-filter-count">{reachOf(rows, id).length}</span>}</button>)}
    </div>}
    <div className="models-filters">
      <Field label="Search models"><input id="models-filter" className="input" type="search" placeholder="Search model IDs or destinations" value={query} onChange={(event) => { onQueryChange(event.target.value); setPage(0); }} /></Field>
      <Field label="API format"><select className="input" value={activeDialect} onChange={(event) => { setDialect(event.target.value); setPage(0); }}><option value="">All API formats</option>{dialects.map((value) => <option key={value} value={value}>{apiFormatLabel(value)}</option>)}</select></Field>
      {providers.length > 0 && <Field label="Provider"><select className="input" value={activeProvider} onChange={(event) => { onProviderChange(event.target.value); setPage(0); }}><option value="">All providers</option>{providers.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select></Field>}
    </div>
    {activeProvider !== '' && <p className="models-filter-note" role="status">Showing the models {providerName(activeProvider)} can serve.<button type="button" className="btn btn-ghost" onClick={() => { onProviderChange(''); setPage(0); }}>Show all providers</button></p>}
    <div className={`card models-list${inPlace || showsAccess ? ' models-list-access' : ''}`}>
      <div className="tbl-scroll" role="group" aria-label="Model table" tabIndex={0}>
        <table className="tbl" aria-describedby={filtered.length === 0 ? emptyId : undefined}>
          <thead><tr><th>Model ID</th><th>Providers</th><th>API formats</th><th>Setup status</th>{inPlace && <th>In {availability.place}</th>}{inPlace && <th>Price per 1M tokens</th>}{showsAccess && <th>Workspace access</th>}</tr></thead>
          <tbody>{filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => {
            const custom = row.routes.find((route) => route.customModel?.revision !== undefined)?.customModel;
            return <tr key={row.publicModelId} className={row.pending ? 'models-row-changed' : undefined}>
            <ModelNameCell row={row} now={now} onSelect={onSelect} selection={
              <input type="checkbox" aria-label={`Select ${row.publicModelId} for comparison`} checked={checked.includes(row.publicModelId)}
                disabled={choosing || (atLimit && !checked.includes(row.publicModelId))} onChange={(event) => {
                  setChecked(event.target.checked ? [...checked, row.publicModelId] : checked.filter((id) => id !== row.publicModelId));
                }} />
            } />
            <td><ProvidersCell row={row} providers={modelProviders(row, context)} place={availability?.place ?? null} /></td>
            <td><div className="models-api-labels">{[...new Set(row.routes.map((route) => route.clientDialectId))].map((value) => <span key={value} className="tag">{apiFormatLabel(value)}</span>)}</div></td>
            <td>{onQualifyCustom && custom && custom.provider === undefined ? <button type="button" className="btn btn-ghost" disabled={locked}
              onClick={() => onQualifyCustom(custom)}><Status row={row} /> · {custom.status === 'testing' || custom.status === 'served' ? 'Qualification status' : 'Qualify'}</button> : <Status row={row} />}<div className="muted models-row-note">{row.statusDetail}</div></td>
            {inPlace && <td><AvailabilityCell status={availability.statusOf(row.publicModelId)} /></td>}
            {inPlace && <td><PriceCell availability={availability} modelId={row.publicModelId} /></td>}
            {showsAccess && <td><AccessCell availability={availability} modelId={row.publicModelId} /></td>}
          </tr>;
          })}</tbody>
        </table>
      </div>
      {filtered.length === 0 && <div id={emptyId} className="tbl-empty"><Empty title={rows.length === 0 ? 'No public model IDs' : 'No matching models'}>{rows.length === 0 ? 'Check the catalogue or add a model ID to configure a route.' : 'Try another model ID, destination, or API format.'}</Empty></div>}
    </div>
    <Pager page={page} count={filtered.length} onChange={setPage} />
    <p className="muted models-footnote">Setup status reflects the gateway configuration, not a live provider check. Workspace and API-key permissions still apply.</p>
  </section>;
}

function AvailabilityCell({ status }: { status: ModelAvailabilityStatus | undefined }) {
  if (status === undefined) return <span className="muted">—</span>;
  const words = AVAILABILITY_WORDS[status];
  return <span className={`avail avail-${words.tone}`}><span className="adot" aria-hidden="true" />{words.label}</span>;
}

/** What a model costs in the selected workspace: shown only for one its keys can call there. */
function PriceCell({ availability, modelId }: { availability: ModelsAvailability; modelId: string }) {
  const text = modelPriceText(availability.pricesOf(modelId));
  return text === null ? <span className="muted">—</span> : <span className="mono">{text}</span>;
}

function AccessCell({ availability, modelId }: { availability: ModelsAvailability; modelId: string }) {
  const access = availability.accessOf(modelId);
  if (access === undefined) return null;
  return <span className="stack-tight">
    <span>{access.text}</span>
    {access.detail !== null && <span className="muted models-row-note">{access.detail}</span>}
    {availability.manage !== undefined && <button type="button" className="btn btn-ghost models-access-btn" onClick={() => availability.manage?.(modelId)}>Manage access</button>}
  </span>;
}

function RouteSettings({ route, view, busy, drafts, stageToggle, changeDescription }: {
  route: ModelInventoryRoute; view: client.CompiledAddressesView | null; busy: boolean;
  drafts: ModelToggleDrafts; stageToggle: StageToggle; changeDescription: string;
}) {
  const group = route.modelGroup ?? route.source ?? route.group;
  if (group === undefined) return null;
  const kind = route.modelGroup ? 'modelGroup' : 'group';
  const id = route.modelGroup?.modelGroupId ?? route.source?.groupId ?? route.group!.groupId;
  const draft = drafts.get(modelToggleKey(kind, id));
  const enabled = draft?.enabled ?? group.enabled;
  const listed = draft?.listed ?? group.listed;
  const addresses = route.modelGroup?.addresses.map((entry) => entry.address) ?? route.source?.addresses ?? [];
  return <div className="models-route-settings">
    <label className="check-label"><input type="checkbox" checked={enabled} disabled={busy} aria-label={`Enable ${id}`} aria-description={draft ? changeDescription : undefined} onChange={(event) => stageToggle(kind, id, 'enabled', event.target.checked)} />Accept requests</label>
    {view !== null && <label className="check-label"><input type="checkbox" checked={listed} disabled={busy || !enabled} aria-label={`List ${id} in /v1/models`} aria-description={draft ? changeDescription : undefined} onChange={(event) => stageToggle(kind, id, 'listed', event.target.checked)} />Show in model list</label>}
    <p className="muted">These settings apply to {addresses.length > 0 ? [...new Set(addresses)].join(', ') : 'this underlying route'} and any routers that use it.{draft ? ` ${changeDescription}. Close details to save or discard.` : ''}</p>
  </div>;
}

/** What a model costs in the selected workspace, per provider and upstream model its keys can reach there. */
function PriceSection({ availability, modelId, place }: { availability: ModelsAvailability; modelId: string; place: string }) {
  const prices = availability.pricesOf(modelId);
  if (prices === undefined || prices.length === 0) return null;
  const name = (id: string) => availability.providers.find((provider) => provider.id === id)?.displayName ?? id;
  return <section aria-label={`Price in ${place}`}><h4>Price in {place}</h4>
    <ul className="models-provider-list">{prices.map((entry) => <li key={`${entry.provider}:${entry.model}`} className="models-provider">
      <strong>{name(entry.provider)}</strong>
      <span className="models-row-note">{modelPriceLine(entry)}</span>
      <span className="muted mono models-row-note">{entry.model}</span>
    </li>)}</ul>
  </section>;
}

/**
 * One model's routes and settings; a reader who changes nothing (`readOnly`)
 * is offered its ID and the Playground only. With a workspace selected it
 * says whether that workspace's keys can call the model, as the table does,
 * and opens the Playground there only when they can.
 */
export function ModelDetails({ row, view, busy, locked, readOnly, drafts, stageToggle, changeDescription, onClose, onRouting, onRename, onGroup, onEditCustom, onQualifyCustom, onDeleteCustom, onAddCustomProvider, onSetCustomListed, customModels, availability = null, deployments = [], onProviderRouting, onProviderRoutingReset, onProviderOrderSave, providerRoutingSaved = false }: {
  row: ModelInventoryRow; view: client.CompiledAddressesView | null; busy: boolean; locked: boolean; readOnly: boolean;
  /** The deployments the inventory reports, which name and price the model's providers. */
  deployments?: readonly client.CompiledDeploymentView[];
  /** Opens the provider routing editor; absent where it cannot be changed. */
  onProviderRouting?: (() => void) | undefined;
  /** Clears a provider order saved for the model that its editor does not list; absent where it cannot be changed. */
  onProviderRoutingReset?: ((order: DormantProviderOrder) => Promise<void>) | undefined;
  /** Saves provider orders dragged in the details, one edit per API format; absent where they cannot be changed. */
  onProviderOrderSave?: ((changes: readonly ProviderOrderChange[]) => Promise<void>) | undefined;
  /** The provider routing was just saved from these details. */
  providerRoutingSaved?: boolean;
  drafts: ModelToggleDrafts; stageToggle: StageToggle; changeDescription: string;
  onClose: () => void; onRouting: (row: client.CompiledAddressRow) => void; onRename: (row: client.CompiledAddressRow) => void;
  onGroup: (id: string) => void; onDeleteCustom: (model: client.CustomModelRow) => Promise<void>;
  /** Edit a custom model; `price` opens a model from a provider at its price. */
  onEditCustom?: (model: client.CustomModelRow, focus?: 'price') => void;
  onQualifyCustom?: ((model: client.CustomModelRow) => void) | undefined;
  onAddCustomProvider?: (() => void) | undefined;
  onSetCustomListed?: ((listed: boolean, expectedListed: boolean) => Promise<void>) | undefined;
  customModels?: readonly client.CustomModelRow[];
  availability?: ModelsAvailability | null;
}) {
  const [confirmDelete, setConfirmDelete] = useState<client.CustomModelRow | null>(null);
  const [listingError, setListingError] = useState('');
  const userManagement = useUserManagement();
  // Links open in the workspace the page shows, never one remembered from another tab.
  const scope = useWorkspaceScope();
  const scopeId = scope?.id ?? null;
  // Until the selector has chosen, the page names no workspace yet: that is not every workspace.
  const choosing = scope !== null && !scope.settled;
  const place = availability?.place ?? null;
  const inPlace = place === null ? undefined : availability!.statusOf(row.publicModelId);
  // What the workspace shown may call, read now: never while its read is pending or has failed, even with an earlier reply on screen.
  const known = place === null || availability!.current;
  const here = place === null ? null : { status: inPlace, current: known };
  const canReadProviders = userManagement === null || userManagement.principal.kind === 'master' || userManagement.canInstallWide('credentials.read');
  const models = customModels ?? [...new Set(row.routes.flatMap((route) => route.customModel ?? []))];
  const custom = models.find((model) => model.provider === undefined);
  const hosted = models.filter((model) => model.provider !== undefined);
  const sharedListed = hosted[0]?.listed;
  const usage = useCapabilityRead(hosted.length === 0 ? null : controlRequests.unpricedUsage(), parseUnpricedUsage);
  // A provider's price as the workspace shown pays it, where its availability says; else the catalogue's.
  const paid = place === null ? undefined : availability!.pricesOf(row.publicModelId);
  const providers = modelProviders(row, { ...providerContext(deployments, availability), priceOf: (id) => {
    const entry = paid?.find((candidate) => candidate.provider === id);
    return entry === undefined ? undefined : { free: entry.free, ...(entry.price === null ? {} : { price: entry.price }) };
  } });
  const providersHref = canReadProviders ? scopedHref('/providers/', scopeId) : null;
  const routing = modelProviderRouting(row, providerContext(deployments, availability));
  // The Playground for a pinned request: on the first API the Playground submits, in the workspace shown.
  const pinRoute = row.routes.find((route) => modelRouteActions(row.publicModelId, route, true).playground !== null);
  const pinProvider = providers.find((provider) => provider.status === 'connected') ?? providers[0];
  const pinPlayground = pinRoute === undefined || pinProvider === undefined ? null
    : playgroundLink(playgroundModelHref(row.publicModelId, pinRoute.clientDialectId, pinProvider.id), scope, here === null ? null : { ...here, listed: pinRoute.listed }).href;
  const settings = new Map<string, ModelInventoryRoute>();
  for (const route of row.routes) {
    const id = route.modelGroup ? `modelGroup:${route.modelGroup.modelGroupId}` : route.source ? `group:${route.source.groupId}` : route.group ? `group:${route.group.groupId}` : null;
    if (id !== null) settings.set(id, route);
  }
  return <>
    <Drawer title="Model details" subtitle={row.publicModelId} className="models-detail-drawer" initialFocus=".models-detail-identity button" onClose={onClose} footer={<button className="btn btn-secondary" onClick={onClose}>Done</button>}>
      <div className="models-detail">
        <div className="models-detail-identity"><code>{row.publicModelId}</code><CopyButton text={row.publicModelId} label="Copy model ID" /></div>
        {row.addedAt !== undefined && <p className="muted">Added to the catalogue: {row.addedAt}</p>}
        {custom?.revision !== undefined && custom.provider === undefined && onQualifyCustom && <button type="button" className="btn btn-secondary" disabled={locked} onClick={() => onQualifyCustom(custom)}>Qualify / status</button>}
        {place !== null && <p className="models-detail-place">In {place}: <AvailabilityCell status={inPlace} /></p>}
        {place !== null && providers.length === 0 && <PriceSection availability={availability!} modelId={row.publicModelId} place={place} />}
        {place !== null && availability!.error !== '' && <ErrorMessage error={`What ${place} can call could not be read, so its Playground is not offered. ${availability!.error}`} retry={availability!.reload} />}
        {choosing && <p className="muted">Checking which workspace this page shows before offering its Playground…</p>}
        {!known && availability!.error === '' && <p className="muted">Checking what {place} can call before offering its Playground…</p>}
        {providers.length > 0 && <>
          <ModelProvidersSection providers={providers} place={place} providersHref={providersHref} custom={routing.custom === true} />
          <ProviderRoutingSection providers={providers} routing={routing} dormant={view === null ? [] : dormantProviderOrders(row, routing, view.sourceEdits)} place={place} saved={providerRoutingSaved}
            onChange={readOnly || locked ? undefined : onProviderRouting} onReset={readOnly || locked ? undefined : onProviderRoutingReset}
            onSave={readOnly ? undefined : onProviderOrderSave} locked={locked} providersHref={providersHref} />
          <ProviderPinSection providers={providers} playgroundHref={pinPlayground} />
        </>}
        {row.typeLabel === 'Router' && <p className="muted">A router picks a model for each request. That model&apos;s own provider routing then picks the provider.</p>}
        <div><p className="muted models-detail-label">Setup status</p><Status row={row} /><p className="muted">{row.statusDetail}</p></div>
        <section><h4>Routing by API format</h4>
          {row.routes.map((route, index) => {
            const actions = modelRouteActions(row.publicModelId, route, readOnly);
            const playground = playgroundLink(actions.playground, scope, here === null ? null : { ...here, listed: route.listed });
            return <article className="models-detail-route" key={`${route.clientDialectId}:${index}`}>
              <div className="models-route-heading"><h5>{apiFormatLabel(route.clientDialectId)}</h5><Status row={route} /></div>
              <p>Routes to <strong>{route.targetLabel}</strong></p><p className="muted">{route.statusDetail}</p>
              {route.address?.listed !== undefined && <p className="muted">This model ID has a separate {route.address.listed ? 'visible' : 'hidden'} discovery setting for this API. Changing the shared route visibility below does not change that setting.</p>}
              {route.status === 'needs-attention' && route.group?.available === false && route.group.gatewayStatus !== 'unsupported_by_gateway' && <p>{canReadProviders ? <Link className="models-name" href={scopedHref('/providers/', scopeId)}>Check provider credentials</Link> : 'Ask an administrator to check provider credentials.'}</p>}
              <div className="actions models-detail-actions">
                {playground.href !== null && <Link className="btn btn-secondary" href={playground.href}>Open in Playground</Link>}
                {playground.blocked && <span className="muted">Not callable in {place}, so not offered in its Playground.</span>}
                {playground.unknown && <span className="muted">Hidden from the model list or turned off, so not offered in {place}&apos;s Playground.</span>}
                {actions.routing && <button className="btn btn-secondary" disabled={locked} aria-label={`Change routing ${row.publicModelId} on ${route.clientDialectId}`} onClick={() => onRouting(route.address!)}>Change routing</button>}
                {actions.rename && <button className="btn btn-ghost" disabled={locked} aria-label={`Rename ${row.publicModelId} on ${route.clientDialectId}`} onClick={() => onRename(route.address!)}>Rename</button>}
                {actions.editGroup && <button className="btn btn-ghost" disabled={locked} onClick={() => onGroup(route.modelGroup!.modelGroupId)}>Edit router</button>}
              </div>
              <details className="models-advanced"><summary>Technical details &amp; Batch support</summary><dl><dt>API format</dt><dd className="mono">{route.clientDialectId}</dd><dt>Route ID</dt><dd className="mono">{route.address?.groupId ?? route.group?.groupId ?? route.modelGroupInventory?.modelGroupId ?? 'Custom endpoint'}</dd></dl><NativeBatchCapabilities capabilities={route.group?.nativeBatch ?? route.modelGroupDialect?.nativeBatch} />
                {route.modelGroupDialect && <ul>{route.modelGroupDialect.candidates.map((candidate) => <li key={candidate.groupId}>{candidate.modelId}: {candidate.available ? 'configured' : 'not available'}</li>)}</ul>}
              </details>
            </article>;
          })}
        </section>
        {settings.size > 0 && !readOnly && <section><h4>Access &amp; discovery</h4><p className="muted">Hiding a model from discovery does not block requests. Workspace and API-key permissions still apply.</p>{[...settings].map(([id, route]) => <div className="models-detail-route" key={id}><h5>{route.targetLabel}{route.kind === 'group' && ` · ${apiFormatLabel(route.clientDialectId)}`}</h5><RouteSettings route={route} view={view} busy={busy} drafts={drafts} stageToggle={stageToggle} changeDescription={changeDescription} /></div>)}</section>}
        {sharedListed !== undefined && <section><h4>Model visibility</h4><p>{sharedListed ? 'Shown in the model list.' : 'Hidden from the model list. Authorized clients can still call it by ID.'}</p>
          <ErrorMessage error={listingError} />
          {!readOnly && <div className="models-detail-actions">
            {onSetCustomListed && <button className="btn btn-secondary" disabled={locked} onClick={() => {
              setListingError('');
              void onSetCustomListed(!sharedListed, sharedListed).catch((error: unknown) => setListingError(error instanceof Error ? error.message : 'Saving model visibility failed'));
            }}>{sharedListed ? 'Hide from model list' : 'Show in model list'}</button>}
            {onAddCustomProvider && <button className="btn btn-secondary" disabled={locked} onClick={onAddCustomProvider}>Add provider</button>}
          </div>}
        </section>}
        {hosted.map((model) => <ProviderModelSection key={model.provider} model={model} providerName={deployments.find((deployment) => deployment.providerId === model.provider)?.providerName ?? model.provider!}
          charged={paid?.find((entry) => entry.provider === model.provider && entry.model === model.upstreamModelId)} earlier={unpricedOf(usage.value, model.provider!, model.upstreamModelId)}
          readOnly={readOnly} locked={locked} onEdit={onEditCustom === undefined || model.revision === undefined ? undefined : (focus) => onEditCustom(model, focus)}
          onQualify={onQualifyCustom === undefined || model.revision === undefined ? undefined : () => onQualifyCustom(model)} onDelete={() => setConfirmDelete(model)} />)}
        {custom && <section><h4>Custom endpoint</h4><dl><dt>Server</dt><dd className="mono">{custom.origin}</dd><dt>Upstream model ID</dt><dd className="mono">{custom.upstreamModelId}</dd><dt>Native protocol</dt><dd>{custom.protocol ?? 'Invalid declaration'}</dd><dt>Credential</dt><dd>{custom.credential ? `${custom.credential.name} (${custom.credential.source === 'provider' ? 'provider key or pool' : custom.credential.source === 'pool' ? 'key pool' : custom.credential.source === 'custody' ? 'stored key' : 'environment'})` : 'None'}</dd><dt>Endpoint pricing</dt><dd>{custom.price === undefined ? 'Not set — qualification unavailable' : 'free' in custom.price ? 'Explicitly free' : ratesInWords(custom.price)}</dd><dt>Qualification</dt><dd>{custom.status === 'requalification' ? 'Requalification required' : custom.qualification?.status ?? 'Pending'}</dd><dt>Show in model list</dt><dd>{custom.listed ? 'Yes' : 'No'}</dd></dl><span className="badge-unreviewed">Custom · not catalogue-reviewed</span>{!readOnly && <div className="models-detail-actions">{custom.revision !== undefined && onEditCustom !== undefined && <button className="btn btn-secondary" disabled={locked} onClick={() => onEditCustom(custom)}>Edit custom model</button>}<button className="btn btn-danger" disabled={locked} onClick={() => setConfirmDelete(custom)}>Delete custom model</button></div>}</section>}
      </div>
    </Drawer>
    {confirmDelete && <ConfirmDialog title={confirmDelete.provider === undefined ? 'Delete custom model?' : 'Remove provider?'}
      body={confirmDelete.provider === undefined ? <>Clients using <code>{row.publicModelId}</code> will no longer be able to call this custom endpoint through the gateway.</>
        : <><code>{row.publicModelId}</code> will stop using <code>{confirmDelete.provider}</code>. {hosted.length > 1 ? 'Its other providers stay available.' : 'Clients will lose this model ID.'}</>}
      confirmLabel={confirmDelete.provider === undefined ? 'Delete custom model' : 'Remove provider'} onClose={() => setConfirmDelete(null)} onConfirm={async () => {
        await onDeleteCustom(confirmDelete);
        setConfirmDelete(null);
      }} />}
  </>;
}

const API_NAMES: Readonly<Record<string, string>> = { 'openai.chat-completions': 'Chat Completions', 'openai.responses': 'Responses', 'anthropic.messages': 'Messages' };
const PROVIDER_API_NAMES: Readonly<Record<string, string>> = { ...API_NAMES, 'google.generate-content': 'Gemini GenerateContent', 'bedrock.converse': 'Bedrock Converse' };

/** Which client APIs reach a model from a provider: all three, the others translated to its own. */
function translatedText(protocol: string): string {
  const own = API_NAMES[protocol] ?? protocol;
  const others = Object.entries(API_NAMES).filter(([id]) => id !== protocol).map(([, name]) => name);
  return `Any of the three. Calls on ${others.join(' and ')} are translated to ${own}, dropping what it cannot carry.`;
}

/** A model added from a catalogue provider: which provider serves it, as what, and its price, which can be set here. */
function ProviderModelSection({ model, providerName, charged, earlier, readOnly, locked, onEdit, onQualify, onDelete }: {
  model: client.CustomModelRow; providerName: string;
  /** What the workspace shown is charged for it, where its availability says: a price override, without a price of its own. */
  charged?: ModelPriceView | undefined;
  earlier?: ReturnType<typeof unpricedOf>;
  readOnly: boolean; locked: boolean;
  onEdit: ((focus?: 'price') => void) | undefined; onQualify: (() => void) | undefined; onDelete: () => void;
}) {
  const { text: priceText, settable } = providerModelPrice(model.price, charged);
  return <section>
    <h4>Model from a provider</h4>
    <dl>
      <dt>Provider</dt><dd>{providerName}</dd>
      <dt>Provider model ID</dt><dd className="mono">{model.upstreamModelId}</dd>
      <dt>Provider API</dt><dd>{model.protocol === undefined ? 'Unknown' : PROVIDER_API_NAMES[model.protocol] ?? model.protocol}</dd>
      <dt>Status</dt><dd>{model.status === 'served' ? 'Available' : model.status === 'unknown' ? 'Unknown' : 'Unavailable'}{model.reason ? ` · ${model.reason}` : ''}</dd>
      {model.protocol !== undefined && API_NAMES[model.protocol] !== undefined && <>
        <dt>Client APIs</dt>
        <dd>{translatedText(model.protocol)}</dd>
      </>}
      <dt>Inputs</dt><dd>{['Text and tools', ...(model.inputs ?? []).map((input) => input === 'image' ? 'images' : 'files')].join(', ')}</dd>
      <dt>Price</dt><dd>{priceText}</dd>
      {earlier !== undefined && <>
        <dt>Calls with no price</dt>
        <dd>
          {earlier.calls.toLocaleString('en-US')}{earlier.firstSeenAt === null ? '' : ` since ${shortUtcDate(new Date(earlier.firstSeenAt))}`}
          {earlier.price === null ? '. A price set now can charge them too.' : <>. A price covers them now: <Link href={unpricedPriceHref(earlier)}>price them</Link>.</>}
        </dd>
      </>}
    </dl>
    <span className="badge-unreviewed">Not catalogue-reviewed</span>
    {!readOnly && <div className="models-detail-actions">
      {onEdit !== undefined && settable && <button className="btn btn-primary" disabled={locked} onClick={() => onEdit('price')}>Set price</button>}
      {onEdit !== undefined && <button className="btn btn-secondary" disabled={locked} onClick={() => onEdit()}>Edit model</button>}
      {onQualify !== undefined && <button className="btn btn-secondary" disabled={locked} onClick={onQualify}>Test provider</button>}
      <button className="btn btn-danger" disabled={locked} onClick={onDelete}>Remove provider</button>
    </div>}
  </section>;
}
