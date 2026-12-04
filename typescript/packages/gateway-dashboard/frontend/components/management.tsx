import { useRouter } from 'next/router';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import * as client from '../../src/client.js';
import { ROUTER_PREFIX } from '../../src/model-choice.js';
import { ROUTERS_TEXT } from '../../src/user-management/shared.js';
import { ALL_WORKSPACES } from '../../src/user-management/workspaces.js';
import { CompiledModels } from './compiled-models.js';
import { useGateway } from './gateway.js';
import {
  EMPTY_MANAGEMENT_INVENTORY,
  loadManagementInventory,
  managementAccess,
  managementInventoryReducer,
  modelsReadOnly,
  providersPage,
  type ManagementAccess,
  type ManagementKind,
  type ManagementScope,
} from './management-inventory.js';
import { DocumentationLink } from './documentation-link.js';
import {
  modelToggleChanges,
  modelToggleSummary,
  modelToggleKey,
  modelToggleTargets,
  stageModelToggle,
  type ModelToggleDrafts,
  type ModelToggleField,
  type ModelToggleKind,
} from './model-toggle-drafts.js';
import { ModelToggleSaveBar, useModelToggleNavigationGuard, type ModelToggleSavePhase } from './model-toggle-save-bar.js';
import { Icon } from './nav-icon.js';
import { ProvidersOverview, ProvidersTable } from './providers-overview.js';
import { useUserManagement } from './user-management/features.js';
import { runChange } from './user-management/step-up.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';
import {
  Drawer,
  Empty,
  ErrorMessage,
  Field,
  Loading,
  PageHead,
  readPreference,
  writePreference,
} from './common.js';

// Provider names and key pages come from the gateway (`providerInfo`), so
// this page keeps no copy of either.
function providerName(key: client.KeyView): string {
  return client.credentialProviderNames(key) ?? 'Custom key';
}
type Mutation =
  { status: 'idle' | 'pending' } | { status: 'error'; error: string };
type ManagedMutation = { scope: ManagementScope; source: 'toggles' | 'other' } & (
  | { status: 'pending'; phase: 'saving' | 'refreshing' }
  | { status: 'error'; error: string; saved: boolean }
);
const EMPTY_TOGGLE_DRAFTS: ModelToggleDrafts = new Map();

function refreshAfterSaveError(error: unknown): string {
  return `Saved, but the model settings could not be reloaded. Refresh before making another change. ${error instanceof Error ? error.message : String(error)}`;
}

/** Held until `/me` says what the reader may do; nothing is read meanwhile. */
const UNKNOWN_ACCESS: ManagementAccess = { credentials: false, catalogue: false };

export function Management({ kind }: { kind: ManagementKind }) {
  const um = useUserManagement();
  const resolved = managementAccess(um === null ? null : um.principal.kind, um?.me ?? null, um?.loadError ?? '');
  const known = resolved !== null;
  const credentials = resolved?.credentials === true;
  const catalogue = resolved?.catalogue === true;
  const access = useMemo(() => (known ? { credentials, catalogue } : null), [known, credentials, catalogue]);
  if (kind === 'providers') {
    // Who may not read credentials sees the selected workspace's providers, which name none.
    const page = providersPage(access);
    if (page === 'loading') {
      return (
        <div className="page" id="page-providers">
          <PageHead title="Providers">The providers this gateway calls.</PageHead>
          <Loading />
        </div>
      );
    }
    if (page === 'workspace') return <ProvidersOverview />;
  }
  return <ManagementPage kind={kind} access={access} />;
}

/** The selected workspace's name, or null with none or every workspace chosen. */
function useSelectedPlace(): string | null {
  const scope = useWorkspaceScope();
  return scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? null : scope.name;
}

function ManagementPage({ kind, access }: { kind: ManagementKind; access: ManagementAccess | null }) {
  const { sessionKey, ready, request } = useGateway();
  const um = useUserManagement();
  const userManagement = um !== null;
  const place = useSelectedPlace();
  // Without catalogue.manage the Models page shows models and changes nothing.
  const readOnly = modelsReadOnly(kind, access);
  // A change to the reader's grants reads the inventory again, under what they now hold. The master
  // key's access is known before /me is read, so the first read waits for /me (or its failure):
  // otherwise /me landing would discard that read, and a model's details opened from it.
  const grants = um?.grants ?? '';
  const grantsKnown = um === null || um.me !== null || um.loadError !== '';
  const scope = useMemo(
    () => ({ kind, userManagement, access: access ?? UNKNOWN_ACCESS, request, sessionKey, ready: ready && access !== null && grantsKnown, grants }),
    [kind, userManagement, access, request, sessionKey, ready, grantsKnown, grants],
  );
  const [inventoryState, dispatchInventory] = useReducer(managementInventoryReducer, EMPTY_MANAGEMENT_INVENTORY);
  // Hide an old principal's data before effects have a chance to clear it.
  const inventory = inventoryState.scope === scope ? inventoryState : EMPTY_MANAGEMENT_INVENTORY;
  const compiledInventory = inventory.data;
  const keys = compiledInventory?.keys ?? [];
  // Null for a reader who may not list them.
  const vkeys = compiledInventory === null ? [] : compiledInventory.vkeys;
  const loading = inventory.status === 'idle' || inventory.status === 'loading';
  const [aliases, setAliases] = useState<Record<string, string>>({});
  // Open with the binding to add a key for, when a row's Add key opened it.
  const [drawer, setDrawer] = useState<{ readonly binding?: string } | null>(null);
  const [mutationState, setMutation] = useState<ManagedMutation | null>(null);
  const mutation = mutationState?.scope === scope ? mutationState : null;
  const [draftState, setDraftState] = useState<{ scope: ManagementScope; drafts: ModelToggleDrafts } | null>(null);
  const drafts = draftState?.scope === scope ? draftState.drafts : EMPTY_TOGGLE_DRAFTS;
  const toggleTargets = useMemo(() => compiledInventory === null ? new Map() : modelToggleTargets(compiledInventory), [compiledInventory]);
  const togglesSaved = mutation?.source === 'toggles' && (mutation.status === 'pending' ? mutation.phase === 'refreshing' : mutation.saved);
  const unsaved = drafts.size > 0 && !togglesSaved;
  useModelToggleNavigationGuard(unsaved);
  const busy = mutation?.status === 'pending' || (kind === 'models' && inventory.status !== 'success');
  const mutating = useRef<AbortController | null>(null);
  const loadingRequest = useRef<AbortController | null>(null);
  const [minted, setMinted] = useState<client.MintedVirtualKey | null>(null);
  const reload = useCallback(async (controller: AbortController) => {
    loadingRequest.current?.abort();
    loadingRequest.current = controller;
    dispatchInventory({ type: 'start', scope });
    try {
      if (!scope.ready || !scope.sessionKey) return;
      const data = await loadManagementInventory(scope.kind, scope.userManagement, scope.access, scope.request, controller.signal, (field) => {
        dispatchInventory({ type: 'unavailable', scope, field });
      });
      controller.signal.throwIfAborted();
      dispatchInventory({ type: 'success', scope, data });
    } catch (error) {
      if (!controller.signal.aborted) dispatchInventory({ type: 'error', scope, error });
      throw error;
    } finally {
      if (loadingRequest.current === controller) loadingRequest.current = null;
    }
  }, [scope]);
  const refresh = useCallback(() => {
    if (scope.kind === 'models' && (mutating.current || unsaved)) return;
    const controller = new AbortController();
    const failedRefresh = mutation?.status === 'error' && mutation.saved ? mutation : null;
    if (failedRefresh) setMutation({ scope, status: 'pending', phase: 'refreshing', source: failedRefresh.source });
    void reload(controller).then(() => {
      if (!controller.signal.aborted && failedRefresh) {
        if (failedRefresh.source === 'toggles') setDraftState(null);
        setMutation(null);
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && failedRefresh) setMutation({ ...failedRefresh, error: refreshAfterSaveError(error) });
    });
  }, [scope, mutation, reload, unsaved]);
  // The Models page's search and provider live in the address (`?q=`,
  // `?provider=`), so a link can open it filtered, as Home's routers
  // card and the Providers page's model counts do.
  const router = useRouter();
  const queryFilter = typeof router.query.q === 'string' ? router.query.q : '';
  const queryProvider = typeof router.query.provider === 'string' ? router.query.provider : '';
  const [filter, setFilter] = useState(queryFilter);
  const [provider, setProvider] = useState(queryProvider);
  useEffect(() => setFilter(queryFilter), [queryFilter]);
  useEffect(() => setProvider(queryProvider), [queryProvider]);
  function changeQuery(name: 'q' | 'provider', value: string) {
    (name === 'q' ? setFilter : setProvider)(value);
    const { [name]: _dropped, ...rest } = router.query;
    void router.replace({ pathname: router.pathname, query: value === '' ? rest : { ...rest, [name]: value } }, undefined, { shallow: true });
  }
  useEffect(() => {
    setMinted(null);
    setDrawer(null);
  }, [kind]);
  useEffect(() => {
    setMutation(null);
    setDraftState(null);
    setAliases(readPreference('tokedex-key-aliases', {}));
    const controller = new AbortController();
    void reload(controller).catch(() => undefined);
    return () => {
      controller.abort();
      loadingRequest.current?.abort();
      loadingRequest.current = null;
      mutating.current?.abort();
      mutating.current = null;
    };
  }, [reload]);
  async function mutate(spec: client.RequestSpec, source: 'toggles' | 'other' = 'other') {
    if (mutating.current || (kind === 'models' && (loadingRequest.current || inventory.status !== 'success' || (source === 'other' && drafts.size > 0)))) return;
    const abort = new AbortController();
    mutating.current = abort;
    setMutation({ scope, status: 'pending', phase: 'saving', source });
    let saved = false;
    try {
      // As every dashboard write is: if the gateway asks the person to confirm it is them, the change is made again once they have.
      await runChange(um, () => request(spec, abort.signal));
      abort.signal.throwIfAborted();
      saved = true;
      if (kind === 'models') {
        setMutation({ scope, status: 'pending', phase: 'refreshing', source });
        await reload(abort);
      } else {
        refresh();
      }
      abort.signal.throwIfAborted();
      if (source === 'toggles') setDraftState(null);
      setMutation(null);
      // What is callable changed: the next snippet or Playground key reads it again.
      if (kind === 'providers') void um?.catalogue(true).catch(() => undefined);
    } catch (e) {
      if (!abort.signal.aborted)
        setMutation({
          scope,
          status: 'error',
          error: saved ? refreshAfterSaveError(e) : e instanceof Error ? e.message : String(e),
          saved,
          source,
        });
    } finally {
      if (mutating.current === abort) mutating.current = null;
    }
  }
  function stageToggle(targetKind: ModelToggleKind, id: string, field: ModelToggleField, value: boolean) {
    if (busy || mutating.current || loadingRequest.current) return;
    const target = toggleTargets.get(modelToggleKey(targetKind, id));
    if (!target) return;
    setDraftState((current) => ({ scope, drafts: stageModelToggle(current?.scope === scope ? current.drafts : EMPTY_TOGGLE_DRAFTS, target, field, value) }));
    if (mutation?.source === 'toggles') setMutation(null);
  }
  function saveToggles() {
    if (busy || drafts.size === 0 || togglesSaved) return;
    try {
      void mutate(client.editCompiledTogglesRequest(modelToggleChanges(drafts)), 'toggles');
    } catch (error) {
      setMutation({ scope, source: 'toggles', status: 'error', saved: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  function discardToggles() {
    if (busy || togglesSaved) return;
    setDraftState(null);
    if (mutation?.source === 'toggles') setMutation(null);
  }
  const savePhase: ModelToggleSavePhase = mutation?.source !== 'toggles' ? 'dirty'
    : mutation.status === 'pending' ? mutation.phase
      : mutation.saved ? 'refresh-error' : 'save-error';
  const title =
    kind === 'models'
      ? 'Models & Routing'
      : kind === 'providers'
        ? 'Providers'
        : 'Virtual keys';
  const addLabel =
    kind === 'models'
      ? 'Add model'
      : kind === 'providers'
        ? 'Add key'
        : 'Add virtual key';
  // Compiled models come only from the installed catalogue.
  const canAdd = kind !== 'models';
  const headers =
    kind === 'models'
      ? ['Enabled', 'Upstream model', 'Alias', 'Provider', 'Actions']
      : ['Key', 'Allowed models', 'Actions'];
  const hasRows = kind === 'models' ? 0 : vkeys.length;
  return (
    <div className={`page${drafts.size > 0 ? ' models-has-changes' : ''}`} id={`page-${kind}`}>
      <PageHead
        title={title}
        workspaceContext={kind === 'vkeys' ? undefined : 'shared-and-selected'}
        actions={
          <>
            <DocumentationLink slug={kind === 'models' ? (readOnly ? 'models' : 'model-access-and-limits') : kind === 'providers' ? 'provider-credentials' : 'api-keys'}>
              {kind === 'models' ? 'Models guide' : kind === 'providers' ? 'Providers guide' : 'Keys guide'}
            </DocumentationLink>
            <button
              className="btn btn-secondary"
              onClick={refresh}
              disabled={loading || unsaved || (kind === 'models' && mutation?.status === 'pending')}
              title={unsaved ? 'Save or discard your model changes before refreshing.' : undefined}
            >
              Refresh
            </button>
            {canAdd && (
              <button
                className="btn btn-primary"
                disabled={!sessionKey || (kind === 'providers' && inventory.status !== 'success')}
                onClick={() => setDrawer({})}
              >
                + {addLabel}
              </button>
            )}
          </>
        }
      >
        {kind === 'models' ? (
          readOnly ? (
            `${place === null ? 'The models this gateway serves' : `The models ${place}’s keys can call`}. An administrator sets providers and routing.`
          ) : (
            'Find model IDs, check their configuration, and manage how requests are routed.'
          )
        ) : kind === 'providers' ? (
          `The API keys the gateway uses for each upstream provider.${userManagement ? ' Set once for the organization; each workspace can turn a provider off.' : ''}`
        ) : (
          'Keys you hand to clients. Each can be scoped to specific models.'
        )}
        {/* Workspaces hold keys and their limits; what the gateway calls is the same for all of them. */}
        {userManagement && kind === 'models' && !readOnly && ' Shared by every workspace: each can narrow which models its keys call, never add one.'}
      </PageHead>
      <ErrorMessage
        error={drafts.size > 0 && mutation?.source === 'toggles' ? '' : mutation?.status === 'error' ? mutation.error : inventory.error}
        retry={inventory.status === 'error' ? refresh : undefined}
      />
      {(loading || access === null) && !compiledInventory ? (
        <Loading />
      ) : kind === 'models' && compiledInventory ? (
        <>
        {filter.trim().toLowerCase().startsWith(ROUTER_PREFIX) && (
          <div className="explainer" id="routers-note">
            <p>
              <strong>Routers.</strong> {ROUTERS_TEXT}
            </p>
            <p className="explainer-links">
              <DocumentationLink slug="router" anchor="built-in-routers">
                Routers guide
              </DocumentationLink>
            </p>
          </div>
        )}
        <CompiledModels
          readOnly={readOnly}
          filter={filter}
          onFilterChange={(value) => changeQuery('q', value)}
          provider={provider}
          onProviderChange={(value) => changeQuery('provider', value)}
          groups={compiledInventory.groups}
          modelGroupInventory={compiledInventory.modelGroupInventory}
          deployments={compiledInventory.deployments}
          view={compiledInventory.addresses}
          capabilities={compiledInventory.capabilities}
          customModels={compiledInventory.customModels}
          customRoutes={compiledInventory.customRoutes}
          busy={busy}
          drafts={drafts}
          draftsSaved={togglesSaved}
          stageToggle={stageToggle}
          onSaved={refresh}
        />
        </>
      ) : kind === 'providers' ? (
        // Without the bindings, every provider turned off somewhere would read as one no key names.
        compiledInventory !== null && (
          <ProvidersTable
            keys={compiledInventory.keys}
            aliases={aliases}
            busy={busy}
            canAdd={!!sessionKey && inventory.status === 'success'}
            onAdd={(binding) => setDrawer({ binding })}
            onRemove={(binding) => void mutate(client.removeKeyRequest(binding))}
          />
        )
      ) : (
        <div className="card tbl-scroll">
          <table className="tbl">
            <thead>
              <tr>
                {headers.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!hasRows && (
                <tr>
                  <td colSpan={headers.length}>
                    <Empty
                      title={`No ${kind === 'models' ? 'models' : 'virtual keys'} yet`}
                    >
                      {canAdd && `Click “${addLabel}” to get started.`}
                    </Empty>
                  </td>
                </tr>
              )}
              {kind === 'vkeys' &&
                vkeys.map((key) => (
                  <tr key={key.keyId}>
                    <td>
                      <span className="tag">{key.preview}</span>
                      {key.legacy && <span className="tag">legacy</span>}
                    </td>
                    <td>{key.allowedModels.join(', ') || 'all models'}</td>
                    <td className="actions">
                      <button
                        className="remove-btn"
                        disabled={busy}
                        onClick={() =>
                          void mutate(client.removeVirtualKeyRequest(key.keyId))
                        }
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      {kind === 'models' && drafts.size > 0 && (
        <ModelToggleSaveBar
          count={drafts.size}
          changes={compiledInventory ? modelToggleSummary(drafts, compiledInventory) : []}
          phase={savePhase}
          error={mutation?.source === 'toggles' && mutation.status === 'error' ? mutation.error : ''}
          onSave={saveToggles}
          onDiscard={discardToggles}
          onRefresh={refresh}
        />
      )}
      {minted && (
        <div className="reveal" role="status">
          <strong>Virtual key created — copy it now</strong>
          <div className="mono wrap-anywhere">
            {minted.token}
          </div>
          <p>{minted.shownOnce}</p>
          <p className="mono">id {minted.keyId}</p>
          <button
            className="btn btn-ghost"
            onClick={() => void navigator.clipboard?.writeText(minted.token)}
          >
            Copy
          </button>
          <button className="btn btn-ghost" onClick={() => setMinted(null)}>
            Done
          </button>
        </div>
      )}
      {drawer !== null && kind !== 'models' && (
        <MutationDrawer
          kind={kind}
          keys={keys}
          initialBinding={drawer.binding}
          onClose={() => setDrawer(null)}
          onSuccess={(value) => {
            setDrawer(null);
            // The drawer saved this browser's label with the key: the table shows it from now on.
            if (kind === 'providers') setAliases(readPreference('tokedex-key-aliases', {}));
            refresh();
            if (kind === 'providers') void um?.catalogue(true).catch(() => undefined);
            if (value) setMinted(value);
          }}
        />
      )}
    </div>
  );
}

function MutationDrawer({
  kind,
  keys,
  initialBinding,
  onClose,
  onSuccess,
}: {
  kind: Exclude<ManagementKind, 'models'>;
  keys: readonly client.KeyView[];
  /** The binding chosen when it opens; otherwise the first with no key. */
  initialBinding?: string | undefined;
  onClose: () => void;
  onSuccess: (value?: client.MintedVirtualKey) => void;
}) {
  const { request } = useGateway();
  const um = useUserManagement();
  const choices = keys.filter((key) => key.fieldOnly !== true);
  const [binding, setBinding] = useState(initialBinding ?? choices.find((key) => key.source === 'unset')?.name ?? choices[0]?.name ?? '');
  const selected = keys.find((key) => key.name === binding);
  const [methodId, setMethodId] = useState<string>();
  const methods = selected?.configuration ?? [];
  const configured = (choice: client.ProviderConfigurationMethod) => choice.fields.every((field) => !field.required || field.configured);
  const method = methods.find(({ id }) => id === methodId)
    ?? methods.find((choice) => choice.binding === binding && configured(choice))
    ?? methods.find(configured)
    ?? methods[0];
  const settingValue = (name: string) => keys.find((key) => key.name === name)?.setting?.value ?? '';
  const [submission, setSubmission] = useState<Mutation>({ status: 'idle' });
  const error = submission.status === 'error' ? submission.error : '';
  const busy = submission.status === 'pending';
  const submitting = useRef<AbortController | null>(null);
  useEffect(() => {
    setSubmission({ status: 'idle' });
    return () => {
      submitting.current?.abort();
      submitting.current = null;
    };
  }, [request, kind]);
  function close() {
    // This only relinquishes UI ownership; an accepted write may still complete.
    submitting.current?.abort();
    submitting.current = null;
    onClose();
  }
  const errorRef = useRef<HTMLDivElement>(null);
  const editing = initialBinding !== undefined && keys.find((key) => key.name === initialBinding)?.configuration?.some(
    ({ fields }) => fields.some((field) => field.configured));
  const title = kind === 'providers' ? (editing ? 'Edit provider key' : 'Add provider key') : 'Create virtual key';
  const submitLabel = kind === 'providers' ? 'Save key' : title;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const abort = new AbortController();
    submitting.current = abort;
    setSubmission({ status: 'pending' });
    const form = new FormData(event.currentTarget);
    const value = (name: string) => String(form.get(name) ?? '');
    const keyName = binding || value('name').trim();
    try {
      let spec: client.RequestSpec;
      if (kind === 'vkeys') {
        spec = client.addVirtualKeyRequest({ allowedModels: value('models').split(',').map((m) => m.trim()).filter(Boolean) });
      } else if (method === undefined) {
        spec = client.setKeyRequest(keyName, value('value'));
      } else {
        const settings: Record<string, string> = {};
        const credentials: Record<string, string> = {};
        for (const field of method.fields) {
          const submitted = value(field.name);
          if (field.kind === 'setting') {
            if (submitted.trim() !== settingValue(field.name)) settings[field.name] = submitted.trim();
          } else if (submitted.trim() !== '') {
            // A pasted service-account file usually ends in a newline; the gateway takes one JSON object with none around it.
            credentials[field.name] = field.kind === 'secret-json' ? submitted.trim() : submitted;
          }
        }
        spec = client.setProviderConfigurationRequest(method, settings, credentials);
      }
      const result = await runChange(um, () => request(spec, abort.signal));
      abort.signal.throwIfAborted();
      if (kind === 'providers') {
        const aliases = readPreference<Record<string, string>>(
          'tokedex-key-aliases',
          {},
        );
        aliases[keyName] = value('alias').trim();
        writePreference('tokedex-key-aliases', aliases);
      }
      onSuccess(
        kind === 'vkeys' ? client.parseMintedVirtualKey(result) : undefined,
      );
    } catch (e) {
      if (!abort.signal.aborted) {
        setSubmission({
          status: 'error',
          error: e instanceof Error ? e.message : String(e),
        });
        requestAnimationFrame(() => {
          if (!abort.signal.aborted) errorRef.current?.focus();
        });
      }
    } finally {
      if (submitting.current === abort) submitting.current = null;
    }
  }
  return (
    <Drawer
      title={title}
      subtitle={
        kind === 'providers'
          ? 'Credentials are stored encrypted and hidden after saving.'
          : 'Hand this to a client. Scope to specific models if you like.'
      }
      onClose={close}
      footer={
        <>
          <button className="btn btn-ghost" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            form="mutation-form"
            disabled={busy}
            type="submit"
          >
            {busy ? 'Saving…' : submitLabel}
          </button>
        </>
      }
    >
      <form
        id="mutation-form"
        onSubmit={(event) => void submit(event)}
        onChange={() => {
          if (submission.status === 'error') setSubmission({ status: 'idle' });
        }}
        className="drawer-form"
      >
        <div
          ref={errorRef}
          tabIndex={-1}
          hidden={!error}
          className="drawer-form-error"
          role="alert"
        >
          <strong>{title} couldn’t be completed</strong>
          {error}
        </div>
        <fieldset disabled={busy} className="contents">
          {kind === 'providers' && (
            <>
              <Field label="Provider">
                <select
                  className="input"
                  name="binding"
                  aria-label="Provider"
                  value={binding}
                  onChange={(event) => { setBinding(event.target.value); setMethodId(undefined); }}
                >
                  {choices.map((key) => (
                    <option key={key.name} value={key.name}>
                      {providerName(key)}
                      {choices.some((other) => other.name !== key.name && providerName(other) === providerName(key)) && ` · ${key.name}`}
                    </option>
                  ))}
                  <option value="">Custom key…</option>
                </select>
              </Field>
              {selected ? (
                <div className="credential-binding">
                  {selected.providers.length ? (
                    <p>This key will be used by {providerName(selected)}’s models.</p>
                  ) : (
                    <p>Use this credential name in your custom model configuration.</p>
                  )}
                  {method === undefined && <code>{selected.name}</code>}
                  {selected.providerInfo.map((provider) => provider.apiKeyUrl !== null && (
                    <a className="doc-link action-link" key={provider.id} href={provider.apiKeyUrl} target="_blank" rel="noopener">Get {provider.displayName} API key <Icon name="external" className="action-icon" /></a>
                  ))}
                </div>
              ) : (
                <Field label="Env-var name" hint="Use the exact credential name referenced by your custom model. A new name alone does not associate a key with a provider.">
                  <input className="input mono" name="name" required placeholder="e.g. AA_OPERATOR_KEY_MY_MODEL" />
                </Field>
              )}
              {method === undefined && selected?.source === 'environment' && (
                <p className="credential-notice">This provider uses an environment key. Saving here overrides it. Remove the stored key to use the environment key again.</p>
              )}
              {method === undefined && selected?.source === 'store' && (
                <p className="credential-notice">Your current stored key will be replaced when you save.</p>
              )}
              {selected && selected.providers.length > 1 && (
                <p className="credential-notice">This key is shared by {providerName(selected)}. Saving it changes the key for all these providers.</p>
              )}
              {method === undefined ? <Field label="API key">
                <input
                  key={binding}
                  className="input mono"
                  name="value"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  placeholder="Paste your API key"
                />
              </Field> : (
                <>
                  {methods.length > 1 && (
                    <Field label="Configuration method">
                      <select className="input" value={method.id} onChange={(event) => setMethodId(event.target.value)}>
                        {methods.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
                      </select>
                    </Field>
                  )}
                  {method.fields.map((field) => {
                    const setting = field.kind === 'setting';
                    const needsValue = field.required && (setting || !field.configured);
                    const hint = `${field.name} · ${setting || !field.configured ? (field.required ? 'Required' : 'Optional') : 'Configured. Leave blank to keep it.'}`;
                    const props = { name: field.name, className: 'input mono', required: needsValue, spellCheck: false, autoComplete: 'off', 'aria-label': field.label };
                    return (
                      <Field key={`${method.id}:${field.name}`} label={field.label} hint={hint}>
                        {field.kind === 'secret-json'
                          ? <textarea {...props} rows={3} />
                          : <input {...props} type={setting ? 'text' : 'password'} defaultValue={setting ? settingValue(field.name) : ''} />}
                      </Field>
                    );
                  })}
                </>
              )}
              <details className="credential-advanced">
                <summary>Advanced settings</summary>
                <Field label="Alias" hint="Optional display label. Stored in this browser only.">
                  <input key={binding} className="input" name="alias" defaultValue={readPreference<Record<string, string>>('tokedex-key-aliases', {})[binding] ?? ''} />
                </Field>
              </details>
            </>
          )}
          {kind === 'vkeys' && (
            <>
              <Field
                label="Allowed models"
                hint="Restrict this key to specific public model names."
              >
                <input
                  className="input mono"
                  name="models"
                  placeholder="comma-separated (blank = all)"
                />
              </Field>
              <p>
                The gateway generates the key and shows it once. It cannot be
                retrieved again.
              </p>
            </>
          )}
        </fieldset>
      </form>
    </Drawer>
  );
}
