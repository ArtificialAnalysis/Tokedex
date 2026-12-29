// The pages that follow the workspace selector and the Organization's
// Workspaces page. Each shows the workspace chosen at the top of the sidebar,
// or every workspace when All workspaces is chosen (an org administrator's
// view), from the workspace screens' own parts (`workspaces/`).
//
//   /api-keys/    its API keys and admin keys; all: every key, by workspace
//   /settings/    its name, what its keys are held to (for whoever cannot
//                 change it), model access, budget, policies,
//                 identity-provider groups, pause and archive; all: the
//                 organisation's policies and policy file
//   /workspaces/  every workspace; opening one selects it

import { useEffect, useState, type ReactNode } from 'react';
import { controlRequests, parseKeyList, valueReadFor } from '../../../src/user-management/shared.js';
import type { MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { ALL_WORKSPACES, readsWholeWorkspace, type WorkspaceView } from '../../../src/user-management/workspaces.js';
import { ErrorMessage, Loading, PageHead } from '../common.js';
import { Playground } from '../playground.js';
import { DocumentationLink } from '../documentation-link.js';
import { Icon } from '../nav-icon.js';
import { useRequiredUserManagement } from './features.js';
import { QueryTabs, UserManagementPage, useQueryState } from './page.js';
import { ScopeBanner, ScopeFallback, ScopeGuard, scopeStateOf } from './scope-guard.js';
import { SecretRevealModal } from './secret-reveal-modal.js';
import { ReadBoundary, useLoaded } from './use-loaded.js';
import { useWorkspaceScope, type WorkspaceScope } from './workspace-scope.js';
import { AdminKeys, PolicyFile } from './workspaces/automation.js';
import { workspaceNameOf } from './workspaces/data.js';
import { FirstKeyHero, WorkspaceKeys } from './workspaces/keys.js';
import { ModelAccessCard } from './workspaces/model-access-card.js';
import { NewWorkspaceDrawer } from './workspaces/new-workspace.js';
import { OrgOverview } from './workspaces/overview.js';
import { OrgPolicy, WorkspacePolicy } from './workspaces/policy.js';

/** The selector's choice once there is one: a workspace that has been read, or every workspace. */
export type ChosenScope = WorkspaceScope & ({ readonly all: true; readonly workspace: null } | { readonly all: false; readonly workspace: WorkspaceView });

/**
 * A page that shows the selected workspace: its head, then the page itself
 * once the workspace is read. Until then, or when there is none to show, it
 * says why (`ScopeFallback`), and a paused or archived one says so above the
 * page.
 */
function ScopedPage({ id, title, guide, intro, children }: { id: string; title: string; guide?: ReactNode; intro: (scope: ChosenScope) => ReactNode; children: (scope: ChosenScope) => ReactNode }) {
  const scope = useWorkspaceScope();
  const state = scope === null ? null : scopeStateOf(scope);
  const chosen = state !== null && (state.kind === 'all' || state.kind === 'workspace') ? (scope as ChosenScope) : null;
  return (
    <UserManagementPage id={id} title={title}>
      <div id={`page-${id}`} className="page">
        <PageHead title={title} actions={guide}>
          {chosen === null ? null : intro(chosen)}
        </PageHead>
        {chosen === null ? (
          <ScopeFallback scope={scope} state={state ?? { kind: 'loading' }} />
        ) : (
          <>
            <ScopeBanner settings={id === 'settings'} />
            {children(chosen)}
          </>
        )}
      </div>
    </UserManagementPage>
  );
}

// ── API keys ─────────────────────────────────────────────────────────────────

export function ApiKeysPage() {
  return (
    <ScopedPage
      id="api-keys"
      title="API keys"
      guide={<DocumentationLink slug="api-keys">API keys guide</DocumentationLink>}
      intro={(scope) => (scope.all ? 'Every API key, in every workspace, and the admin keys scripts manage the gateway with. Each is shown once, when it is created.' : `Keys for apps, scripts and coding tools to call models in ${scope.name}, and admin keys for scripts that manage it. Each is shown once, when it is created.`)}
    >
      {(scope) => <ApiKeys scope={scope} />}
    </ScopedPage>
  );
}

function ApiKeys({ scope }: { scope: ChosenScope }) {
  const um = useRequiredUserManagement();
  const workspace = scope.workspace;
  // A developer reads their own keys there; everyone else, a viewer too, the workspace's.
  const mine = workspace !== null && workspace.detail !== null && !readsWholeWorkspace(scope.data.disclosure, workspace.detail.access);
  const spec = workspace?.status === 'active' ? controlRequests.keys('inference', { workspaceId: workspace.id, limit: 1, ...(mine ? { owner: 'self' } : {}) }) : null;
  const keys = useLoaded(spec, (json) => parseKeyList(json).data.length);
  const [revision, setRevision] = useState(0);
  const keyCount = valueReadFor(spec, keys);
  const firstKey = keyCount === 0 ? workspace : null;
  const decidingFirstKey = spec !== null && keyCount === null && keys.error === '';
  const tabs = [
    ...(um.can('inference_keys.read')
      ? [
          {
            id: 'api',
            label: 'API keys',
            content: () => decidingFirstKey ? <Loading /> : (
              <>
                {firstKey !== null && (
                  <FirstKeyHero
                    workspaceId={firstKey.id}
                    onMinted={() => {
                      keys.reload();
                      setRevision((value) => value + 1);
                    }}
                  />
                )}
                {/* In the Default workspace it lists the configuration's virtual keys too. */}
                <WorkspaceKeys key={`${scope.id}-${revision}`} data={scope.data} workspace={workspace} mine={mine} firstKeyAbove={firstKey !== null} onKeysChanged={keys.reload} />
              </>
            ),
          },
        ]
      : []),
    ...(um.can('management_keys.read') ? [{ id: 'admin', label: 'Admin keys', content: () => <AdminKeys key={scope.id} data={scope.data} workspace={workspace} /> }] : []),
  ];
  return <QueryTabs tabs={tabs} />;
}

// ── Settings ─────────────────────────────────────────────────────────────────

export function SettingsPage() {
  return (
    <ScopedPage
      id="settings"
      title="Settings"
      guide={<DocumentationLink slug="people-and-workspaces">Workspaces guide</DocumentationLink>}
      intro={(chosen) =>
        chosen.all
          ? chosen.data.disclosure.soloWords
            ? 'What every key may do and spend, whichever workspace it is in.'
            : 'Guardrails every workspace starts from. A workspace can tighten them, never loosen them.'
          : `${chosen.workspace.isDefault ? 'The workspace every install has. ' : chosen.workspace.purpose === null ? '' : `${chosen.workspace.purpose.charAt(0).toUpperCase()}${chosen.workspace.purpose.slice(1)} workspace. `}These settings apply to ${chosen.name} only.`
      }
    >
      {(chosen) => {
        const changed = () => {
          chosen.detail.reload();
          chosen.data.reload();
        };
        return chosen.all ? (
          <div className="stack">
            <OrgPolicy data={chosen.data} onChanged={chosen.data.reload} />
            {chosen.data.disclosure.policies && <PolicyFile data={chosen.data} />}
          </div>
        ) : (
          <WorkspacePolicy
            // Another workspace is another form. Within one, each card keeps its unsaved edits while any card is saved (`useDraft`).
            key={chosen.workspace.id}
            data={chosen.data}
            workspace={chosen.workspace}
            modelAccess={<ModelAccessCard data={chosen.data} workspace={chosen.workspace} place={chosen.name} onChanged={changed} />}
            onChanged={changed}
          />
        );
      }}
    </ScopedPage>
  );
}

// ── Playground ───────────────────────────────────────────────────────────────

/**
 * The Playground calls models with a key made in one workspace, held to what
 * it allows and charged there; with every workspace selected, it asks which.
 * A workspace the address names that is gone offers the Default one instead,
 * and someone who works in no workspace calls models with a key they paste.
 */
export function PlaygroundPage() {
  const scope = useWorkspaceScope();
  if (scope === null || !scope.all) {
    return (
      <ScopeGuard id="playground" title="Playground" withoutWorkspace>
        <Playground />
      </ScopeGuard>
    );
  }
  const workspaces = scope.data.workspaces ?? [];
  return (
    <div id="page-playground" className="page">
      <PageHead title="Playground">Its key is made in a workspace, calls only what that workspace allows, and its spend counts there.</PageHead>
      <section className="card card-body stack-tight" aria-label="Choose a workspace">
        <h3 className="section-title">Choose a workspace to call models from</h3>
        <span className="row">
          {workspaces.map((workspace) => (
            <button key={workspace.id} type="button" className="btn btn-secondary" onClick={() => scope.select(workspace.id)}>
              {workspaceNameOf(scope.data, workspace.id)}
            </button>
          ))}
        </span>
      </section>
    </div>
  );
}

// ── Workspaces (Organization) ────────────────────────────────────────────────

/**
 * Every workspace, open or archived; opening one selects it, and opens its
 * Settings. "New workspace" is here, and the selector's own leads here with
 * `?new=1`.
 */
export function WorkspacesPage() {
  return (
    <UserManagementPage id="workspaces" title="Workspaces">
      <Workspaces />
    </UserManagementPage>
  );
}

function Workspaces() {
  const um = useRequiredUserManagement();
  const scope = useWorkspaceScope();
  const query = useQueryState();
  const [adding, setAdding] = useState(false);
  // A new workspace's first key, shown once here before the workspace's API keys open.
  const [revealed, setRevealed] = useState<(MintedKeyView & { readonly token: string; readonly workspaceId: string }) | null>(null);
  const asked = query.get('new') === '1';
  const manage = um.can('workspaces.manage');
  useEffect(() => {
    if (asked && manage) setAdding(true);
  }, [asked, manage]);
  if (scope === null) return <p className="notice">Loading…</p>;
  const { data } = scope;
  const open = (workspaceId: string) => scope.select(workspaceId, '/settings/');
  return (
    <div id="page-workspaces" className="page">
      <PageHead
        title="Workspaces"
        workspaceContext={{ id: ALL_WORKSPACES }}
        actions={
          <>
            <DocumentationLink slug="people-and-workspaces">Workspaces guide</DocumentationLink>
            {manage && (
              <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
                <Icon name="plus" />
                New workspace
              </button>
            )}
          </>
        }
      >
        {data.disclosure.soloWords
          ? 'Each workspace has its own keys, budget and limits. Pick one at the top of the sidebar to work inside it.'
          : 'Each workspace has its own people, keys, budget and policy. Pick one at the top of the sidebar to work inside it; providers, models and prices are shared by all of them.'}
      </PageHead>
      <ErrorMessage error={data.error} retry={data.reload} />
      <ReadBoundary>
        <OrgOverview data={data} onOpen={open} />
      </ReadBoundary>
      {adding && (
        <NewWorkspaceDrawer
          onClose={() => {
            setAdding(false);
            if (asked) query.set({ new: '' });
          }}
          onCreated={(created, minted) => {
            setAdding(false);
            data.reload();
            // Leaving the page would take the secret with it: its API keys open once it is saved.
            if (minted !== null && minted.token !== null) setRevealed({ ...minted, token: minted.token, workspaceId: created.id });
            else scope.select(created.id, '/api-keys/');
          }}
        />
      )}
      {revealed !== null && (
        <SecretRevealModal
          minted={revealed}
          onDone={() => {
            setRevealed(null);
            scope.select(revealed.workspaceId, '/api-keys/');
          }}
        />
      )}
    </div>
  );
}
