// A person's budgets in their drawer on Members: what caps everything they
// spend through their own keys, across every workspace and in the workspace
// the sidebar has chosen, each set, changed or removed where this reader may
// (an org Owner or Admin anywhere, a workspace's admin in that workspace).

import { useState } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import {
  budgetAdjective,
  controlRequests,
  formatUsd,
  freeBudgetWindows,
  keyBudgetText,
  keyBudgetWindowHint,
  parseBudgetList,
  personBudgetPlaces,
  personBudgetRemoveText,
  personBudgets,
  personBudgetsIntro,
  personBudgetTarget,
  type PersonBudgetPlace,
} from '../../../src/user-management/shared.js';
import type { BudgetView, BudgetWindow, UserView } from '../../../src/user-management/shared-dto.js';
import { ErrorMessage } from '../common.js';
import { useGateway } from '../gateway.js';
import { AddBudgetForm, BudgetLimitControls } from './budget-controls.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { useRequiredUserManagement } from './features.js';
import { useAction, useLoaded } from './use-loaded.js';
import { useWorkspaceScope } from './workspace-scope.js';

/** Where this reader is shown a person's budgets; none, and the drawer offers no tab. */
export function usePersonBudgetPlaces(person: Pick<UserView, 'id' | 'assignments'> | null): readonly PersonBudgetPlace[] {
  const um = useRequiredUserManagement();
  const scope = useWorkspaceScope();
  const chosen = scope === null || scope.all ? null : scope.id;
  return person === null ? [] : personBudgetPlaces(um.me, person, chosen, scope?.name ?? 'this workspace');
}

/**
 * The Budget tab. One read of the person's budgets serves every place, and
 * each write reads it again, refused or not, since a refusal may mean someone
 * else changed them.
 */
export function PersonBudgets({ user }: { user: Pick<UserView, 'id' | 'displayName' | 'status' | 'assignments'> }) {
  const places = usePersonBudgetPlaces(user);
  const [revision, setRevision] = useState(0);
  const loaded = useLoaded(controlRequests.budgets({ kind: 'user', id: user.id }), parseBudgetList, `${user.id}#${revision}`);
  return (
    <div className="stack">
      {loaded.error ? (
        <ErrorMessage error={loaded.error} retry={loaded.reload} />
      ) : loaded.value === null ? (
        <p className="notice">Loading their budgets…</p>
      ) : (
        places.map((place) => (
          <PlaceBudgets key={place.workspaceId ?? 'org'} user={user} place={place} budgets={personBudgets(loaded.value ?? [], user.id, place.workspaceId)} onChanged={() => setRevision((value) => value + 1)} />
        ))
      )}
    </div>
  );
}

/**
 * A person's budgets in one place, with their writes where the reader may
 * make them. A new one is offered only where the gateway takes one: not for
 * someone offboarded, nor in an archived workspace.
 */
function PlaceBudgets({ user, place, budgets, onChanged }: { user: Pick<UserView, 'id' | 'displayName' | 'status'>; place: PersonBudgetPlace; budgets: readonly BudgetView[]; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const scope = useWorkspaceScope();
  const archived = place.workspaceId !== null && scope?.workspace?.id === place.workspaceId && scope.workspace.status === 'archived';
  const addable = place.writable && user.status !== 'deprovisioned' && !archived;
  const action = useAction();
  const [removing, setRemoving] = useState<BudgetView | null>(null);
  /** One write, after which the budgets read again; true when it went through. */
  async function write(spec: RequestSpec): Promise<boolean> {
    const done = await action.run(() => request(spec));
    onChanged();
    return done;
  }
  return (
    <section className="stack-tight" aria-label={place.heading}>
      <h4 className="section-title">{place.heading}</h4>
      <span className="field-hint">{personBudgetsIntro(place)}</span>
      {budgets.length === 0 && !addable && <p className="notice">No budget.</p>}
      {budgets.map((budget) => (
        <PersonBudgetRow key={budget.id} budget={budget} writable={place.writable} pending={action.pending} write={write} onRemove={() => setRemoving(budget)} />
      ))}
      {addable && <AddPersonBudget userId={user.id} workspaceId={place.workspaceId} free={freeBudgetWindows(budgets)} pending={action.pending} write={write} />}
      <ErrorMessage error={action.error} />
      {removing !== null && removing.limit !== null && (
        <ConfirmDialog
          title={`Remove ${user.displayName}'s ${formatUsd(removing.limit.amount)} ${budgetAdjective(removing.window)} budget?`}
          body={
            <>
              <p>{personBudgetRemoveText(removing)}</p>
              <CopyAsCurl spec={controlRequests.deleteBudget(removing.id)} />
            </>
          }
          confirmLabel="Remove budget"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            // A refusal keeps the dialog open with its reason.
            try {
              await um.withStepUp(() => request(controlRequests.deleteBudget(removing.id)));
            } finally {
              onChanged();
            }
          }}
        />
      )}
    </section>
  );
}

/** One of the person's budgets: what it is and where it stands, and its change and removal. */
function PersonBudgetRow({ budget, writable, pending, write, onRemove }: { budget: BudgetView; writable: boolean; pending: boolean; write: (spec: RequestSpec) => Promise<boolean>; onRemove: () => void }) {
  const state = budget.progress?.state ?? 'ok';
  const summary = (
    <div className="row-between">
      <span>{budget.limit === null ? `${keyBudgetText(budget)}. Its amount is hidden from you.` : keyBudgetText(budget)}</span>
      {state !== 'ok' && <span className={`chip ${state === 'exceeded' ? 'chip-err' : 'chip-warn'}`}>{state === 'exceeded' ? 'limit reached' : 'nearly spent'}</span>}
    </div>
  );
  if (!writable || budget.limit === null) return summary;
  return (
    <div className="stack-tight" role="group" aria-label={`The ${budgetAdjective(budget.window)} budget`}>
      {summary}
      <BudgetLimitControls budget={budget} current={budget.limit.amount} pending={pending} write={write} onRemove={onRemove} />
    </div>
  );
}

/** A budget in a window the person has none in, in this place. */
function AddPersonBudget({ userId, workspaceId, free, pending, write }: { userId: string; workspaceId: string | null; free: readonly BudgetWindow[]; pending: boolean; write: (spec: RequestSpec) => Promise<boolean> }) {
  return <AddBudgetForm target={personBudgetTarget(userId, workspaceId)} free={free} pending={pending} write={write} hint={keyBudgetWindowHint} />;
}
