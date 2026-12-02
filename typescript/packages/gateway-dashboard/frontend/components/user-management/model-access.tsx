// Which workspaces may call each model, and use each provider, as the Models
// and Providers pages show and change it: every model and provider is in
// every workspace until an org administrator restricts it to some.
// `useModelsAvailability` reads what the selected workspace's keys can call
// and which models are restricted; `useProvidersAccess` reads which providers
// are; `WorkspaceAccessDrawer` changes one model's or provider's workspaces
// through the review every narrowing goes through.

import { useMemo, useState, type ReactElement } from 'react';
import {
  ALL_WORKSPACES,
  accessSubjectWords,
  accessText,
  parseModelAccess,
  parseProviderAccess,
  parseWorkspaceAvailability,
  putAccessRequest,
  workspacesRequests,
  type AccessSubject,
  type AccessWorkspaceView,
  type ModelAvailabilityStatus,
  type ModelPriceView,
  type ProviderAvailabilityView,
} from '../../../src/user-management/workspaces.js';
import { valueReadFor } from '../../../src/user-management/shared.js';
import { modelStatusIn } from '../models-inventory.js';
import { Drawer, ErrorMessage } from '../common.js';
import { useUserManagement } from './features.js';
import { useLoaded } from './use-loaded.js';
import { accessDrawerStart, accessDrawerTarget, accessManager, tickedWorkspaces, type AccessMode } from './workspace-access.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { displayName } from './workspaces/data.js';
import { ReviewFlow } from './workspaces/review.js';

/** What the Models page shows of each model's availability; null outside the session shell. */
export interface ModelsAvailability {
  /** The selected workspace's name, or null with every workspace selected. */
  readonly place: string | null;
  /** Why the selected workspace's keys can or cannot call it; undefined until read, or with every workspace selected. */
  statusOf(modelId: string): ModelAvailabilityStatus | undefined;
  /** The providers serving it, as the gateway reports them for the selected workspace; none until read, or with every workspace selected. */
  providersOf(modelId: string): readonly string[];
  /** The selected workspace's providers, which name each of `providersOf`'s ids. */
  readonly providers: readonly ProviderAvailabilityView[];
  /** What it costs on each deployment the selected workspace's keys can reach, while they can call it; undefined otherwise. */
  pricesOf(modelId: string): readonly ModelPriceView[] | undefined;
  /** The custom models the gateway serves, by id, as the selected workspace's availability names them; none until read. */
  readonly customModelIds: readonly string[];
  /** Its workspace access in words, for an org administrator. */
  accessOf(modelId: string): { readonly text: string; readonly detail: string | null } | undefined;
  /** Whether the organisation restricts it to some workspaces. */
  restricted(modelId: string): boolean;
  /** Opens its drawer; only for an org administrator. */
  readonly manage: ((modelId: string) => void) | undefined;
  /** Whether the selected workspace's availability is read: until then its filters count nothing. */
  readonly loaded: boolean;
  /**
   * Whether the reply shown is the selected workspace's, read now: not while
   * it is read again, nor once that read has failed, when an earlier reply
   * may still be on screen. A model is offered in the Playground only then.
   */
  readonly current: boolean;
  /** Why the selected workspace's availability could not be read, with its retry. */
  readonly error: string;
  reload(): void;
}

/** The selected workspace's availability on the Models page, and its access drawer; nothing on a gateway without user management. */
export function useModelsAvailability(): { readonly availability: ModelsAvailability | null; readonly drawer: ReactElement | null } {
  const um = useUserManagement();
  const scope = useWorkspaceScope();
  const [managing, setManaging] = useState<string | null>(null);
  const workspaceId = scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? null : scope.id;
  const spec = workspaceId === null ? null : workspacesRequests.availability(workspaceId);
  const status = useLoaded(spec, parseWorkspaceAvailability);
  // Another workspace's reply stays until this one's lands; it is not shown as this one's.
  const read = valueReadFor(spec, status);
  const orgAdmin = scope?.orgAdmin === true;
  const access = useLoaded(orgAdmin || um?.canInstallWide('workspaces.read') === true ? workspacesRequests.modelAccess() : null, parseModelAccess);
  const models = useMemo(() => new Map((read?.models ?? []).map((model) => [model.id, model])), [read]);
  const accesses = useMemo(() => new Map((access.value ?? []).map((entry) => [entry.modelId, entry])), [access.value]);
  const listed = useMemo(() => scope?.data.workspaces?.map((workspace) => workspace.id) ?? null, [scope?.data.workspaces]);
  const manage = accessManager(um?.me ?? null, setManaging);
  const availability = useMemo<ModelsAvailability | null>(() => {
    if (scope === null || scope.id === null) return null;
    return {
      place: workspaceId === null ? null : scope.name,
      statusOf: (modelId) => modelStatusIn(workspaceId, models.get(modelId)?.status, accesses.get(modelId)),
      providersOf: (modelId) => models.get(modelId)?.providers ?? [],
      providers: read?.providers ?? [],
      pricesOf: (modelId) => models.get(modelId)?.prices,
      customModelIds: (read?.models ?? []).filter((model) => model.kind === 'custom').map((model) => model.id),
      accessOf: (modelId) => (access.value === null ? undefined : accessText(accesses.get(modelId), listed)),
      restricted: (modelId) => accesses.has(modelId),
      manage,
      loaded: workspaceId === null || read !== null,
      current: workspaceId === null || (read !== null && !status.loading && !status.failed),
      error: status.error,
      reload: status.reload,
    };
  }, [scope, workspaceId, models, read, accesses, access.value, listed, manage, status.error, status.reload, status.loading, status.failed]);
  const drawer =
    managing === null || scope === null ? null : (
      <WorkspaceAccessDrawer
        subject={{ kind: 'model', id: managing, label: managing }}
        current={accesses.get(managing)}
        onClose={() => setManaging(null)}
        onSaved={() => {
          setManaging(null);
          access.reload();
          status.reload();
        }}
      />
    );
  return { availability, drawer };
}

/** What the Providers page shows of each provider's workspace access; null for a reader who may not list it. */
export interface ProvidersAccess {
  /** Its workspace access in words; undefined until read. */
  accessOf(providerId: string): { readonly text: string; readonly detail: string | null } | undefined;
  /** The providers turned off in some workspace. */
  readonly restricted: readonly string[];
  /** Whether the first access read still has to land. */
  readonly pending: boolean;
  /** Why the list could not be read, with its retry. */
  readonly error: string;
  reload(): void;
  /** Opens its drawer; only for whoever manages workspaces. */
  readonly manage: ((provider: { readonly id: string; readonly label: string }) => void) | undefined;
}

/**
 * Which workspaces each provider is on in, for an org administrator or an
 * install-wide reader of workspaces, and its access drawer; nothing on a
 * gateway without user management. `onSaved` runs once a change applies, for
 * whatever else on the page the change moves.
 */
export function useProvidersAccess(onSaved?: () => void): { readonly access: ProvidersAccess | null; readonly drawer: ReactElement | null } {
  const um = useUserManagement();
  const scope = useWorkspaceScope();
  const [managing, setManaging] = useState<{ readonly id: string; readonly label: string } | null>(null);
  const readable = um !== null && (um.principal.kind === 'master' || scope?.orgAdmin === true || um.canInstallWide('workspaces.read'));
  const loaded = useLoaded(readable ? workspacesRequests.providerAccess() : null, parseProviderAccess);
  const accesses = useMemo(() => new Map((loaded.value ?? []).map((entry) => [entry.providerId, entry])), [loaded.value]);
  const listed = useMemo(() => scope?.data.workspaces?.map((workspace) => workspace.id) ?? null, [scope?.data.workspaces]);
  const manage = accessManager(um?.me ?? null, setManaging);
  const { value, error, reload } = loaded;
  const access = useMemo<ProvidersAccess | null>(() => {
    if (!readable) return null;
    return {
      accessOf: (providerId) => (value === null ? undefined : accessText(accesses.get(providerId), listed)),
      restricted: [...accesses.keys()],
      pending: value === null && error === '',
      error,
      reload,
      manage,
    };
  }, [readable, value, accesses, listed, error, reload, manage]);
  const drawer =
    managing === null || scope === null ? null : (
      <WorkspaceAccessDrawer
        subject={{ kind: 'provider', ...managing }}
        current={accesses.get(managing.id)}
        onClose={() => setManaging(null)}
        onSaved={() => {
          setManaging(null);
          reload();
          onSaved?.();
        }}
      />
    );
  return { access, drawer };
}

/**
 * One model's or provider's workspaces: All workspaces, including ones
 * created later, or the workspaces ticked, where a new workspace starts
 * without it. Saving runs the review: keys that lose a model are named
 * before it applies.
 */
export function WorkspaceAccessDrawer({ subject, current, onClose, onSaved }: {
  subject: AccessSubject;
  current: { readonly workspaces: readonly AccessWorkspaceView[] } | undefined;
  onClose: () => void;
  onSaved: () => void;
}) {
  const scope = useWorkspaceScope();
  const workspaces = scope?.data.workspaces ?? [];
  const [start] = useState(() => accessDrawerStart(current, workspaces));
  const [mode, setMode] = useState<AccessMode>(start.mode);
  const [chosen, setChosen] = useState(start.chosen);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const target = accessDrawerTarget(mode, chosen);
  const words = scope?.data.words ?? { limits: 'policy', Limits: 'Policy', org: 'Organization' };
  const said = accessSubjectWords(subject);
  return (
    <Drawer
      title={subject.label}
      subtitle={said.subtitle}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => setSaving(true)}>
            Save
          </button>
        </>
      }
    >
      <div className="stack">
        <fieldset className="choice-cards">
          <legend className="sr-only">Workspace access</legend>
          <label className="choice-card">
            <input type="radio" name={`${subject.kind}-access`} checked={mode === 'all'} onChange={() => setMode('all')} />
            <span>
              <strong>All workspaces</strong>
              <span className="muted"> Every workspace, including ones created later.</span>
            </span>
          </label>
          <label className="choice-card">
            <input type="radio" name={`${subject.kind}-access`} checked={mode === 'selected'} onChange={() => setMode('selected')} />
            <span>
              <strong>Selected workspaces</strong>
              <span className="muted"> Only the workspaces you tick. New workspaces start without it.</span>
            </span>
          </label>
        </fieldset>
        {mode === 'selected' && (
          <fieldset className="stack-tight">
            <legend className="field-label">{said.legend}</legend>
            {workspaces.map((workspace) => (
              <label key={workspace.id} className="check-label">
                <input
                  type="checkbox"
                  checked={chosen.has(workspace.id)}
                  onChange={(event) => setChosen(tickedWorkspaces(chosen, workspace.id, event.target.checked))}
                />
                {scope === null ? workspace.name : displayName(workspace, scope.data.flags)}
              </label>
            ))}
          </fieldset>
        )}
        <p className="notice">{said.notice}</p>
        <ErrorMessage error={error} />
      </div>
      {saving && (
        <ReviewFlow
          change={{
            title: said.title,
            applyLabel: 'Save access',
            preview: (review) => putAccessRequest(subject, target, review, true),
            apply: (review) => putAccessRequest(subject, target, review),
          }}
          words={words}
          onApplied={onSaved}
          onClose={(failure) => {
            setSaving(false);
            if (failure !== undefined) setError(failure);
          }}
        />
      )}
    </Drawer>
  );
}
