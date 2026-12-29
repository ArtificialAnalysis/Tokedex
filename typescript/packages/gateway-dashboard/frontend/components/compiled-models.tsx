/** @jsxRuntime automatic @jsxImportSource react */
import {
  useEffect,
  useId,
  useState,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/router';
import * as client from '../../src/client.js';
import { replaceQuery } from './address.js';
import { CacheRateFields, cacheRateFieldName } from './cache-rate-fields.js';
import { DisabledEntries } from './disabled-entries.js';
import { useGateway } from './gateway.js';
import { Drawer, ErrorMessage, Field, Tabs } from './common.js';
import { FormDrawer, useSubmission } from './model-form.js';
import { CustomQualificationDrawer, qualificationStatusLabel } from './custom-qualification.js';
import { ProviderModelDrawer } from './provider-model-drawer.js';
import { buildModelsInventory, modelsTabs } from './models-inventory.js';
import { ModelsBrowser, ModelDetails, providerContext } from './models-browser.js';
import { dormantProviderOrders, modelProviderRouting, providerOrderReset, saveProviderOrders } from './model-providers.js';
import { ProviderRoutingDrawer } from './model-provider-sections.js';
import { useUserManagement } from './user-management/features.js';
import { useModelsAvailability } from './user-management/model-access.js';
import { runChange } from './user-management/step-up.js';
import { useCapabilityRead } from './user-management/use-loaded.js';
import type { ModelToggleDrafts, ModelToggleField, ModelToggleKind } from './model-toggle-drafts.js';
import { RouterDrawer, RoutersSection, RoutingStrategiesSection } from './routers.js';

type StageToggle = (kind: ModelToggleKind, id: string, field: ModelToggleField, value: boolean) => void;

type DrawerState =
  | { readonly kind: 'choose' }
  | { readonly kind: 'add' }
  | { readonly kind: 'repoint'; readonly row: client.CompiledAddressRow }
  | { readonly kind: 'rename'; readonly row: client.CompiledAddressRow }
  | { readonly kind: 'custom-model'; readonly model?: client.CustomModelRow }
  | { readonly kind: 'provider-model'; readonly model?: client.CustomModelRow; readonly focusPrice?: boolean;
    readonly group?: { readonly publicModelId: string; readonly providers: readonly string[] } }
  | { readonly kind: 'qualify-custom'; readonly model: client.CustomModelRow }
  | { readonly kind: 'model-group'; readonly modelGroupId?: string }
  | { readonly kind: 'provider-routing'; readonly publicModelId: string };

/**
 * Model IDs are the primary inventory; routers stay on a Routing tab of
 * their own, offered to whoever may change them (not `readOnly`).
 */
export function CompiledModels({
  groups, modelGroupInventory, deployments = [], view, capabilities, customModels, customRoutes,
  busy, drafts, draftsSaved, stageToggle, onSaved, filter, onFilterChange, provider, onProviderChange, readOnly,
}: {
  groups: readonly client.CompiledGroupView[];
  modelGroupInventory: readonly client.CompiledModelGroupInventory[];
  /** The deployments the inventory reports, which name and price each model's providers. */
  deployments?: readonly client.CompiledDeploymentView[];
  view: client.CompiledAddressesView | null;
  capabilities: client.CompiledCapabilities;
  customModels: readonly client.CustomModelRow[] | null;
  customRoutes?: readonly client.CompiledCustomRouteView[] | undefined;
  busy: boolean;
  drafts: ModelToggleDrafts;
  draftsSaved: boolean;
  stageToggle: StageToggle;
  onSaved: () => void;
  filter: string;
  onFilterChange: (value: string) => void;
  /** A provider id the models are filtered to, or empty for every provider. */
  provider: string;
  onProviderChange: (value: string) => void;
  /** Only the models, their details and the Playground: no routing or model to add or change. */
  readOnly: boolean;
}) {
  const { request } = useGateway();
  const router = useRouter();
  const userManagement = useUserManagement();
  const manageCustom = !readOnly && (userManagement === null || ['catalogue.manage', 'credentials.manage', 'pricing.manage'].every((permission) => userManagement.canInstallWide(permission)));
  const addCustom = manageCustom && capabilities.customModels && customModels !== null;
  const qualifyCustom = manageCustom && userManagement !== null && ['inference_keys.manage', 'budgets.manage'].every((permission) => userManagement.canInstallWide(permission));
  const { availability, drawer: accessDrawer } = useModelsAvailability();
  const tabsId = useId();
  const [tab, setTab] = useState('Models');
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // The model whose provider routing was just saved, which its details say until they close.
  const [routingSaved, setRoutingSaved] = useState<string | null>(null);
  // A provider routing change made in a model's details holds the page, as a page mutation does, until its last edit is answered.
  const [savingRouting, setSavingRouting] = useState(false);
  const holdingPage = async (change: () => Promise<void>): Promise<void> => {
    setSavingRouting(true);
    try {
      await change();
    } finally {
      setSavingRouting(false);
    }
  };
  const providerNames = new Map(deployments.flatMap((deployment) => deployment.providerName === undefined ? [] : [[deployment.providerId, deployment.providerName] as const]));
  const inventory = buildModelsInventory({ groups, modelGroupInventory, view, customModels, customRoutes, drafts, providersOf: availability?.providersOf, customModelIds: availability?.customModelIds, providerNames });
  const selected = inventory.models.find((row) => row.publicModelId === selectedId);
  const selectedCustomModels = customModels?.filter((model) => model.publicModelId === selectedId) ?? [];
  // The provider routing of the selected model, which its provider routing editor changes.
  const providerRouting = selected === undefined ? null : modelProviderRouting(selected, providerContext(deployments, availability));
  const sources = view === null ? [] : client.effectiveCompiledSources(view);
  const clientDialects = [...new Set(sources.map((source) => source.clientDialectId))].sort();
  const changeDescription = draftsSaved ? 'Saved change; refresh pending' : 'Unsaved change';
  const pageBusy = busy || savingRouting;
  const locked = pageBusy || drafts.size > 0;
  // The address view the Routing tab edits, where this reader may change it.
  const routing = view !== null && capabilities.modelGroups && !readOnly ? view : null;
  const values = modelsTabs({ readOnly, routing: routing !== null });
  const activeTab = values.includes(tab) ? tab : 'Models';
  const editCustom = typeof router.query.editCustom === 'string' ? router.query.editCustom : '';
  const editProvider = typeof router.query.editProvider === 'string' ? router.query.editProvider : undefined;
  useEffect(() => {
    if (!manageCustom || editCustom === '') return;
    const candidates = customModels?.filter((candidate) => candidate.publicModelId === editCustom) ?? [];
    if (candidates.length === 0) return;
    const model = candidates.length === 1 ? candidates[0] : candidates.find((candidate) => candidate.provider === editProvider);
    if (model?.revision === undefined) setSelectedId(editCustom);
    else setDrawer({ kind: model.provider === undefined ? 'custom-model' : 'provider-model', model });
    void replaceQuery({ editCustom: '', editProvider: '' });
  }, [editCustom, editProvider, manageCustom, customModels]);
  const browser = <>
    {availability !== null && <ErrorMessage error={availability.error} retry={availability.reload} />}
    <ModelsBrowser rows={inventory.models} deployments={deployments} query={filter} onQueryChange={onFilterChange} provider={provider} onProviderChange={onProviderChange} onSelect={setSelectedId}
      onQualifyCustom={qualifyCustom ? (model) => setDrawer({ kind: 'qualify-custom', model }) : undefined}
      onAdd={view === null || readOnly ? undefined : () => setDrawer({ kind: 'choose' })} locked={locked} availability={availability} />
    {accessDrawer}
  </>;
  const closeAndSave = () => { setDrawer(null); setNotice(''); onSaved(); };
  const closeForm = () => setDrawer(null);
  return (
    <>
      {notice && <div className="obs-banner" role="status">{notice}<button className="btn btn-ghost" onClick={() => setNotice('')}>Dismiss</button></div>}
      {view !== null && !readOnly && <DisabledEntries problems={view.problems} />}
      {/* One view needs no tabs. */}
      {routing === null ? browser : <>
        <Tabs id={tabsId} className="page-tabs" label="Model management" values={values} active={activeTab} onChange={setTab} />
        <div role="tabpanel" id={`${tabsId}-0-panel`} aria-labelledby={`${tabsId}-0-tab`} hidden={activeTab !== 'Models'}>{browser}</div>
        <div role="tabpanel" id={`${tabsId}-1-panel`} aria-labelledby={`${tabsId}-1-tab`} className="models-routing-panel" hidden={activeTab !== 'Routing'}>
          <RoutersSection view={routing} groups={groups} inventory={modelGroupInventory} locked={locked} busy={pageBusy}
            drafts={drafts} changeDescription={changeDescription} stageToggle={stageToggle}
            onNew={() => setDrawer({ kind: 'model-group' })}
            onEdit={(modelGroupId) => setDrawer({ kind: 'model-group', modelGroupId })}
            mutate={async (specs) => {
              try {
                for (const spec of specs) await runChange(userManagement, () => request(spec));
              } finally {
                onSaved();
              }
            }} />
          <RoutingStrategiesSection view={routing} inventory={modelGroupInventory} capabilities={capabilities} />
        </div>
      </>}
      {selected && drawer === null && <ModelDetails row={selected} view={view} busy={pageBusy} locked={locked} readOnly={readOnly || (selectedCustomModels.length > 0 && !manageCustom)} availability={availability}
        customModels={selectedCustomModels}
        deployments={deployments} providerRoutingSaved={routingSaved === selected.publicModelId}
        onProviderRouting={view === null ? undefined : () => { setRoutingSaved(null); setDrawer({ kind: 'provider-routing', publicModelId: selected.publicModelId }); }}
        onProviderRoutingReset={view === null ? undefined : (order) => holdingPage(async () => {
          setRoutingSaved(null);
          try {
            await runChange(userManagement, () => request(providerOrderReset(order)));
            setRoutingSaved(selected.publicModelId);
          } finally {
            onSaved();
          }
        })}
        onProviderOrderSave={view === null ? undefined : (changes) => holdingPage(async () => {
          setRoutingSaved(null);
          // As the editor saves: one edit per API format, and a save that failed part way reads what it saved.
          await saveProviderOrders({ changes }, (spec) => runChange(userManagement, () => request(spec)), onSaved);
          setRoutingSaved(selected.publicModelId);
          onSaved();
        })}
        onQualifyCustom={qualifyCustom ? (model) => setDrawer({ kind: 'qualify-custom', model }) : undefined}
        changeDescription={changeDescription} drafts={drafts} stageToggle={stageToggle}
        onClose={() => { setSelectedId(null); setRoutingSaved(null); }} onRouting={(row) => setDrawer({ kind: 'repoint', row })}
        onRename={(row) => setDrawer({ kind: 'rename', row })}
        onGroup={(modelGroupId) => setDrawer({ kind: 'model-group', modelGroupId })}
        onAddCustomProvider={addCustom ? () => setDrawer({ kind: 'provider-model', group: {
          publicModelId: selected.publicModelId, providers: selectedCustomModels.flatMap((model) => model.provider ?? []),
        } }) : undefined}
        onSetCustomListed={manageCustom ? (listed, expectedListed) => holdingPage(async () => {
          await runChange(userManagement, () => request(client.setCustomModelListedRequest(selected.publicModelId, listed, expectedListed)));
          onSaved();
        }) : undefined}
        onEditCustom={(model, focus) => {
          if (model.revision !== undefined) setDrawer(model.provider === undefined ? { kind: 'custom-model', model } : { kind: 'provider-model', model, focusPrice: focus === 'price' });
        }}
        onDeleteCustom={async (model) => {
          const spec = model.provider === undefined && model.entryIndex !== undefined && model.entryRevision !== undefined
            ? client.deleteCustomModelEntryRequest(model.entryIndex, model.entryRevision) : client.deleteCustomModelRequest(model.publicModelId, model.provider, model.revision);
          await runChange(userManagement, () => request(spec));
          if (selectedCustomModels.length < 2) setSelectedId(null);
          onSaved();
        }} />}
      {drawer?.kind === 'choose' && <Drawer title="Add model" subtitle="Choose what clients will call." onClose={closeForm}>
        <div className="models-add-choices">
          {addCustom && <button className="btn btn-secondary" onClick={() => setDrawer({ kind: 'provider-model' })}><strong>Add a model from a provider</strong><span>A model a connected provider serves that isn't listed yet. It uses the provider's own API and key, and serves once saved.</span></button>}
          {addCustom && <button className="btn btn-secondary" onClick={() => setDrawer({ kind: 'custom-model' })}><strong>Connect your own server</strong><span>A Chat Completions, Responses or Messages server you run. It serves once a test passes.</span></button>}
          {capabilities.modelGroups && <button className="btn btn-secondary" onClick={() => setDrawer({ kind: 'model-group' })}><strong>Create a router</strong><span>Send each request to one of several models, with a strategy you choose.</span></button>}
          <button className="btn btn-secondary" onClick={() => setDrawer({ kind: 'add' })}><strong>Create a model alias</strong><span>Give an existing model another ID, and choose its destination for each API format.</span></button>
        </div>
      </Drawer>}
      {manageCustom && drawer?.kind === 'custom-model' && capabilities.customModelPolicy && <CustomModelDrawer credentialSources={capabilities.customModelPolicy.credentialSources}
        credentialPrefix={capabilities.customModelPolicy.credentialPrefix} protocols={capabilities.customModelPolicy.protocols}
        {...(drawer.model === undefined ? {} : { existing: drawer.model })}
        {...(!qualifyCustom || drawer.model === undefined ? {} : { onQualify: () => setDrawer({ kind: 'qualify-custom', model: drawer.model! }) })}
        messagesApiVersion={capabilities.customModelPolicy.messagesApiVersion} onClose={closeForm} onSaved={closeAndSave} />}
      {manageCustom && drawer?.kind === 'provider-model' && <ProviderModelDrawer {...(drawer.model === undefined ? {} : { existing: drawer.model })}
        {...(drawer.group === undefined ? {} : { group: drawer.group })} focusPrice={drawer.focusPrice === true}
        onClose={closeForm} onSaved={closeAndSave} />}
      {qualifyCustom && drawer?.kind === 'qualify-custom' && <CustomQualificationDrawer model={drawer.model} onClose={closeAndSave} onSaved={onSaved} />}
      {drawer?.kind === 'model-group' && view !== null && <RouterDrawer view={view} groups={groups} customModels={customModels ?? []} capabilities={capabilities}
        modelGroupId={drawer.modelGroupId} onClose={closeForm}
        onSaved={(message) => { setDrawer(null); setSelectedId(null); setNotice(message); onSaved(); }} />}
      {drawer?.kind === 'provider-routing' && selected !== undefined && providerRouting !== null && view !== null && <ProviderRoutingDrawer row={selected}
        routing={providerRouting} dormant={dormantProviderOrders(selected, providerRouting, view.sourceEdits)}
        onClose={closeForm} onSaved={() => { setDrawer(null); setRoutingSaved(selected.publicModelId); onSaved(); }} onPartial={onSaved} />}
      {drawer?.kind === 'add' && view !== null && <AddAddressDrawer view={view} clientDialects={clientDialects}
        sources={sources} onClose={closeForm} onSaved={closeAndSave} />}
      {drawer?.kind === 'repoint' && view !== null && <RepointDrawer view={view} row={drawer.row} sources={sources} onClose={closeForm} onSaved={closeAndSave} />}
      {drawer?.kind === 'rename' && view !== null && <RenameDrawer view={view} row={drawer.row} onClose={closeForm} onSaved={closeAndSave} />}
    </>
  );
}

/**
 * An address edit in two steps: the form, then a review of what the change
 * does, which the operator confirms before anything is saved.
 */
function AddressChangeDrawer({
  title,
  subtitle,
  view,
  build,
  onClose,
  onSaved,
  children,
}: {
  title: string;
  subtitle: string;
  view: client.CompiledAddressesView;
  build: (form: FormData) => ReadonlyArray<client.CompiledAddressChange>;
  onClose: () => void;
  onSaved: () => void;
  children: ReactNode;
}) {
  const submission = useSubmission();
  const [review, setReview] = useState<{
    readonly changes: ReadonlyArray<client.CompiledAddressChange>;
    readonly impact: client.CompiledAddressImpact;
  } | null>(null);
  const impact = review?.impact ?? null;
  return (
    <FormDrawer
      title={title}
      subtitle={subtitle}
      submitLabel={review === null ? 'Review' : 'Confirm'}
      pendingLabel={review === null ? 'Checking…' : 'Saving…'}
      submission={submission}
      onClose={onClose}
      onSubmit={(form) => {
        if (review !== null) {
          void submission.submit(
            () => client.editCompiledAddressesRequest(review.changes),
            onSaved,
          );
          return;
        }
        let changes: ReadonlyArray<client.CompiledAddressChange>;
        try {
          changes = build(form);
        } catch (e) {
          submission.fail(e instanceof Error ? e.message : String(e));
          return;
        }
        // The gateway derives the change without saving it, so the review says what it would really serve.
        void submission.submit(
          () => client.previewCompiledAddressesRequest(changes),
          (response) =>
            setReview({
              changes,
              impact: client.compiledAddressImpact(
                view,
                changes,
                              client.parseCompiledGroupReach(response),
              ),
            }),
        );
      }}
    >
      {impact === null ? (
        children
      ) : (
        <div className="address-review" aria-label="Review the change">
          <ul>
            {impact.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {impact.unaddressed.length > 0 && (
            <p>
              <strong>No address left:</strong> {impact.unaddressed.join(', ')}{' '}
              will not be callable.
            </p>
          )}
          {impact.memberOnly.map((line) => (
            <p key={line}>
              <strong>Member only:</strong> {line}
            </p>
          ))}
          {impact.crossDialect.map((warning) => (
            <p key={warning} className="msg warn">
              {warning}
            </p>
          ))}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setReview(null)}
          >
            Back
          </button>
        </div>
      )}
    </FormDrawer>
  );
}

function AddAddressDrawer({
  view,
  clientDialects,
  sources,
  onClose,
  onSaved,
}: {
  view: client.CompiledAddressesView;
  clientDialects: readonly string[];
  sources: readonly client.EffectiveCompiledSource[];
  onClose: () => void;
  onSaved: () => void;
}) {
  return (
    <AddressChangeDrawer
      title="Add model ID"
      subtitle="Choose the model clients will reach on each API format."
      view={view}
     
      onClose={onClose}
      onSaved={onSaved}
      build={(form) =>
        client.addAddressChanges(
          String(form.get('address') ?? ''),
          Object.fromEntries(
            clientDialects.map((clientDialectId) => [
              clientDialectId,
              String(form.get(`dialect:${clientDialectId}`) ?? ''),
            ]),
          ),
        )
      }
    >
      <Field label="Public model ID" hint="The exact model ID clients send in requests.">
        <input className="input mono" name="address" required />
      </Field>
      {clientDialects.map((clientDialectId) => (
        <Field key={clientDialectId} label={`Routes to on ${clientDialectId}`}>
          <select
            className="input"
            name={`dialect:${clientDialectId}`}
            defaultValue=""
          >
            <option value="">Not configured for this API format</option>
            {sources
              .filter((source) => source.clientDialectId === clientDialectId)
              .map((source) => (
                <option key={source.groupId} value={source.groupId}>
                  {source.publicModelId} ({source.groupId})
                </option>
              ))}
            <ModelGroupOptions view={view} holder={null} />
          </select>
        </Field>
      ))}
    </AddressChangeDrawer>
  );
}

const NOTHING = '';

function RepointDrawer({
  view,
  row,
  sources,
  onClose,
  onSaved,
}: {
  view: client.CompiledAddressesView;
  row: client.CompiledAddressRow;
  sources: readonly client.EffectiveCompiledSource[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const rows = client.repointRows(view, row);
  const everyDialect = rows.length > 1;
  return (
    <AddressChangeDrawer
      title="Change routing"
      subtitle={`${row.address} on ${rows.map((each) => each.clientDialectId).join(', ')}`}
      view={view}
     
      onClose={onClose}
      onSaved={onSaved}
      build={(form) =>
        client.repointAddressChanges(
          rows,
          Object.fromEntries(
            rows.map((each) => [
              each.clientDialectId,
              String(form.get(`dialect:${each.clientDialectId}`) ?? NOTHING),
            ]),
          ),
        )
      }
    >
      {everyDialect && (
        <p className="muted compiled-note">
          This model ID uses the same router across API formats. To route
          to individual models, choose a target for each API format.
        </p>
      )}
      {rows.map((each) => (
        <Field
          key={each.clientDialectId}
          label={everyDialect ? `Routes to on ${each.clientDialectId}` : 'Routes to'}
          hint={
            everyDialect
              ? undefined
              : 'Requests for this model ID and API format go to the target you choose.'
          }
        >
          <select
            className="input"
            name={`dialect:${each.clientDialectId}`}
            defaultValue={client.addressTargetChoice(
              client.currentAddressTarget(each),
            )}
          >
            {sources
              .filter((source) => source.clientDialectId === each.clientDialectId)
              .map((source) => (
                <option key={source.groupId} value={source.groupId}>
                  {source.publicModelId} ({source.groupId})
                  {source.groupId === each.reviewedHolder ? ' — reviewed' : ''}
                </option>
              ))}
            <ModelGroupOptions view={view} holder={each.reviewedHolder} />
            <option value={NOTHING}>
              {each.reviewedHolder === null
                ? 'Nothing: remove this id'
                : 'Nothing: release this id'}
            </option>
          </select>
        </Field>
      ))}
    </AddressChangeDrawer>
  );
}

function RenameDrawer({
  view,
  row,
  onClose,
  onSaved,
}: {
  view: client.CompiledAddressesView;
  row: client.CompiledAddressRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  return (
    <AddressChangeDrawer
      title="Rename model ID"
      subtitle={`${row.address} on ${row.clientDialectId}`}
      view={view}
     
      onClose={onClose}
      onSaved={onSaved}
      build={(form) =>
        client.renameAddressChanges(
          view,
          row,
          String(form.get('address') ?? ''),
        )
      }
    >
      <Field
        label="New public model ID"
        hint={`Clients must send this ID instead of ${row.address}, which stops accepting requests on ${row.clientDialectId}.`}
      >
        <input className="input mono" name="address" required />
      </Field>
    </AddressChangeDrawer>
  );
}

function CustomModelDrawer({
  credentialSources,
  credentialPrefix,
  protocols,
  messagesApiVersion,
  existing,
  onQualify,
  onClose,
  onSaved,
}: {
  credentialSources: ReadonlyArray<'environment' | 'custody'>;
  credentialPrefix: string;
  protocols: ReadonlyArray<client.CustomModelProtocol>;
  messagesApiVersion: string;
  existing?: client.CustomModelRow;
  onQualify?: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const submission = useSubmission();
  const adding = existing === undefined;
  const [protocol, setProtocol] = useState<string>(existing?.protocol ?? '');
  const [credentialSource, setCredentialSource] = useState(existing?.credential?.source ?? '');
  const borrowedProvider = existing?.credential?.source === 'provider' ? existing.credential.name : undefined;
  // That key answers only at the provider's exact API address, which the gateway names; any other base URL starts empty.
  const [baseUrl, setBaseUrl] = useState(borrowedProvider === undefined ? '' : existing?.providerApiOrigin ?? '');
  const [providerId, setProviderId] = useState(borrowedProvider ?? '');
  const [poolId, setPoolId] = useState(existing?.credential?.source === 'pool' ? existing.credential.name : '');
  const pools = useCapabilityRead(credentialSource === 'pool' ? client.customModelPoolsRequest() : null, client.parseCustomModelPools);
  const providers = useCapabilityRead(credentialSource === 'provider' ? client.customModelProvidersRequest() : null, client.parseCustomModelProviders);
  let origin: string | undefined;
  try { origin = new URL(baseUrl).origin; } catch { /* Wait for a complete URL. */ }
  const matchingPools = (pools.value ?? []).filter((pool) => pool.baseUrl === origin && pool.protocol === protocol);
  const matchingProviders = (providers.value ?? []).filter((choice) => choice.protocols.some((dialect) => dialect === protocol));
  const [priceMode, setPriceMode] = useState(existing?.price === undefined ? '' : 'free' in existing.price ? 'free' : 'rates');
  const rates = existing?.price !== undefined && 'input' in existing.price ? existing.price : undefined;
  return (
    <FormDrawer
      title={existing === undefined ? 'Connect your own server' : 'Edit server model'}
      subtitle={existing === undefined ? 'Save a pending declaration. It cannot serve until its native qualification passes.' : 'Saving any edit withdraws this endpoint from serving and requires fresh qualification.'}
      submitLabel={existing === undefined ? 'Connect server' : 'Save pending changes'}
      submission={submission}
      onClose={onClose}
      onSubmit={(form) => {
        const value = (name: string) => String(form.get(name) ?? '');
        const source = value('credentialSource');
        void submission.submit(
          () => {
            const declaration: client.CustomModelForm = {
                publicModelId: value('publicModelId'),
                baseUrl: value('baseUrl'),
                upstreamModelId: value('upstreamModelId'),
                protocol,
                ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: messagesApiVersion, maxOutputTokens: value('maxOutputTokens') } } : {}),
                headers: value('headers'),
                sessionHeader: value('sessionHeader'),
                credentialSource:
                  source === 'environment' || source === 'custody' || source === 'provider' || source === 'pool'
                    ? source
                    : '',
                credentialName: value('credentialName'),
                ...(priceMode === 'free' ? { price: { free: true as const } } : priceMode === 'rates' ? { price: { input: value('inputPrice'), output: value('outputPrice'),
                  ...Object.fromEntries(client.CACHE_RATES.map((rate) => [rate, value(cacheRateFieldName(rate))])) } } : {}),
                listed: form.get('listed') === 'on',
              };
            return existing === undefined ? client.addCustomModelRequest(declaration, credentialPrefix)
              : client.replaceCustomModelRequest(declaration, credentialPrefix, existing.revision ?? '');
          },
          onSaved,
        );
      }}
    >
      <p className="notice">Saving makes no upstream calls and does not enable the endpoint. After qualification, create an API key with <strong>Only the models I choose</strong> and select its public ID. Model and provider restrictions still apply.</p>
      {existing && <section><p role="status">Qualification: {qualificationStatusLabel(existing)}</p>{onQualify && <button type="button" className="btn btn-secondary" onClick={onQualify}>Test and enable / status</button>}</section>}
      <Field label="Public model ID" hint="The exact model ID clients send in requests.">
        <input className="input mono" name="publicModelId" defaultValue={existing?.publicModelId} readOnly={existing !== undefined} required />
      </Field>
      <Field label="Native protocol" hint="Only this matching API format can call the model; no cross-format conversion or fallback.">
        <select className="input" name="protocol" value={protocol} required onChange={(event) => setProtocol(event.target.value)}>
          <option value="">Choose the endpoint protocol</option>
          {protocols.map((value) => <option key={value} value={value}>{value === 'openai.chat-completions' ? 'Chat Completions' : value === 'openai.responses' ? 'Responses (stateless)' : 'Messages'}</option>)}
        </select>
      </Field>
      {protocol === 'openai.responses' && <p className="notice">Responses is stateless: send explicit history and tool results. Provider storage, background requests and stored response IDs are not supported.</p>}
      {protocol === 'anthropic.messages' && <>
        <p className="notice">Installed Messages API version: <span className="mono">{messagesApiVersion}</span>. Text and function tools only; no automatic caching, thinking or beta headers.</p>
        <Field label="Maximum output tokens" hint="The endpoint's explicit output ceiling, used when a request omits its limit.">
          <input className="input" name="maxOutputTokens" type="number" min="1" max="1000000" step="1" defaultValue={existing?.messages?.maxOutputTokens} required />
        </Field>
      </>}
      <Field
        label="Base URL"
        hint={existing === undefined ? "The server's base, without a trailing /v1. Private-network origins require the gateway's startup opt-in." : 'A base URL is stored (hidden). Re-enter the complete base URL, including its path if any. Stored paths are never returned to the dashboard; leaving it blank cannot preserve or replace one.'}
      >
        <input className="input mono" name="baseUrl" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} required />
      </Field>
      <Field label="Upstream model id" hint="The model id your server expects.">
        <input className="input mono" name="upstreamModelId" defaultValue={existing?.upstreamModelId} required />
      </Field>
      <Field label="Credential" hint={protocol === 'anthropic.messages' ? 'Sent as x-api-key. Other auth schemes are not supported.' : 'Sent as bearer authorization. Other auth schemes are not supported.'}>
        <select className="input" name="credentialSource" value={credentialSource} onChange={(event) => setCredentialSource(event.target.value)}>
          <option value="">None: the server needs no key</option>
          <option value="pool">Configured key pool</option>
          <option value="provider">Catalogue provider key or pool</option>
          {credentialSources.includes('environment') && (
            <option value="environment">Environment variable</option>
          )}
          {credentialSources.includes('custody') && (
            <option value="custody">Stored key (Providers page)</option>
          )}
        </select>
      </Field>
      {credentialSource === 'provider' && <>
        <ErrorMessage error={providers.error} retry={providers.reload} />
        {existing?.providerApiOrigin !== undefined && <p className="notice">Reviewed API address <span className="mono">{existing.providerApiOrigin}</span></p>}
        <Field label="Catalogue provider" hint="Enter the exact reviewed API base URL for this provider and protocol.">
          <select className="input" name="credentialName" value={matchingProviders.some((choice) => choice.providerId === providerId) || providerId === borrowedProvider ? providerId : ''} onChange={(event) => setProviderId(event.target.value)} required>
            <option value="">Choose a provider</option>
            {borrowedProvider !== undefined && !matchingProviders.some((choice) => choice.providerId === borrowedProvider) && <option value={borrowedProvider}>{borrowedProvider}</option>}
            {matchingProviders.map((choice) => <option key={choice.providerId} value={choice.providerId}>{choice.label}</option>)}
          </select>
        </Field>
      </>}
      {credentialSource === 'pool' && <>
        <ErrorMessage error={pools.error} retry={pools.reload} />
        <Field label="Key pool" hint="Choose a pool from the gateway’s deployment file. The full base URL and native protocol must match its configuration.">
          <select className="input" name="credentialName" value={matchingPools.some((pool) => pool.id === poolId) ? poolId : ''} onChange={(event) => setPoolId(event.target.value)} required>
            <option value="">{pools.loading ? 'Loading pools…' : matchingPools.length === 0 ? 'No pool for this origin and protocol' : 'Choose a pool'}</option>
            {matchingPools.map((pool) => <option key={pool.id} value={pool.id} disabled={!pool.available}>{pool.id}{pool.unavailableReason === undefined ? '' : ` (${pool.unavailableReason})`}</option>)}
          </select>
        </Field>
      </>}
      {(credentialSource === 'environment' || credentialSource === 'custody') && <Field
        label="Credential name"
        hint={`Must start with ${credentialPrefix}. Only the name is saved here, never the key.`}
      >
        <input className="input mono" name="credentialName" defaultValue={existing?.credential?.name} />
      </Field>}
      <Field label="Session header" hint="Optional. For a server that needs a stable ID per conversation, the header to send it in, such as x-opencode-session.">
        <input className="input mono" name="sessionHeader" defaultValue={existing?.sessionHeader} />
      </Field>
      <Field label="Extra headers" hint="Optional. One Name: value per line, sent with every request. Administrators can read them, so do not enter a key.">
        <textarea className="input mono" name="headers" rows={3} placeholder="User-Agent: my-gateway/1.0" defaultValue={Object.entries(existing?.headers ?? {}).map(([name, header]) => `${name}: ${header}`).join('\n')} />
      </Field>
      <Field label={adding ? 'Price' : 'Endpoint pricing'} hint={adding ? 'Choose rates or mark this model free.' : 'Pricing applies to this endpoint. Set a price before qualification.'}>
        <select className="input" name="priceMode" value={priceMode} required={adding} onChange={(event) => setPriceMode(event.target.value)}>
          <option value="" disabled={adding}>{adding ? 'Choose pricing' : 'Not set — save pending only'}</option>
          <option value="rates">Input and output rates</option>
          <option value="free">{adding ? 'Free' : 'Explicitly free'}</option>
        </select>
      </Field>
      {priceMode === 'rates' && <>
        <Field label="Input USD per million tokens"><input className="input" name="inputPrice" inputMode="decimal" defaultValue={rates?.input} required /></Field>
        <Field label="Output USD per million tokens"><input className="input" name="outputPrice" inputMode="decimal" defaultValue={rates?.output} required /></Field>
        <CacheRateFields unit="USD per million tokens" defaults={rates} />
      </>}
      <p className="notice">Qualification uses a declared-price estimate, not a vendor invoice guarantee. Each test needs a separately entered and approved cap; saving this declaration approves no spend.</p>
      <label className="field">
        <span className="field-label">
          <input type="checkbox" name="listed" defaultChecked={existing?.listed ?? true} /> Show in model list
        </span>
        <span className="field-hint">Hiding a model from /v1/models does not prevent requests to its ID.</span>
      </label>
    </FormDrawer>
  );
}

/** ModelGroup targets for an address: operator ones, and the reviewed one that holds it. */
function ModelGroupOptions({
  view,
  holder,
}: {
  view: client.CompiledAddressesView;
  holder: string | null;
}) {
  const choices = view.modelGroups.filter(
    (group) => group.origin === 'operator' || group.modelGroupId === holder,
  );
  if (choices.length === 0) return null;
  return (
    <optgroup label="Routers">
      {choices.map((group) => (
        <option
          key={group.modelGroupId}
          value={client.addressTargetChoice({
            modelGroupId: group.modelGroupId,
          })}
        >
          Router {group.modelGroupId}
          {group.origin === 'reviewed' ? ' — built in' : ''}
          {group.stale === undefined ? '' : ' (stale)'}
        </option>
      ))}
    </optgroup>
  );
}
