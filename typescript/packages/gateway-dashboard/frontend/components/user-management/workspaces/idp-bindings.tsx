// A workspace's identity-provider groups, in its Settings: the groups that
// bring people into it at sign-in, and the role each gives them there. The
// Members page, narrowed to the workspace, points here.

import Link from 'next/link';
import { useEffect, useId, useLayoutEffect, useMemo, useState } from 'react';
import { BUDGET_WINDOW_WORDS, WORKSPACE_ROLES, bindingSignsInNobody, idpBindingsWithheld, workspacesRequests, type IdpBindingView, type WorkspaceRole, type WorkspaceView } from '../../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../../common.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { useRequiredUserManagement } from '../features.js';
import { useDraft } from '../use-draft.js';
import { displayName, type WorkspacesData } from './data.js';
import { ROLE_WORDS } from './members.js';
import { forgetBindingDraft, keepBindingEdits, rememberBindingDraft, savedBindingDraft, type BindingEdit } from './binding-draft.js';
import { ReviewFlow } from './review.js';

/**
 * Identity-provider groups that bring people into this workspace at sign-in:
 * "People in Okta group team-search join Search as Developer." Only the
 * organisation, or a workspace admin while it allows, edits them, from a
 * stepped-up session; every change is reviewed, because binding a group hands
 * a role to everyone the provider puts in it. The gateway sends the groups
 * to those editors alone; anyone else is told whom to ask.
 */
export function IdpBindings({ data, workspace, onChanged }: { data: WorkspacesData; workspace: WorkspaceView; onChanged: () => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const providers = um.config.methods.filter((method): method is Extract<typeof method, { type: 'oidc' }> => method.type === 'oidc');
  const providerIds = providers.map((entry) => entry.id);
  const place = displayName(workspace, data.flags);
  const held = useMemo(() => ({ bindings: workspace.detail?.idpBindings ?? [] }), [workspace.detail?.idpBindings]);
  const saved = held.bindings;
  const form = useDraft<BindingEdit>(held, { start: held, keep: keepBindingEdits });
  const draft = (form.value ?? held).bindings;
  const setDraft = (bindings: readonly IdpBindingView[]) => form.change({ bindings });
  // A save that left the page to confirm it's you comes back with its edit.
  const [restored] = useState(() => savedBindingDraft(um.principal.id, workspace.id, saved));
  useLayoutEffect(() => {
    if (restored !== null) setDraft(restored);
  }, []);
  // Read once; leaving the card in the page drops it too. A page left for the provider runs no cleanup, so the trip keeps it.
  useEffect(() => {
    forgetBindingDraft();
    return () => forgetBindingDraft();
  }, []);
  const [group, setGroup] = useState('');
  const [role, setRole] = useState<WorkspaceRole>('developer');
  const [provider, setProvider] = useState(providers[0]?.id ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const withheld = idpBindingsWithheld(workspace.detail?.idpBindings ?? null, data.flags.lockIdpBindings, place);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const nameOf = (providerId: string) => providers.find((entry) => entry.id === providerId)?.displayName ?? providerId;
  const title = (
    <h4 className="section-title" id={`${id}-title`}>
      Identity-provider groups
    </h4>
  );
  if (withheld !== null) {
    return (
      <section className="card card-body stack" aria-labelledby={`${id}-title`}>
        {title}
        <p className="notice">{withheld}</p>
      </section>
    );
  }
  return (
    <section className="card card-body stack" aria-labelledby={`${id}-title`}>
      {title}
      {draft.length === 0 && <p className="notice">No group brings people into {place} yet. People join the workspaces their groups map to when they sign in.</p>}
      <ul>
        {draft.map((binding) => (
          <li key={`${binding.providerId}/${binding.group}`} className="row-between">
            <span>
              People in {nameOf(binding.providerId)} group {binding.groupName !== undefined && binding.groupName !== binding.group ? <><strong>{binding.groupName}</strong> (<span className="mono">{binding.group}</span>)</> : <strong className="mono">{binding.group}</strong>} join {place} as {ROLE_WORDS[binding.role]}. {binding.pushed === undefined ? 'Changes apply at their next sign-in.' : `Changes apply at once for the people ${nameOf(binding.providerId)} provisions, and at the next sign-in for anyone else.`}{' '}
              {bindingSignsInNobody(binding, providerIds) && <span className="chip chip-warn">No one signs in through {binding.providerId} here: this group brings nobody in</span>}
              {binding.budget !== undefined && <>Each member's default budget here is ${binding.budget.limit} {BUDGET_WINDOW_WORDS[binding.budget.window] ?? binding.budget.window} while {nameOf(binding.providerId)} provisions them; an administrator's budget replaces it.{' '}</>}
              {binding.pushed === false && <span className="chip chip-warn">{nameOf(binding.providerId)} has pushed no group {binding.group} over SCIM: this binding gives nobody anything</span>}
            </span>
            <button type="button" className="btn btn-ghost" aria-label={`Remove group ${binding.group}`} onClick={() => setDraft(draft.filter((entry) => entry !== binding))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        {providers.length > 1 && (
          <select className="input input-narrow" aria-label="Identity provider" value={provider} onChange={(event) => setProvider(event.target.value)}>
            {providers.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.displayName}
              </option>
            ))}
          </select>
        )}
        <input className="input" aria-label="Group name or id" placeholder="Group name or id" value={group} onChange={(event) => setGroup(event.target.value)} />
        <select className="input input-narrow" aria-label="Joins as" value={role} onChange={(event) => setRole(event.target.value as WorkspaceRole)}>
          {WORKSPACE_ROLES.map((entry) => (
            <option key={entry} value={entry}>
              joins as {ROLE_WORDS[entry]}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={group.trim() === '' || provider === '' || draft.some((entry) => entry.providerId === provider && entry.group === group.trim())}
          onClick={() => {
            setDraft([...draft, { providerId: provider, group: group.trim(), role }]);
            setGroup('');
          }}
        >
          Add group
        </button>
      </div>
      <span className="row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!changed}
          onClick={() => {
            rememberBindingDraft(um.principal.id, workspace.id, saved, draft);
            setSaving(true);
          }}
        >
          Save groups
        </button>
        <CopyAsCurl spec={workspacesRequests.idpBindings(workspace.id, draft, {}, true)} />
        {um.can('identity.read') && (
          <Link className="doc-link" href="/members/?tab=sign-in">
            Prove it with Test sign-in
          </Link>
        )}
      </span>
      <ErrorMessage error={error} />
      {saving && (
        <ReviewFlow
          change={{
            title: 'Review group changes',
            applyLabel: 'Save groups',
            preview: (review) => workspacesRequests.idpBindings(workspace.id, draft, review, true),
            apply: (review) => workspacesRequests.idpBindings(workspace.id, draft, review, false),
          }}
          words={data.words}
          onApplied={() => {
            forgetBindingDraft();
            setSaving(false);
            setError('');
            form.saved({ bindings: draft });
            onChanged();
          }}
          onClose={(problem) => {
            forgetBindingDraft();
            setSaving(false);
            if (problem !== undefined) setError(problem);
          }}
        />
      )}
    </section>
  );
}
