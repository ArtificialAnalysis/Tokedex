// A workspace's Model access, in its Settings: what its keys can call, and the
// page's one control for which models those are. Whoever manages the
// workspace sets the organisation's list for it (its guardrail); a workspace
// admin narrows that with the workspace's own list (its rules); everyone else
// reads it. Either is everything the layers above allow, or only the models
// listed, saved through the review. The providers turned off there and the
// models restricted to other workspaces are said beneath it; those are
// changed on the Models and Providers pages.

import Link from 'next/link';
import { useId, useMemo, useState } from 'react';
import {
  layerModelsBody,
  modelAccessChoices,
  modelListProblem,
  modelListSource,
  modelsAboveRules,
  parseWorkspaceAvailability,
  policyChangeSnapshot,
  policyLayerBody,
  policyLayerForm,
  providersOffText,
  workspacesRequests,
  type PolicyLayerView,
  type ReviewedBody,
  type WorkspaceAvailabilityView,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../../common.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { useCatalogueModels, useRequiredUserManagement } from '../features.js';
import { useDraft } from '../use-draft.js';
import { useLoaded } from '../use-loaded.js';
import { ProviderScopePicker } from '../provider-scope-picker.js';
import type { WorkspacesData } from './data.js';
import { ReviewFlow, type ReviewedChange } from './review.js';

/**
 * What the workspace's keys can call: everything the organisation connects
 * but the models it restricts to other workspaces and the providers it turns
 * off here, or only the models the organisation's policy, the workspace's
 * guardrail or its rules list. Whoever manages the workspace chooses the
 * guardrail's list here, and a workspace admin the rules' list within it;
 * everyone else reads it. Restrictions are changed on the Models page, by
 * whoever manages workspaces.
 */
export function ModelAccessCard({ data, workspace, place, onChanged }: { data: WorkspacesData; workspace: WorkspaceView; place: string; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const catalogue = useCatalogueModels();
  const availability = useLoaded(workspacesRequests.availability(workspace.id), parseWorkspaceAvailability);
  const value = availability.value;
  const detail = workspace.detail;
  // The organisation's list is the manager's to set; the workspace's own is its admins', and a solo install has none.
  const editor = detail === null ? null : detail.access.manage ? 'guardrail' : detail.access.editRules && !data.disclosure.soloWords ? 'rules' : null;
  // The list's control needs only the workspace; what is said around it waits for the availability read.
  if (value === null && editor === null) return availability.error ? <ErrorMessage error={availability.error} retry={availability.reload} /> : null;
  const listed = value?.modelAccess.mode === 'listed';
  const saved = () => {
    availability.reload();
    onChanged();
  };
  const catalogueIds = catalogue === null ? null : catalogue.map((model) => model.id);
  const above = detail === null ? null : modelsAboveRules(detail);
  return (
    <section className="card card-body stack-tight" aria-label="Model access">
      <h3 className="section-title">Model access</h3>
      {detail !== null && <>
        <p>Provider ceiling: {detail.effective.providers.value === 'all' ? 'All providers' : detail.effective.providers.value.join(', ') || 'No provider'}</p>
        {editor !== null && <LayerProviders key={editor} data={data} workspace={workspace} layer={editor} current={detail[editor]} onSaved={saved} />}
      </>}
      {editor === null || detail === null ? (
        value !== null && (
          <>
            <p>
              {listed
                ? `Only the models listed by ${modelListSource(value.modelAccess.source, data.words, place)}. New models stay off here until they are listed.`
                : `Everything the organization connects. New providers and models arrive here automatically.`}
            </p>
            {listed && <p className="row">{(value.modelAccess.listed ?? []).map((model) => <span key={model} className="tag">{model}</span>)}</p>}
          </>
        )
      ) : editor === 'guardrail' ? (
        <>
          <LayerModels
            key="guardrail"
            data={data}
            workspace={workspace}
            layer="guardrail"
            current={detail.guardrail}
            choices={catalogueIds}
            everything={{ label: 'Everything the organization connects', hint: 'New providers and models arrive here automatically.', words: 'everything the organization connects' }}
            onSaved={saved}
          />
          {/* A list above the guardrail, or the workspace's own policies, narrows what this choice allows: what keys call is said, with the way to lift the workspace's own. */}
          {value !== null && listed && value.modelAccess.source !== 'guardrail' && (
            <div className="stack-tight">
              <p className="notice">{`Keys here are also held to the models listed by ${modelListSource(value.modelAccess.source, data.words, place)}:`}</p>
              <p className="row">{(value.modelAccess.listed ?? []).map((model) => <span key={model} className="tag">{model}</span>)}</p>
            </div>
          )}
          {detail.rules.models !== undefined && detail.access.editRules && <RemoveOwnList data={data} workspace={workspace} current={detail.rules} place={place} onSaved={saved} />}
        </>
      ) : (
        // A workspace admin narrows what the organisation allows here, never widens it: the list chooses only from that.
        <LayerModels
          key="rules"
          data={data}
          workspace={workspace}
          layer="rules"
          current={detail.rules}
          choices={above ?? catalogueIds}
          everything={
            above === null
              ? { label: 'Everything the organization connects', hint: 'New providers and models arrive here automatically.', words: 'everything the organization connects' }
              : { label: 'Every model the organization allows here', hint: above.join(', '), words: 'every model the organization allows here' }
          }
          onSaved={saved}
        />
      )}
      <ErrorMessage error={availability.error} retry={availability.reload} />
      {value !== null && <AvailabilityNotes availability={value} workspace={workspace} place={place} changes={um.canInstallWide('workspaces.manage')} />}
    </section>
  );
}

/** The providers turned off in the workspace and the models restricted to other workspaces, with the way to Models, where they change. */
function AvailabilityNotes({ availability, workspace, place, changes }: { availability: WorkspaceAvailabilityView; workspace: WorkspaceView; place: string; changes: boolean }) {
  const restricted = availability.models.filter((model) => model.restricted).map((model) => model.id);
  const providersOff = providersOffText(availability, place);
  return (
    <>
      {providersOff !== null && <p className="notice">{providersOff}</p>}
      <p className="notice">
        {restricted.length === 0 ? 'No model is restricted to other workspaces.' : `Restricted to other workspaces: ${restricted.join(', ')}.`}{' '}
        <Link href={{ pathname: '/models/', query: { ws: workspace.id } }}>{changes ? 'Change on Models' : 'See on Models'}</Link>
      </p>
    </>
  );
}

/**
 * Lifting the workspace's own list, for whoever sets the organisation's list
 * here: its keys then call what the layers above allow. Changing it is its
 * admins', in this card.
 */
function RemoveOwnList({ data, workspace, current, place, onSaved }: { data: WorkspacesData; workspace: WorkspaceView; current: PolicyLayerView; place: string; onSaved: () => void }) {
  const [change, setChange] = useState<ReviewedChange | null>(null);
  const [error, setError] = useState('');
  const body = layerModelsBody('rules', current, null);
  return (
    <>
      <span className="row">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            setError('');
            setChange({ preview: (review) => workspacesRequests.rules(workspace.id, body, review, true), apply: (review) => workspacesRequests.rules(workspace.id, body, review, false) });
          }}
        >
          Remove {place}&apos;s own list
        </button>
      </span>
      <ErrorMessage error={error} />
      {change !== null && (
        <ReviewFlow
          change={change}
          words={data.words}
          onApplied={() => {
            setChange(null);
            onSaved();
          }}
          onClose={(failure) => {
            setChange(null);
            if (failure !== undefined) setError(failure);
          }}
        />
      )}
    </>
  );
}

/** The other choice beside a list: everything the layers above allow, as its radio, hint and the words a problem uses. */
interface EverythingChoice {
  readonly label: string;
  readonly hint: string;
  readonly words: string;
}

function LayerProviders({ data, workspace, layer, current, onSaved }: { data: WorkspacesData; workspace: WorkspaceView; layer: 'guardrail' | 'rules'; current: PolicyLayerView; onSaved: () => void }) {
  const held = useMemo(() => ({ providers: current.providers ?? null }), [current.providers]);
  const draft = useDraft<{ readonly providers: readonly string[] | null }>(held, { start: held });
  const { providers } = draft.value ?? held;
  const [change, setChange] = useState<ReviewedChange | null>(null);
  const [error, setError] = useState('');
  const body = { [layer]: policyLayerBody({ ...policyLayerForm(current), providers }) };
  const route = (review: ReviewedBody, dryRun: boolean) => layer === 'guardrail' ? workspacesRequests.guardrail(workspace.id, body, review, dryRun) : workspacesRequests.rules(workspace.id, body, review, dryRun);
  const dirty = policyChangeSnapshot(providers) !== policyChangeSnapshot(current.providers ?? null);
  return <div className="stack-tight">
    <ProviderScopePicker value={providers} onChange={(chosen) => draft.change({ providers: chosen })} ceiling={layer === 'rules' && workspace.detail?.providersAboveRules !== 'all' ? workspace.detail?.providersAboveRules ?? null : null} />
    <button type="button" className="btn btn-secondary" disabled={!dirty || (providers !== null && providers.length === 0)} onClick={() => setChange({ preview: (review) => route(review, true), apply: (review) => route(review, false) })}>Save providers</button>
    <ErrorMessage error={error} />
    {change !== null && <ReviewFlow change={change} words={data.words} onApplied={() => { setChange(null); setError(''); draft.saved({ providers }); onSaved(); }} onClose={(failure) => { setChange(null); if (failure !== undefined) setError(failure); }} />}
  </div>;
}

/** One layer's model list as a choice, saved through the review with that layer's other limits as they are. */
function LayerModels({ data, workspace, layer, current, choices: offered, everything, onSaved }: { data: WorkspacesData; workspace: WorkspaceView; layer: 'guardrail' | 'rules'; current: PolicyLayerView; choices: readonly string[] | null; everything: EverythingChoice; onSaved: () => void }) {
  const id = useId();
  const saved = current.models ?? null;
  const held = useMemo(() => ({ models: saved }), [saved]);
  const draft = useDraft<{ readonly models: readonly string[] | null }>(held, { start: held });
  const { models } = draft.value ?? held;
  const [search, setSearch] = useState('');
  const [change, setChange] = useState<ReviewedChange | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const setModels = (chosen: readonly string[] | null) => {
    setStatus('');
    draft.change({ models: chosen });
  };
  const choices = useMemo(() => (offered === null ? null : modelAccessChoices(offered, saved)), [offered, saved]);
  const visible = (choices ?? []).filter((model) => model.toLowerCase().includes(search.trim().toLowerCase()));
  const chosen = models ?? [];
  const body = layerModelsBody(layer, current, models);
  const problem = modelListProblem(models, everything.words);
  const dirty = policyChangeSnapshot(body) !== policyChangeSnapshot(layerModelsBody(layer, current, saved));
  const route = (review: ReviewedBody, dryRun: boolean) => (layer === 'guardrail' ? workspacesRequests.guardrail(workspace.id, body, review, dryRun) : workspacesRequests.rules(workspace.id, body, review, dryRun));
  return (
    <div className="stack-tight">
      <fieldset className="field">
        <legend className="sr-only">Which models keys here can call</legend>
        <label className="option-row">
          <input type="radio" name={`${id}-mode`} checked={models === null} onChange={() => setModels(null)} />
          <span>
            {everything.label}
            <span className="field-hint">{everything.hint}</span>
          </span>
        </label>
        <label className="option-row">
          <input type="radio" name={`${id}-mode`} checked={models !== null} onChange={() => setModels(saved ?? [])} />
          <span>
            Only listed models
            <span className="field-hint">New models stay off here until they are listed.</span>
          </span>
        </label>
      </fieldset>
      {models !== null && (
        <>
          <input className="input" type="search" placeholder="Filter models" aria-label="Filter models" value={search} onChange={(event) => setSearch(event.target.value)} />
          {choices === null ? (
            <p className="notice">Loading models…</p>
          ) : (
            <div className="checkbox-list" role="group" aria-label="Listed models">
              {visible.map((model) => (
                <label key={model}>
                  <input type="checkbox" checked={chosen.includes(model)} onChange={(event) => setModels(event.target.checked ? [...chosen, model] : chosen.filter((entry) => entry !== model))} />
                  <span className="mono">{model}</span>
                </label>
              ))}
              {visible.length === 0 && <span className="notice">No model matches.</span>}
            </div>
          )}
          <span className="field-hint" aria-live="polite">
            {problem ?? `${chosen.length} model${chosen.length === 1 ? '' : 's'} listed.`}
          </span>
        </>
      )}
      <span className="row">
        <button type="button" className="btn btn-primary" disabled={problem !== null || !dirty} onClick={() => setChange({ preview: (review) => route(review, true), apply: (review) => route(review, false) })}>
          Save model access
        </button>
        <CopyAsCurl spec={problem === null ? route({}, true) : null} />
        <span className="notice" role="status" aria-live="polite">
          {status}
        </span>
      </span>
      <ErrorMessage error={error} />
      {change !== null && (
        <ReviewFlow
          change={change}
          words={data.words}
          onApplied={() => {
            setChange(null);
            setError('');
            draft.saved({ models });
            setStatus('Saved.');
            onSaved();
          }}
          onClose={(failure) => {
            setChange(null);
            if (failure !== undefined) setError(failure);
          }}
        />
      )}
    </div>
  );
}
