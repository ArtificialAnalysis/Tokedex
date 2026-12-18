import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import * as client from '../../src/client.js';
import { Drawer, Empty } from './common.js';
import { optimaRouter } from './optima-router.js';
import { DocumentationLink } from './documentation-link.js';
import { useGateway } from './gateway.js';
import { ModelGroupServing } from './model-group-serving.js';
import { RouterPickPreview, SavedRouterPickPreview } from './router-pick-preview.js';
import {
  autoAttempts, defaultFailureClasses, describeStrategyTree, excludedMemberWarnings, failureClassText, fallbackSummary,
  initialRankingVariant, parseAttempts, rankedMemberRow, rankingVariantLabel, requestFlow, routerChoices,
  routerFormats, routerIdProblem, routerInternalId, routerMember, routerSaveProblem, routerWarnings,
  routerStrategyCards, routerStrategyKey, routerStrategyKind, routerStrategyLabel, routerStrategyText, strategyTreeNeeds,
  pickableCustomStrategies, reservedInternalIds, strategyFailureClasses, strategyTreeNeedsVariant,
  BUILT_IN_KINDS, rankingMetric, rankingMetricName, type RankingMetric, type RouterMember, type RouterStrategyKind,
} from './model-group-setup.js';
import { modelToggleKey, type ModelToggleDrafts, type ModelToggleField, type ModelToggleKind } from './model-toggle-drafts.js';
import { apiFormatLabel } from './models-inventory.js';
import { ConfirmDialog } from './user-management/confirm-dialog.js';
import { useUserManagement } from './user-management/features.js';
import { runChange } from './user-management/step-up.js';

type StageToggle = (kind: ModelToggleKind, id: string, field: ModelToggleField, value: boolean) => void;

function providerSelectionLabel(providers: readonly string[] | undefined): string {
  return providers === undefined ? 'All providers' : providers.length === 0 ? 'Selected providers: none' : `Selected providers: ${providers.join(', ')}`;
}

function ProviderSelection({ label, providers, choices, onChange }: {
  label: string;
  providers: readonly string[] | undefined;
  choices: readonly string[];
  onChange: (providers: readonly string[] | undefined) => void;
}) {
  const available = [...new Set([...choices, ...(providers ?? [])])].sort();
  return <fieldset className="field">
    <legend className="field-label">{label}</legend>
    <select className="input" aria-label={label} value={providers === undefined ? 'all' : 'selected'}
      onChange={(event) => onChange(event.target.value === 'all' ? undefined : [])}>
      <option value="all">All providers</option><option value="selected">Selected providers</option>
    </select>
    {providers !== undefined && <div className="rt-btns">
      {available.map((provider) => <label className="rt-switch" key={provider}>
        <input type="checkbox" checked={providers.includes(provider)} aria-label={`${label}: ${provider}`}
          onChange={(event) => onChange(event.target.checked ? [...providers, provider] : providers.filter((id) => id !== provider))} /> {provider}
      </label>)}
      {providers.length === 0 && <span className="field-hint">No providers selected. This limit permits no provider.</span>}
    </div>}
    <span className="field-hint">Combines with router, member, key and workspace limits; no setting widens another.</span>
  </fieldset>;
}

const ICONS: Readonly<Record<RouterStrategyKind, string>> = {
  ordered: 'M9 6h11 M9 12h11 M9 18h11 M4 6h.01 M4 12h.01 M4 18h.01',
  cost: 'M12 2v20 M17 6.5C17 4.6 14.8 3 12 3S7 4.6 7 6.5 9.2 10 12 10s5 1.6 5 3.5S14.8 17 12 17s-5-1.6-5-3.5',
  quality: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  'cost-per-task': 'M6 2h12v20l-3-2-3 2-3-2-3 2z M9 7h6 M9 11h6 M9 15h4',
  'time-per-task': 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18 M12 7v5l3 2',
  custom: 'M14 2H6v20h14V8z M14 2v6h6 M9 13h6 M9 17h4',
};

function StrategyIcon({ kind }: { kind: RouterStrategyKind | null }) {
  return (
    <span className="rt-icon" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d={ICONS[kind ?? 'custom']} />
      </svg>
    </span>
  );
}

function FormatTags({ formats }: { formats: readonly string[] }) {
  return <>{formats.map((format) => <span key={format} className="tag" title={format}>{apiFormatLabel(format)}</span>)}</>;
}

/** The name a router goes by: the model ID clients call, or its internal id while it has none. */
export function routerName(group: client.CompiledModelGroupView): string {
  return [...new Set(group.addresses.map((entry) => entry.address))].join(', ') || group.modelGroupId;
}

/** The models a router lists, by name, in order. */
function memberNames(view: client.CompiledAddressesView, group: client.CompiledModelGroupView, served: readonly client.CompiledModelGroupInventory[]): readonly string[] {
  const body = view.modelGroupBodies[group.modelGroupId];
  if (body !== undefined) return body.members.map((member) => routerMember(view, member).modelId);
  return [...new Set((served[0]?.clientDialects[0]?.candidates ?? []).map((candidate) => candidate.modelId))];
}

/** Where a router's strategy comes from: its saved body, or what the gateway reports for a built-in one. */
function strategyOf(view: client.CompiledAddressesView, group: client.CompiledModelGroupView, served: readonly client.CompiledModelGroupInventory[]) {
  return view.modelGroupBodies[group.modelGroupId]?.strategy ?? served[0]?.strategy;
}

/** The compiled rows the gateway serves for a router: one per model ID it answers to. */
function servedRows(view: client.CompiledAddressesView, inventory: readonly client.CompiledModelGroupInventory[], modelGroupId: string) {
  const compiledIds = new Set(view.addresses.filter((row) => row.modelGroupId === modelGroupId).map((row) => row.groupId));
  if (view.modelGroups.some((group) => group.modelGroupId === modelGroupId && group.readOnly)) compiledIds.add(modelGroupId);
  return inventory.filter((row) => compiledIds.has(row.modelGroupId));
}

/** The Routing tab: your routers, the built-in ones, and the strategies they can use. */
export function RoutersSection({
  view, groups, inventory, locked, busy, drafts, changeDescription, stageToggle, onNew, onEdit, mutate,
}: {
  view: client.CompiledAddressesView;
  groups: readonly client.CompiledGroupView[];
  inventory: readonly client.CompiledModelGroupInventory[];
  locked: boolean;
  busy: boolean;
  drafts: ModelToggleDrafts;
  changeDescription: string;
  stageToggle: StageToggle;
  onNew: () => void;
  onEdit: (modelGroupId: string) => void;
  /** Sends each request in turn, then refreshes; a refusal throws. */
  mutate: (specs: readonly client.RequestSpec[]) => Promise<void>;
}) {
  const headingId = useId();
  const emptyId = useId();
  const [deleting, setDeleting] = useState<client.CompiledModelGroupView | null>(null);
  const own = view.modelGroups.filter((group) => group.origin === 'operator');
  const builtIn = view.modelGroups.filter((group) => group.origin === 'reviewed');
  const row = (group: client.CompiledModelGroupView) => {
    const draft = drafts.get(modelToggleKey('modelGroup', group.modelGroupId));
    const enabled = draft?.enabled ?? group.enabled;
    const listed = draft?.listed ?? group.listed;
    const served = servedRows(view, inventory, group.modelGroupId);
    const strategy = strategyOf(view, group, served);
    const ordered = strategy !== undefined && routerStrategyKey(strategy) === 'ordered';
    const label = routerStrategyLabel(strategy, view.modelGroupBodies[group.modelGroupId]?.maxRequestNativeAttempts ?? served[0]?.maxRequestNativeAttempts);
    const members = memberNames(view, group, served);
    const name = routerName(group);
    return (
      <tr key={group.modelGroupId} className={draft ? 'models-row-changed' : undefined}>
        <td>
          <span className="mono row-strong">{name}</span>
          {group.addresses.length === 0 && <div className="muted">No model ID yet{group.origin === 'operator' ? ': edit it to connect one' : ''}</div>}
          {group.addresses.length > 0 && group.origin === 'operator' && name !== group.modelGroupId && <div className="muted">Internal ID <span className="mono">{group.modelGroupId}</span></div>}
          {group.stale !== undefined && <div className="msg warn">{group.stale}</div>}
        </td>
        <td>
          <div>{label.title}</div>
          {label.detail && <div className="muted">{label.detail}</div>}
          <div className="muted">{providerSelectionLabel(view.modelGroupBodies[group.modelGroupId]?.providers)}</div>
          <SavedRouterPickPreview modelGroupId={group.modelGroupId} groups={groups} enabled={enabled} inventory={served} />
        </td>
        <td>
          {members.length === 0 ? <span className="muted">—</span> : (
            <span className="rt-chain">
              {members.map((member, index) => (
                <span key={`${index}\0${member}`} className="rt-chain-item">
                  {index > 0 && <span className="rt-sep"><span aria-hidden="true">{ordered ? '→' : '·'}</span><span className="rt-vh">{ordered ? 'then' : 'or'}</span></span>}
                  <span className="tag mono">{member}</span>
                  {(() => {
                    const saved = view.modelGroupBodies[group.modelGroupId]?.members[index];
                    if (saved === undefined || !client.isCustomModelGroupMember(saved)) return <span className="muted">{providerSelectionLabel(saved?.providers)}</span>;
                    const status = group.customMembers?.find((entry) => entry.position === index);
                    return <CustomTag custom={{ available: status?.available ?? false, ...(status?.reason === undefined ? {} : { reason: status.reason }) }} />;
                  })()}
                </span>
              ))}
            </span>
          )}
        </td>
        <td><ModelGroupServing rows={served} /></td>
        <td className={listed !== group.listed ? 'models-cell-changed' : undefined}>
          <label className="rt-switch">
            <input type="checkbox" role="switch" aria-label={`List ${name} in /v1/models`}
              aria-description={listed !== group.listed ? changeDescription : undefined} checked={listed} disabled={group.readOnly || busy || !enabled}
              onChange={(event) => stageToggle('modelGroup', group.modelGroupId, 'listed', event.target.checked)} />
            <span>{listed ? 'Listed' : 'Hidden'}</span>
          </label>
        </td>
        <td className={enabled !== group.enabled ? 'models-cell-changed' : undefined}>
          <label className="rt-switch">
            <input type="checkbox" role="switch" aria-label={`Enable ${name}`}
              aria-description={enabled !== group.enabled ? changeDescription : undefined} checked={enabled} disabled={group.readOnly || busy}
              onChange={(event) => stageToggle('modelGroup', group.modelGroupId, 'enabled', event.target.checked)} />
            <span>{enabled ? 'On' : 'Off'}</span>
          </label>
        </td>
        {group.origin === 'operator' && (
          <td>
            <span className="rt-btns">
              <button type="button" className="link-button" aria-label={`Edit router ${name}`} disabled={locked} onClick={() => onEdit(group.modelGroupId)}>Edit</button>
              <button type="button" className="link-button rt-danger" aria-label={`Delete router ${name}`} disabled={locked} onClick={() => setDeleting(group)}>Delete</button>
            </span>
          </td>
        )}
      </tr>
    );
  };
  const table = (label: string, groups: readonly client.CompiledModelGroupView[], actions: boolean) => (
    <div className="tbl-scroll">
      <table className="tbl rt-table" aria-label={label} aria-describedby={groups.length === 0 ? emptyId : undefined}>
        <thead>
          <tr>
            <th>Model ID</th><th>How it routes</th><th>Models</th><th>Serving</th><th>In /v1/models</th><th>Enabled</th>
            {actions && <th><span className="rt-vh">Actions</span></th>}
          </tr>
        </thead>
        <tbody>{groups.map(row)}</tbody>
      </table>
    </div>
  );
  const deletingAddresses = deleting === null ? [] : view.addresses.filter((address) => address.modelGroupId === deleting.modelGroupId);
  return (
    <section className="rt-section" aria-labelledby={headingId}>
      <div className="rt-head">
        <div className="rt-head-text">
          <h3 className="section-title" id={headingId}>Routers</h3>
          <p className="notice">A router is a model ID clients call like any other. It sends each request to one of the models you list, picked by its strategy.</p>
        </div>
        <button type="button" className="btn btn-primary" disabled={locked} onClick={onNew}>+ New router</button>
      </div>
      <div className="rt-sub"><h4>Your routers<span className="rt-count">{own.length}</span></h4></div>
      <div className="card">
        {table('Your routers', own, true)}
        {own.length === 0 && <div id={emptyId} className="tbl-empty"><Empty title="No routers yet">Use New router to make one.</Empty></div>}
      </div>
      {builtIn.length > 0 && (
        <>
          <div className="rt-sub">
            <h4>Built-in routers<span className="rt-count">{builtIn.length}</span></h4>
            <p className="notice">They come with the gateway. You can hide them or turn them off, not change them. The per-provider aa/ IDs, which point at one model each, are changed from their details on the Models tab.</p>
          </div>
          <div className="card">{table('Built-in routers', builtIn, false)}</div>
        </>
      )}
      {deleting && <ConfirmDialog title="Delete router?" confirmLabel="Delete router"
        body={<>Delete <code>{routerName(deleting)}</code>? {deletingAddresses.length > 0 ? 'Clients calling it get an error from then on.' : 'It has no model ID, so no client calls it.'}</>}
        onClose={() => setDeleting(null)}
        onConfirm={() => mutate([
          // The gateway refuses to delete a router a model ID still names, so its IDs go first.
          ...(deletingAddresses.length === 0 ? [] : [client.editCompiledAddressesRequest(deletingAddresses.map((address) => client.pointAddressChange(address, null)))]),
          client.deleteCompiledModelGroupRequest(deleting.modelGroupId),
        ])} />}
    </section>
  );
}

function StrategyCard({ kind, title, titleMono, chip, description, needs, users, children }: {
  kind: RouterStrategyKind | null;
  title: string;
  titleMono?: boolean;
  chip: string;
  description: ReactNode;
  needs: string;
  users: readonly string[];
  children?: ReactNode;
}) {
  return (
    <article className="card card-body rt-card" aria-label={kind === 'custom' ? `Custom strategy ${title}` : title}>
      <div className="rt-card-head">
        <StrategyIcon kind={kind} />
        <h4 className={titleMono ? 'mono' : undefined}>{title}</h4>
        <span className="chip chip-neutral">{chip}</span>
      </div>
      <p className="rt-card-desc">{description}</p>
      <dl className="rt-dl">
        <div><dt>Needs</dt><dd><span>{needs}</span></dd></div>
        <div>
          <dt>Used by</dt>
          <dd>{users.length === 0 ? <span className="muted">No routers yet</span>
            : <span className="rt-chain">{users.map((user) => <span key={user} className="tag mono">{user}</span>)}</span>}</dd>
        </div>
      </dl>
      {children}
    </article>
  );
}

/** How a custom strategy ranked the models of the routers that use it, one router at a time. */
function HowItRanked({ definition, nameOf }: {
  definition: client.OperatorStrategiesView['definitions'][number];
  nameOf: (modelGroupId: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState('');
  const groups = definition.modelGroups;
  const group = groups.find((entry) => entry.id === chosen) ?? groups[0];
  const rows = group?.explanation?.members.map(rankedMemberRow) ?? [];
  return (
    <div className="rt-rank">
      <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide how it ranked' : 'See how it ranked'}</button>
      {open && (
        <div className="rt-rank-body">
          {group === undefined && <p className="notice">No router uses it yet. Pick it under Custom strategy in New router to see how it ranks your models.</p>}
          {groups.length > 1 && (
            <label className="field rt-rank-for">
              <span className="field-label">For router</span>
              <select className="input" value={group?.id} onChange={(event) => setChosen(event.target.value)}>
                {groups.map((entry) => <option key={entry.id} value={entry.id}>{nameOf(entry.id)}</option>)}
              </select>
            </label>
          )}
          {groups.length === 1 && group !== undefined && <p className="notice">For <strong>{nameOf(group.id)}</strong>, the one router that uses it:</p>}
          {group !== undefined && !group.available && <p className="rt-warn rt-err">It can’t serve now{group.problem === undefined ? '.' : `: ${group.problem}`}</p>}
          {group?.available && group.problem !== undefined && <p className="rt-warn">{group.problem}</p>}
          {rows.length > 0 && (
            <div className="tbl-scroll">
              <table className="tbl rt-rank-tbl" aria-label={`How ${definition.id} ranked the models in ${nameOf(group!.id)}`}>
                <thead><tr><th>Model</th><th>Result</th><th>Why</th></tr></thead>
                <tbody>
                  {rows.map((entry) => (
                    <tr key={entry.model}>
                      <td><span className="mono">{entry.model}</span></td>
                      <td><span className={`chip ${entry.ranked ? entry.result === 'Ranked 1' ? 'chip-ok' : 'chip-accent' : 'chip-neutral'}`}>{entry.result}</span></td>
                      <td>{entry.why}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** What each strategy does, which routers use it, and how a custom strategy ranked their models. */
export function RoutingStrategiesSection({ view, inventory, capabilities }: {
  view: client.CompiledAddressesView;
  inventory: readonly client.CompiledModelGroupInventory[];
  capabilities: client.CompiledCapabilities;
}) {
  const headingId = useId();
  const nameOf = (modelGroupId: string) => {
    const group = view.modelGroups.find((entry) => entry.modelGroupId === modelGroupId);
    return group === undefined ? modelGroupId : routerName(group);
  };
  const strategyKeyOf = (group: client.CompiledModelGroupView) => {
    const strategy = strategyOf(view, group, servedRows(view, inventory, group.modelGroupId));
    return strategy === undefined ? '' : routerStrategyKey(strategy);
  };
  const kinds = [...new Set(capabilities.modelGroupStrategies.flatMap((strategy) => {
    const kind = routerStrategyKind(strategy.id);
    return kind === null ? [] : [kind];
  }))].sort((left, right) => BUILT_IN_KINDS.indexOf(left) - BUILT_IN_KINDS.indexOf(right));
  const definitions = capabilities.operatorStrategies?.definitions ?? [];
  return (
    <section className="rt-section" aria-labelledby={headingId}>
      <div className="rt-head">
        <div className="rt-head-text">
          <h3 className="section-title" id={headingId}>Routing strategies</h3>
          <p className="notice">How a router picks a model for each request. With every strategy, if the pick fails, the next model in line answers.</p>
        </div>
        <DocumentationLink slug="router">Routing guide</DocumentationLink>
      </div>
      <div className="rt-cards">
        {kinds.map((kind) => {
          const text = routerStrategyText(kind);
          return <StrategyCard key={kind} kind={kind} title={text.title} chip="Built in" description={text.long} needs={text.needs}
            users={view.modelGroups.filter((group) => strategyKeyOf(group) === kind).map(routerName)} />;
        })}
      </div>
      {capabilities.operatorStrategies !== undefined && (
        <>
          <div className="rt-sub">
            <h4>Custom strategies<span className="rt-count">{definitions.length}</span></h4>
            <p className="notice">An operator saves these with <code>tdx models routers strategies set</code> or the gateway API. Pick one in New router; change it the same way.</p>
          </div>
          {definitions.length === 0 && <p className="notice">None saved yet.</p>}
          <div className="rt-cards rt-cards-wide">
            {definitions.map((definition) => (
              <StrategyCard key={definition.id} kind="custom" title={definition.id} titleMono chip="Saved by an operator · read-only here"
                description={definition.errors.length > 0 ? 'It can’t be used until an operator fixes its definition.'
                  : describeStrategyTree(definition.tree) ?? 'This dashboard can’t put this definition into words. See the definition below.'}
                needs={strategyTreeNeeds(definition.tree)} users={definition.modelGroups.map((group) => nameOf(group.id))}>
                {definition.errors.map((error) => <p key={`${error.path}\0${error.code}`} className="rt-warn rt-err">{error.message} <span className="mono">({error.code} at {error.path})</span></p>)}
                {definition.errors.length === 0 && <HowItRanked definition={definition} nameOf={nameOf} />}
                {definition.tree !== undefined && (
                  <details className="rt-definition">
                    <summary>Definition</summary>
                    {definition.digest !== undefined && <div className="muted mono">{definition.digest}</div>}
                    <pre>{JSON.stringify(definition.tree, null, 2)}</pre>
                  </details>
                )}
              </StrategyCard>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** The variant a ranking reads one model's measured fact at; `variants` is undefined until the gateway lists them. */
function VariantPicker({ member, variants, metric, onChange }: {
  member: RouterMember;
  variants: readonly client.RankingVariant[] | undefined;
  metric: RankingMetric;
  onChange: (variantId: string) => void;
}) {
  const chosen = member.rankingVariantId;
  if (variants !== undefined && variants.length === 0) {
    return <span className="field-hint rt-variant">The catalogue has no {rankingMetricName(metric)} for this model, so it’s never picked.</span>;
  }
  const listed = variants?.some((variant) => variant.variantId === chosen) === true;
  return (
    <label className="rt-variant">
      <span className="field-hint">Ranked at</span>
      <select className="input" aria-label={`Variant to rank ${member.modelId} at`} value={chosen ?? ''} disabled={variants === undefined && chosen === undefined}
        onChange={(event) => onChange(event.target.value)}>
        {chosen === undefined && <option value="" disabled>{variants === undefined ? 'Loading variants…' : 'Choose a variant'}</option>}
        {variants?.map((variant) => <option key={variant.variantId} value={variant.variantId}>{rankingVariantLabel(variant, metric)}</option>)}
        {chosen !== undefined && !listed && <option value={chosen}>{variants === undefined ? chosen : `${chosen} · not in the catalogue`}</option>}
      </select>
    </label>
  );
}

/** The gateway's dry run of the draft a ranking strategy would save, keyed by the body it was asked about. */
interface DraftPreview {
  readonly key: string;
  readonly result?: client.ModelGroupPreview;
  readonly error?: string;
}

/**
 * New router and Edit, on one screen. One save stores the router,
 * then connects its model ID on every API format all its models support,
 * through the same dry run and edit as an address change. While a ranking
 * strategy is chosen, the gateway's dry run of the draft lists each model's
 * variants and ranks them, and the Models page's readiness says which of the
 * ranked models would answer now.
 */
/** Marks a custom model member: unreviewed, and why it is skipped when it is. */
function CustomTag({ custom }: { custom: NonNullable<RouterMember['custom']> }) {
  return <span className="tag rt-custom-tag" title={custom.reason}>{custom.available ? 'Custom · unreviewed' : `Custom · unreviewed · skipped${custom.reason === undefined ? '' : `: ${custom.reason}`}`}</span>;
}

export function RouterDrawer({ view, groups, customModels = [], capabilities, modelGroupId, onClose, onSaved }: {
  view: client.CompiledAddressesView;
  groups: readonly client.CompiledGroupView[];
  /** Declared custom models; the serving ones may be members on their own protocol. */
  customModels?: readonly client.CustomModelRow[];
  capabilities: client.CompiledCapabilities;
  /** The router to edit; absent for a new one. */
  modelGroupId: string | undefined;
  onClose: () => void;
  /** Called once saved, with the notice the page shows. */
  onSaved: (notice: string) => void;
}) {
  const { request } = useGateway();
  const userManagement = useUserManagement();
  const editing = modelGroupId !== undefined;
  const saved = editing ? view.modelGroupBodies[modelGroupId] : undefined;
  const calledOn = editing ? view.addresses.filter((row) => row.modelGroupId === modelGroupId) : [];
  const savedAddress = calledOn[0]?.address;
  const definitions = pickableCustomStrategies(capabilities.operatorStrategies?.definitions ?? []);
  const cards = routerStrategyCards(capabilities.modelGroupStrategies, capabilities.operatorStrategies?.definitions ?? [], saved);
  const [modelId, setModelId] = useState(savedAddress ?? '');
  const [strategyKey, setStrategyKey] = useState(saved === undefined ? cards[0]?.key ?? '' : routerStrategyKey(saved.strategy));
  const [customId, setCustomId] = useState(saved !== undefined && 'operator' in saved.strategy ? saved.strategy.operator : definitions[0]?.id ?? '');
  const savedStatus = view.modelGroups.find((group) => group.modelGroupId === modelGroupId)?.customMembers;
  const [members, setMembers] = useState<readonly RouterMember[]>(() => saved?.members.map((member, index) =>
    routerMember(view, member, customModels, savedStatus?.find((entry) => entry.position === index))) ?? []);
  const [providers, setProviders] = useState<readonly string[] | undefined>(saved?.providers);
  const providerChoices = [...new Set(groups.flatMap((group) => group.providerIds ?? []))].sort();
  const [pasted, setPasted] = useState('');
  const [pasteError, setPasteError] = useState('');
  const [pickerOpen, setPickerOpen] = useState(!editing);
  const [query, setQuery] = useState('');
  const [failureClasses, setFailureClasses] = useState<ReadonlySet<string>>(() => new Set(saved?.fallbackEligibleFailureClasses ?? defaultFailureClasses(capabilities.failureClasses)));
  const [showFallback, setShowFallback] = useState(false);
  const [attemptsText, setAttemptsText] = useState(saved === undefined ? '' : String(saved.maxRequestNativeAttempts));
  const [attemptsTouched, setAttemptsTouched] = useState(editing);
  const [listed, setListed] = useState(saved?.listed ?? true);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  // The internal id a new router was saved under, when connecting its model ID then failed.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  // Each model's variants, by the ID the drawer lists it under, from the latest preview that named it.
  const [variantsOf, setVariantsOf] = useState<ReadonlyMap<string, readonly client.RankingVariant[]>>(new Map());
  const abort = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const card = cards.find((entry) => entry.key === strategyKey);
  const kind = card?.kind ?? null;
  const custom = definitions.find((definition) => definition.id === customId);
  const needsVariant = card?.reviewed === undefined ? kind === 'custom' && custom !== undefined && strategyTreeNeedsVariant(custom.tree) : card.reviewed.needsRankingVariant;
  const metric = rankingMetric(kind, kind === 'custom' ? custom?.tree : undefined);
  const ranks = card !== undefined && (kind !== 'custom' || custom !== undefined);
  const treeMaximum = (custom?.tree as { maximumNativeAttempts?: unknown } | undefined)?.maximumNativeAttempts;
  const maximumAttempts = Math.min(16, card?.reviewed?.maximumNativeAttempts ?? (typeof treeMaximum === 'number' ? treeMaximum : 16));
  const attempts = attemptsTouched ? parseAttempts(attemptsText, maximumAttempts) : Math.min(autoAttempts(members.length), maximumAttempts);
  const ownId = editing ? modelGroupId : createdId ?? undefined;
  const typedId = modelId.trim();
  const idLocked = savedAddress !== undefined;
  const idProblem = idLocked || (editing && typedId === '') ? '' : routerIdProblem(view, modelId, ownId);
  const internalId = ownId ?? routerInternalId(modelId, reservedInternalIds(view));
  const formats = routerFormats(members);
  const warnings = routerWarnings(members, typedId || internalId, [...new Set(calledOn.map((row) => row.clientDialectId))]);
  const ordered = kind === 'ordered';
  // A custom strategy may fall back on fewer failures than the gateway offers.
  const offered = strategyFailureClasses(capabilities.failureClasses, kind === 'custom' ? custom?.tree : undefined);
  const chosenClasses = offered.filter((failureClass) => failureClasses.has(failureClass));
  const strategy: client.CompiledModelGroupBody['strategy'] | undefined = card === undefined ? undefined : card.reviewed === undefined ? { operator: customId }
    : { reviewed: { modelGroupStrategyId: card.reviewed.id, modelGroupStrategyVersion: card.reviewed.version } };
  // A custom model's provider is its own endpoint, which a router's provider limit cannot name.
  const hasCustom = members.some((member) => member.custom !== undefined);
  const bodyOf = (settings: Pick<client.ModelGroupForm, 'maxRequestNativeAttempts' | 'enabled' | 'listed'>) => client.modelGroupBody({
    strategy: strategy!,
    ...(providers === undefined || hasCustom ? {} : { providers }),
    members: members.map((member) => member.custom !== undefined ? { groups: {}, customModel: member.modelId }
      : { groups: member.groups, ...(member.providers === undefined ? {} : { providers: member.providers }), ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }) }),
    needsRankingVariant: needsVariant,
    failureClasses: chosenClasses,
    ...settings,
  });
  // The ranking reads the strategy and models alone, so editing attempts or visibility asks again for nothing.
  const previewKey = (() => {
    if (!ranks || members.length === 0) return '';
    try { return JSON.stringify(bodyOf({ maxRequestNativeAttempts: 1, enabled: true, listed: true })); }
    catch { return ''; } // A body the client refuses is the save's to explain.
  })();
  useEffect(() => {
    if (previewKey === '') return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      request(client.previewCompiledModelGroupRequest(JSON.parse(previewKey) as client.CompiledModelGroupBody), controller.signal)
        .then((json) => setPreview({ key: previewKey, result: client.parseModelGroupPreview(json) }))
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setPreview({ key: previewKey, error: cause instanceof Error ? cause.message : String(cause) });
        });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [previewKey, request]);
  const current = preview !== null && preview.key === previewKey ? preview : undefined;
  const ranking = current?.result?.explanation.members;
  // Each preview answers for the members it was asked about, which are still these: its key is their body. Only a new preview moves the variants it lists.
  const result = current?.result;
  // The preview lists catalogue members only, in order; a custom member has no variants.
  const previewed = (index: number) => members[index]?.custom !== undefined ? undefined
    : result?.members[members.slice(0, index).filter((member) => member.custom === undefined).length];
  useEffect(() => {
    if (result === undefined) return;
    setVariantsOf((known) => new Map([...known, ...members.map((member, index) => [member.modelId, previewed(index)?.rankingVariants ?? []] as const)]));
    // A model added under a ranking that reads its index starts at its only published variant, when it has one.
    const starts = members.map((member, index) => member.rankingVariantId === undefined && needsVariant && member.custom === undefined ? initialRankingVariant(previewed(index)?.rankingVariants ?? [], metric) : undefined);
    if (starts.some((start) => start !== undefined)) {
      setMembers((now) => now !== members ? now : now.map((member, index) => starts[index] === undefined ? member : { ...member, rankingVariantId: starts[index] }));
    }
  }, [result]);
  const ids = members.map((member) => member.modelId);
  // A model with no variants can't be given one: the strategy never picks it, which its picker says.
  const missingVariant = needsVariant ? members.find((member) => member.custom === undefined && member.rankingVariantId === undefined && variantsOf.get(member.modelId)?.length !== 0)?.modelId : undefined;
  const unranked = missingVariant !== undefined;
  // Join by the canonical model returned for each authored member: provider-denied members have no ranking row.
  const alignedRanking = result === undefined ? undefined : members.map((member, index) => {
    const model = member.custom !== undefined ? result.customMembers?.find((entry) => entry.customModel === member.modelId)?.modelId : previewed(index)?.modelId;
    return result.explanation.members.find((entry) => entry.model === model) ?? { model: model ?? member.modelId, outcome: 'excluded' as const, reason: 'provider-filter' };
  });
  const shown = [...warnings, ...(ranking === undefined ? [] : excludedMemberWarnings(
    members.map((member) => needsVariant && member.rankingVariantId === undefined ? undefined : member.modelId), alignedRanking ?? []))];
  const addressProblem = typedId === '' ? '' : result?.addressProblem !== undefined ? 'Resolve the router preview error before connecting this model ID.'
    : previewKey !== '' && current === undefined ? 'Checking this router…' : '';
  const problem = routerSaveProblem({
    idProblem, members, warnings, attempts, maximumAttempts, ...(missingVariant === undefined ? {} : { missingVariant }),
    strategyChosen: card !== undefined && (kind !== 'custom' || custom !== undefined),
    // An empty explanation means authored provider limits denied every member, which is valid saved intent.
    ...(ranking === undefined || unranked ? {} : { qualifies: ranking.length === 0 || ranking.some((entry) => entry.outcome === 'ranked') }),
  }) || addressProblem;
  const flow = requestFlow({
    kind, members: ids, fallback: chosenClasses.length > 0, attempts,
    ...(kind === 'custom' ? { customId } : {}),
  });
  const choices = routerChoices(view, groups, customModels).filter((choice) => !members.some((member) => member.modelId === choice.modelId));
  const wanted = query.trim().toLowerCase();
  const matches = choices.filter((choice) => wanted === '' || choice.modelId.toLowerCase().includes(wanted)
    || Object.keys(choice.groups).some((format) => apiFormatLabel(format).toLowerCase().includes(wanted)));
  const fallbackOpen = showFallback || (attemptsTouched && attempts === null);

  const move = (index: number, by: number) => setMembers((current) => {
    const next = [...current];
    const [moved] = next.splice(index, 1);
    next.splice(index + by, 0, moved!);
    return next;
  });
  const close = () => {
    // A save in flight finishes first, as Cancel is disabled for it: the backdrop, Escape and the
    // close button would otherwise abort a write the gateway may still apply, leaving a router
    // without its model ID and nothing on the page to say so.
    if (abort.current !== null) return;
    if (createdId !== null) onSaved(`${createdId} was saved without its model ID. Edit it on the Routing tab to connect one.`);
    else onClose();
  };
  async function save() {
    if (problem !== '' || abort.current !== null || card === undefined) return;
    const controller = new AbortController();
    abort.current = controller;
    setPending(true);
    setError('');
    const send = (spec: client.RequestSpec) => runChange(userManagement, () => request(spec, controller.signal));
    const groupId = internalId;
    try {
      await send(client.putCompiledModelGroupRequest(groupId, bodyOf({ maxRequestNativeAttempts: attempts ?? 0, enabled: saved?.enabled ?? true, listed })));
      controller.signal.throwIfAborted();
      if (!editing) setCreatedId(groupId);
      const connect = typedId === '' ? [] : formats.shared.filter((format) =>
        !view.addresses.some((row) => row.address === typedId && row.clientDialectId === format));
      if (connect.length > 0) {
        const changes = client.addAddressChanges(typedId, Object.fromEntries(connect.map((format) => [format, client.addressTargetChoice({ modelGroupId: groupId })])));
        try {
          await send(client.previewCompiledAddressesRequest(changes));
          controller.signal.throwIfAborted();
          await send(client.editCompiledAddressesRequest(changes));
          controller.signal.throwIfAborted();
        } catch (cause) {
          if (controller.signal.aborted) throw cause;
          throw new client.ClientError(`${groupId} is saved, but clients can’t call ${typedId} yet: ${cause instanceof Error ? cause.message : String(cause)} Save again to retry.`);
        }
      }
      onSaved(editing ? `Saved changes to ${typedId || groupId}.`
        : `Created ${typedId}. Clients can call it now${listed ? ', and it’s on the Models tab too' : ''}.`);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : String(cause));
        requestAnimationFrame(() => errorRef.current?.focus());
      }
    } finally {
      if (abort.current === controller) abort.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  const title = editing ? `Edit ${savedAddress ?? modelGroupId}` : 'New router';
  return (
    <Drawer title={title} className="drawer-narrow rt-drawer" onClose={close}
      subtitle="A model ID clients call like any other. It sends each request to one of the models you list."
      footer={<>
        {problem !== '' && <span className="field-hint rt-foot-hint" role="status">{problem}</span>}
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
        <button type="button" className="btn btn-primary" disabled={pending || problem !== ''} onClick={() => void save()}>
          {pending ? 'Saving…' : editing ? 'Save changes' : 'Create router'}
        </button>
      </>}>
      <div ref={errorRef} tabIndex={-1} hidden={!error} className="drawer-form-error" role="alert">
        <strong>{title} couldn’t be saved</strong>
        {error}
      </div>
      <fieldset disabled={pending} className="contents">
        {!editing && createdId === null && members.length === 0 && cards.some((entry) => entry.kind === 'ordered') && (
          <details className="rt-picker rt-definition">
            <summary>Paste from Optima</summary>
            <div className="field">
              <label className="field-hint" htmlFor="rt-optima">Paste the configuration from your benchmark report to try models in score order.</label>
              <textarea id="rt-optima" aria-label="Optima router configuration" className="input mono" rows={9}
                value={pasted} onChange={(event) => { setPasted(event.target.value); setPasteError(''); }} />
              {pasteError && <span role="alert" className="field-hint rt-error">{pasteError}</span>}
              <span className="row">
                <button type="button" className="btn btn-secondary" disabled={!pasted.trim()} onClick={() => {
                  const draft = optimaRouter(pasted, choices);
                  if ('error' in draft) { setPasteError(draft.error); return; }
                  setStrategyKey('ordered');
                  setMembers(draft.members);
                  setQuery('');
                  setPickerOpen(false);
                }}>Apply to draft</button>
              </span>
            </div>
          </details>
        )}
        <div className="field">
          <label className="field-label" htmlFor="rt-model-id"><span className="rt-step">1</span>Model ID</label>
          <input id="rt-model-id" className="input mono" placeholder="team/coding-fallback" value={modelId} disabled={idLocked}
            aria-invalid={idProblem !== '' && typedId !== ''} aria-describedby="rt-model-id-hint" onChange={(event) => setModelId(event.target.value)} />
          <span className="field-hint" id="rt-model-id-hint">
            {idLocked ? 'Clients already call it by this ID, so it can’t change. For another ID, make a new router.'
              : editing ? 'It has no model ID yet. Enter one to connect it, or leave it empty.' : 'What clients send as the model, like any other model ID.'}
          </span>
          {internalId !== '' && <span className="field-hint">{ownId === undefined ? 'Internal ID, made for you: ' : 'Internal ID: '}<span className="mono">{internalId}</span></span>}
          {idProblem !== '' && typedId !== '' && <span className="field-hint rt-error">{idProblem}</span>}
        </div>

        <fieldset className="rt-fs">
          <legend className="field-label"><span className="rt-step">2</span>How should it choose?</legend>
          <div className="choice-cards">
            {cards.map((entry) => (
              <label key={entry.key} className="choice-card rt-strat">
                <input type="radio" name="rt-strategy" checked={strategyKey === entry.key} onChange={() => setStrategyKey(entry.key)} />
                <StrategyIcon kind={entry.kind} />
                <span className="rt-strat-text">
                  <strong>{entry.title}</strong>
                  <span className="field-hint">{entry.description}</span>
                </span>
              </label>
            ))}
          </div>
          {kind === 'custom' && (
            <div className="rt-custom">
              <label className="field">
                <span className="field-label">Custom strategy to use</span>
                <select className="input" value={customId} onChange={(event) => setCustomId(event.target.value)}>
                  {definitions.length === 0 && <option value={customId}>{customId}</option>}
                  {definitions.map((definition) => <option key={definition.id} value={definition.id}>{definition.id}</option>)}
                </select>
              </label>
              <p className="field-hint">{custom === undefined ? `${customId} isn’t saved on this gateway any more. Pick another strategy.` : describeStrategyTree(custom.tree) ?? 'Its definition is on the Routing tab.'}</p>
              <p className="field-hint">An operator saves these with <code>tdx models routers strategies set</code> or the gateway API. You can pick one here, not change it.</p>
            </div>
          )}
          {hasCustom
            ? providers !== undefined && <span className="field-hint">A router with custom models can’t limit its providers, so saving removes this router’s limit. Limit each model’s providers instead.</span>
            : <ProviderSelection label="Router providers" providers={providers} choices={providerChoices} onChange={setProviders} />}
        </fieldset>

        <fieldset className="rt-fs">
          <legend className="field-label"><span className="rt-step">3</span>Models</legend>
          <span className="field-hint">{ordered ? 'Tried top to bottom. Use the arrows to change the order.' : 'The strategy ranks these for each request. Their order here only breaks ties.'}</span>
          {needsVariant && <span className="field-hint">The {rankingMetricName(metric)} differs by model variant, such as reasoning effort. For each model, pick the variant your requests run at.</span>}
          {members.length > 0 ? (
            <ol className="rt-members" aria-label="Models in this router">
              {members.map((member, index) => (
                <li key={member.modelId} className="rt-member">
                  <span className="rt-pos" aria-hidden="true">{index + 1}</span>
                  <div className="rt-member-text">
                    <span className="mono rt-mid">{member.modelId}</span>
                    <span className="rt-member-meta"><FormatTags formats={Object.keys(member.groups).sort()} />{member.custom !== undefined && <CustomTag custom={member.custom} />}</span>
                    {needsVariant && member.custom === undefined && <VariantPicker member={member} variants={variantsOf.get(member.modelId)} metric={metric}
                      onChange={(variantId) => setMembers((now) => now.map((entry, at) => at === index ? { ...entry, rankingVariantId: variantId } : entry))} />}
                    {member.custom === undefined && <ProviderSelection label={`Providers for ${member.modelId}`} providers={member.providers} choices={providerChoices}
                      onChange={(selection) => setMembers((now) => now.map((entry, at) => {
                        if (at !== index) return entry;
                        const { providers: _providers, ...rest } = entry;
                        return selection === undefined ? rest : { ...rest, providers: selection };
                      }))} />}
                  </div>
                  <span className="rt-member-actions">
                    <button type="button" className="btn btn-ghost" aria-label={`Move ${member.modelId} up`} disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
                    <button type="button" className="btn btn-ghost" aria-label={`Move ${member.modelId} down`} disabled={index === members.length - 1} onClick={() => move(index, 1)}>↓</button>
                    <button type="button" className="btn btn-ghost" aria-label={`Remove ${member.modelId}`} onClick={() => setMembers((current) => current.filter((_, at) => at !== index))}>✕</button>
                  </span>
                </li>
              ))}
            </ol>
          ) : <p className="rt-note">No models yet. Add at least two, so one can answer when another can’t.</p>}
          {pickerOpen ? (
            <div className="rt-picker" role="group" aria-label="Add a model">
              <div className="rt-picker-head">
                <input className="input" type="search" placeholder="Search model IDs or API formats" aria-label="Search models" value={query} onChange={(event) => setQuery(event.target.value)} />
                <button type="button" className="btn btn-secondary" onClick={() => { setPickerOpen(false); setQuery(''); }}>Done</button>
              </div>
              <div className="rt-picker-list">
                {matches.map((choice) => (
                  <button key={choice.modelId} type="button" className="rt-pick" aria-label={`Add ${choice.modelId}`}
                    onClick={() => setMembers((current) => [...current, { ...choice, known: true }])}>
                    <span className="rt-pick-text mono">{choice.modelId}</span>
                    <span className="models-api-labels"><FormatTags formats={Object.keys(choice.groups).sort()} />{choice.custom !== undefined && <CustomTag custom={choice.custom} />}</span>
                    <span className="rt-pick-add" aria-hidden="true">+ Add</span>
                  </button>
                ))}
                {matches.length === 0 && <p className="notice">{wanted === '' ? 'Every model with a provider key is already in the list.' : `No model ID matches “${query.trim()}”.`}</p>}
              </div>
              <p className="field-hint">Lists the models whose provider has a key, and serving custom models on their own API format. A router can’t contain another router.</p>
            </div>
          ) : (
            <span className="row"><button type="button" className="btn btn-secondary" onClick={() => setPickerOpen(true)}>+ Add model</button></span>
          )}
          {members.length > 0 && (
            <p className="rt-works">
              <span className="field-label">Works with</span>
              {formats.shared.length > 0 ? <FormatTags formats={formats.shared} /> : <span className="notice">No API format</span>}
            </p>
          )}
          {shown.map((warning) => (
            <p key={warning.text} className={`rt-warn ${warning.level === 'error' ? 'rt-err' : ''}`}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z M12 10v5 M12 18h.01" /></svg>
              <span>{warning.text}</span>
            </p>
          ))}
        </fieldset>

        {members.length > 0 && (result === undefined ? <p role="status">{current?.error ?? 'Checking router pick preview…'}</p>
          : <RouterPickPreview result={result} enabled={saved?.enabled ?? true} />)}

        <fieldset className="rt-fs">
          <legend className="field-label"><span className="rt-step">4</span>{ordered ? 'If a model fails' : 'If the chosen model fails'}</legend>
          <div className="rt-fail-sum">
            <span>{fallbackSummary(chosenClasses, attempts)}</span>
            <button type="button" className="link-button" aria-expanded={fallbackOpen} aria-controls="rt-fallback" onClick={() => setShowFallback(!fallbackOpen)}>{fallbackOpen ? 'Hide' : 'Change'}</button>
          </div>
          {fallbackOpen && (
            <div className="rt-fail" id="rt-fallback">
              <span className="field-label">Let the next model answer when one is</span>
              <div className="stack-tight" role="group" aria-label="Fall back on">
                {offered.map((failureClass) => {
                  const text = failureClassText(failureClass);
                  return (
                    <label key={failureClass} className="rt-check">
                      <input type="checkbox" checked={failureClasses.has(failureClass)} aria-label={text.title} onChange={(event) => setFailureClasses((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(failureClass);
                        else next.delete(failureClass);
                        return next;
                      })} />
                      <span className="rt-check-text"><span>{text.title}</span>{text.description && <span className="field-hint">{text.description}</span>}</span>
                    </label>
                  );
                })}
              </div>
              <div className="field">
                <label className="field-label" htmlFor="rt-attempts">Most attempts per request</label>
                <input id="rt-attempts" className="input input-narrow" type="number" min={1} max={maximumAttempts} step={1}
                  value={attemptsTouched ? attemptsText : String(attempts)} aria-invalid={attempts === null}
                  onChange={(event) => { setAttemptsText(event.target.value); setAttemptsTouched(true); }} />
                <span className="field-hint">Counts the first try, so 1 means no fallback.{attemptsTouched ? '' : ' Follows the number of models until you change it.'}</span>
                {attempts === null && <span className="field-hint rt-error">Enter a whole number from 1 to {maximumAttempts}.</span>}
              </div>
            </div>
          )}
        </fieldset>

        <fieldset className="rt-fs">
          <legend className="field-label"><span className="rt-step">5</span>Visibility</legend>
          <label className="rt-check">
            <input type="checkbox" checked={listed} onChange={(event) => setListed(event.target.checked)} />
            <span className="rt-check-text"><span>List in /v1/models</span><span className="field-hint">Clients that list models see it. Unlisted, it still answers when called by its ID.</span></span>
          </label>
          <span className="field-hint">{editing ? 'Change which workspaces can call it on the Models tab, with Manage access.' : 'Every workspace can call it until you restrict it on the Models tab, with Manage access.'}</span>
        </fieldset>

        <section className="rt-summary" aria-label="How a request flows">
          <h4>How a request flows</h4>
          {flow.steps.length > 0 && (
            <div className="rt-flow" role="group" aria-label="Order the models are tried in">
              <span className="rt-node rt-node-req">Request</span>
              {flow.steps.map((step, index) => (
                <span key={step} className="rt-flow-step">
                  <span className="rt-edge"><span className="rt-edge-label">{index === 0 ? 'first' : 'if it fails'}</span><span className="rt-edge-line" aria-hidden="true" /></span>
                  <span className="rt-node"><span className="rt-pos">{index + 1}</span><span>{step}</span></span>
                </span>
              ))}
            </div>
          )}
          <p>{flow.line}</p>
          {flow.note && <p className="notice">{flow.note}</p>}
        </section>
      </fieldset>
    </Drawer>
  );
}
