// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// How to point a coding agent at this gateway: pick the harness, the model,
// then copy a prompt that has the agent set itself up, a command, a config
// file or the settings to enter (`../../../src/agent-configs.ts` writes each).
// Home shows every harness as a tile that opens its setup in a drawer; a
// key's Connect tab picks the harness from tabs, for that key.

import { useId, useState, type ReactNode } from 'react';
import {
  CODING_AGENTS,
  CODING_AGENT_APIS,
  CODING_AGENT_LABELS,
  CODING_AGENT_DOCS,
  KEY_VARIABLE,
  MODEL_PLACEHOLDER,
  PRIMARY_CODING_AGENTS,
  SETUP_METHOD_LABELS,
  agentSetup,
  agentSetupPresentation,
  agentModelCandidates,
  agentNoAuthorizedModel,
  agentSetupModels,
  codingAgentApis,
  type CodingAgentId,
  type SetupMethod,
} from '../../../src/agent-configs.js';
import { catalogueCandidates, type ClientApi } from '../../../src/model-choice.js';
import { AgentMark } from '../agent-icons.js';
import { Tabs, readPreference, writePreference } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { HighlightedCode } from '../highlighted-code.js';
import { Icon } from '../nav-icon.js';
import { CopyButton } from './copy-button.js';
import { useCatalogue, type CatalogueState } from './features.js';

/** Where the harness last picked is kept: this browser, so a returning person finds theirs. */
const AGENT_PREFERENCE = 'tokedex-agent-setup';

const MORE_AGENTS = CODING_AGENTS.filter((id) => !PRIMARY_CODING_AGENTS.includes(id));

const ICONS: Readonly<Record<string, ReactNode>> = Object.fromEntries(CODING_AGENTS.map((id) => [CODING_AGENT_LABELS[id], <AgentMark key={id} id={id} />]));

/** A method's tab: its own label where the kind alone does not say which (Copilot's VS Code and CLI). */
function SetupSnippet({ label, method, note }: { label: string; method: SetupMethod; note?: string }) {
  const [shown, setShown] = useState(false);
  const methodLabel = SETUP_METHOD_LABELS[method.kind].toLowerCase();
  const collapsedProfile = method.kind === 'desktop' && method.language === 'json';
  const copyLabel = collapsedProfile ? 'Copy profile' : method.kind === 'config' ? 'Copy config' : `Copy ${methodLabel}`;
  const preview = <pre aria-label={`${label} ${methodLabel}`}><HighlightedCode text={method.containsSecret && !shown ? 'Key hidden. Show key to select the full text or copy it with the key.' : method.text} language={method.language} /></pre>;
  return (
    <div className="agent-setup-snippet">
      {method.steps === undefined
        ? <p className="field-hint">{method.where}</p>
        : <ol className="agent-client-steps"><li>{method.where}</li></ol>}
      <div className="snippet agent-setup-snippet">
        {!collapsedProfile && preview}
        <span className="row">
          <CopyButton secret={method.containsSecret} text={method.text} label={copyLabel} className={method.kind === 'prompt' ? 'btn btn-primary' : 'btn btn-secondary'} />
          {method.containsSecret && !collapsedProfile && (
            <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
              {shown ? 'Hide key' : 'Show key'}
            </button>
          )}
        </span>
        {collapsedProfile && (
          <details className="agent-setup-options">
            <summary>View profile</summary>
            {preview}
            {method.containsSecret && (
              <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
                {shown ? 'Hide key' : 'Show key'}
              </button>
            )}
          </details>
        )}
      </div>
      {method.steps !== undefined && <ol className="agent-client-steps" start={2}>{method.steps.map((step) => <li key={step}>{step}</li>)}</ol>}
      {(method.troubleshooting !== undefined || note !== undefined) && (
        <details className="agent-setup-options">
          <summary>{method.troubleshooting === undefined ? 'Connection details' : 'Troubleshooting'}</summary>
          {method.troubleshooting !== undefined && <ul>{method.troubleshooting.map((item) => <li key={item}>{item}</li>)}</ul>}
          {note !== undefined && <p>{note}</p>}
        </details>
      )}
    </div>
  );
}

function remembered(): CodingAgentId {
  const saved = readPreference<unknown>(AGENT_PREFERENCE, null);
  return (CODING_AGENTS as readonly unknown[]).includes(saved) ? (saved as CodingAgentId) : 'claude-code';
}

/** Pick a harness, then its setup: a key's Connect tab, where the key is fixed. */
export function AgentSetup({ keyId, token, allowedModels, keyPanel, exportHint }: {
  /** The inference key the setup is for, when there is one: its setups default from what it can reach. */
  keyId: string | null;
  /** The key while the page holds it: commands and configs carry it, masked until shown. */
  token: string | null;
  /** The models the key may call, or null for every model. */
  allowedModels: readonly string[] | null;
  /** What to say about the key, above the setup. */
  keyPanel: ReactNode;
  /** How to export the key for a setup to read; left out when there is no setup to run. */
  exportHint?: ReactNode;
}) {
  // One read for the view: switching harness keeps it, a new key reads again.
  const catalogue = useCatalogue(keyId);
  const [agent, setAgentState] = useState<CodingAgentId>(remembered);
  const setAgent = (id: CodingAgentId) => {
    setAgentState(id);
    writePreference(AGENT_PREFERENCE, id);
  };
  const primaryLabels = PRIMARY_CODING_AGENTS.map((id) => CODING_AGENT_LABELS[id]);
  const inMore = MORE_AGENTS.includes(agent);
  return (
    <div className="agent-setup stack">
      <div className="agent-setup-pickers">
        <Tabs
          className="agent-tabs"
          label="Coding agent"
          values={primaryLabels}
          active={inMore ? '' : CODING_AGENT_LABELS[agent]}
          icons={ICONS}
          onChange={(label) => setAgent(PRIMARY_CODING_AGENTS.find((id) => CODING_AGENT_LABELS[id] === label) ?? 'claude-code')}
        />
        <label className="agent-more">
          <span className="sr-only">More tools</span>
          <span className="select">
            <select className="input" value={inMore ? agent : ''} onChange={(event) => event.target.value !== '' && setAgent(event.target.value as CodingAgentId)}>
              <option value="">More tools…</option>
              {MORE_AGENTS.map((id) => (
                <option key={id} value={id}>
                  {CODING_AGENT_LABELS[id]}
                </option>
              ))}
            </select>
          </span>
        </label>
      </div>
      {/* A new harness starts on its own first method and model. */}
      <AgentSetupFor key={agent} agent={agent} catalogue={catalogue} token={token} allowedModels={allowedModels} keyPanel={keyPanel} exportHint={exportHint} />
    </div>
  );
}

/** Every harness as a tile with its mark, each opening its setup: Home's card. */
export function AgentTiles({ onOpen }: { onOpen(agent: CodingAgentId): void }) {
  return (
    <ul className="agent-tiles" aria-label="Coding agents">
      {CODING_AGENTS.map((id) => (
        <li key={id}>
          <button type="button" className="agent-tile" onClick={() => onOpen(id)}>
            <AgentMark id={id} />
            <span className="agent-tile-name">{CODING_AGENT_LABELS[id]}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** One harness's setup: the model, the key, then what to copy. */
export function AgentSetupFor({ agent, catalogue, token, allowedModels, keyPanel, exportHint }: {
  agent: CodingAgentId;
  /** The catalogue as the view read it for its key (`useCatalogue`), shared by every harness the view shows. */
  catalogue: CatalogueState;
  token: string | null;
  allowedModels: readonly string[] | null;
  keyPanel: ReactNode;
  exportHint?: ReactNode;
}) {
  // While loading, or when the catalogue could not be read, the setup names a placeholder to fill in.
  const rows = catalogue.status === 'loaded' ? catalogue.rows : null;
  const modelId = useId();
  const promptTitleId = useId();
  const previewId = useId();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [chosen, setChosen] = useState<Partial<Record<ClientApi, string>>>({});
  const [kind, setKind] = useState<'cli' | 'desktop' | null>(null);
  const api = CODING_AGENT_APIS[agent];
  const keyRow = keyPanel ?? exportHint;
  const candidates = agentModelCandidates(agent, rows ?? [], allowedModels);
  const models = agentSetupModels(agent, rows ?? [], allowedModels, { chosen, desktop: kind === 'desktop' });
  const model = models[api];
  const [consent, setConsent] = useState<string | null>(null);
  const capability = agent === 'codex' ? rows?.find((row) => row.id === model)?.codexSearch : undefined;
  const choice = capability === 'cached' || capability === 'cached-translated' ? 'cached'
    : capability === 'disabled' || (agent === 'codex' && capability === undefined) ? 'disabled' : undefined;
  const selection = JSON.stringify([model, capability]);
  const accepted = consent === selection;
  const setup = agentSetup(agent, { ...(accepted && choice ? { codexSearchMode: choice } : {}), origin: window.location.origin, models, token, allowedModels, ...(rows === null ? {} : { catalogue: rows }) });
  const presentation = agentSetupPresentation(setup, token);
  const prompt = presentation.tabs.find((candidate) => candidate.kind === 'prompt')!.methods[0]!;
  const manualTabs = presentation.tabs.filter((candidate) => candidate.kind !== 'prompt');
  const tab = manualTabs.find((candidate) => candidate.kind === kind) ?? manualTabs[0]!;
  // A loaded catalogue, even an empty one, with no model this key may run here gets the reason alone,
  // beside the caller's key controls but without the hint to export a key for a setup there is not.
  if (rows !== null && candidates.length === 0) return (
    <div className="agent-setup stack">
      {keyPanel}
      <p className="notice">{!codingAgentApis(agent).some((candidate) => catalogueCandidates(rows, candidate, allowedModels).length > 0)
        ? agentNoAuthorizedModel(agent)
        : `${agent === 'codex'
          ? 'Codex needs a model on OpenAI Responses that supports its tool namespaces. None is available for this key.'
          : `${setup.label} has no supported setup that preserves thinking and stateless requests for this key’s models.`} Choose another agent, such as Pi or OpenCode.`}</p>
    </div>
  );
  return (
    <div className="agent-setup stack">
      <div className="agent-connection-fields">
        <div className="agent-connection-row">
          {candidates.length > 0
            ? <label className="agent-connection-label" htmlFor={modelId}>Model</label>
            : <span className="agent-connection-label">Model</span>}
          <div>
            {candidates.length > 0 ? (
              <span className="select">
                <select id={modelId} className="input mono" value={model ?? ''} onChange={(event) => { setConsent(null); setChosen({ ...chosen, [api]: event.target.value }); }}>
                  {candidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.id}
                    </option>
                  ))}
                </select>
              </span>
            ) : (
              <span className="field-hint">
                {catalogue.status === 'loading' ? 'Reading the models…' : `The models could not be read: the setup says ${MODEL_PLACEHOLDER}.`}
              </span>
            )}
            {catalogue.status === 'unavailable' && (
              <p className="notice">
                List the models the key can call with <code>{`curl ${window.location.origin}/v1/models -H "Authorization: Bearer $${KEY_VARIABLE}"`}</code> and put one in place of {MODEL_PLACEHOLDER}.
              </p>
            )}
          </div>
        </div>
        {keyRow !== null && keyRow !== undefined && keyRow !== false && (
          <div className="agent-connection-row">
            <span className="agent-connection-label">Gateway key</span>
            <div>{keyRow}</div>
          </div>
        )}
        {setup.note !== null && <p className="notice">{setup.note}</p>}
      </div>
      {agent === 'codex' && (
        <div className="notice">
          {capability === 'native' ? 'This setup supports native cached and live web search. Keep your existing search preferences.'
            : capability === 'translated' ? 'Keep the best_effort header to allow translated search. Cached requests can send live queries to the public web and incur search fees. For strict fidelity, choose a model with native support for your search mode or disable web search in Codex.'
            : capability === 'cached-translated' ? 'Only the cached setting is supported. The gateway translates it to live public web queries that may incur search fees.'
            : capability === 'cached' ? 'Only cached web search is available. Choose another model for live search.'
            : capability === 'disabled' ? 'This setup cannot run web search. Choose a model with search or continue without it.'
            : capability === 'incompatible' ? 'This key cannot use the required Codex tools on this model. Choose another model or agent.'
            : 'Web search compatibility is unverified for this key. Check your access or choose a verified model.'}
          {choice && (
            <div>
              <button type="button" className="btn btn-ghost" onClick={() => setConsent(accepted ? null : selection)}>
                {accepted ? 'Review search choice' : choice === 'cached' ? 'Use cached web search' : 'Continue without web search'}
              </button>
            </div>
          )}
        </div>
      )}
      {capability !== 'incompatible' && (!choice || accepted) && (
        <>
          <section className="agent-prompt-setup" aria-labelledby={promptTitleId}>
            <h4 id={promptTitleId}>Set up with a prompt</h4>
            <p className="field-hint">
              Paste the prompt into a coding agent on this computer.
              {manualTabs.length > 1 && ` It will ask whether to configure the ${setup.label} CLI, desktop app, or both.`}
            </p>
            <div className="agent-prompt-actions">
              <CopyButton
                key={prompt.text}
                text={prompt.text}
                label={<><Icon name="copy" />Copy setup prompt</>}
                className="btn btn-primary"
                successMessage="Copied. Paste the prompt into your coding agent."
                onCopyFailed={() => setPreviewOpen(true)}
                failureAction="Copy the text from the prompt preview."
              />
              <button type="button" className="btn btn-ghost" aria-expanded={previewOpen} aria-controls={previewId} onClick={() => setPreviewOpen(!previewOpen)}>
                {previewOpen ? 'Hide preview' : 'Preview prompt'}
              </button>
            </div>
            <pre className="agent-prompt-preview" id={previewId} hidden={!previewOpen} aria-label={`${setup.label} prompt`}><HighlightedCode text={prompt.text} language="text" /></pre>
          </section>
          <details className="agent-manual-setup">
            <summary><Icon name="terminal" />Manual instructions</summary>
            <div className="agent-manual-content">
              {manualTabs.length > 1 && <Tabs className="agent-method-tabs" label={`${setup.label} manual setup`} values={manualTabs.map(({ label }) => label)} active={tab.label} onChange={(label) => setKind(manualTabs.find((candidate) => candidate.label === label)!.kind as 'cli' | 'desktop')} />}
              {presentation.sharedConfig !== undefined && <SetupSnippet label={setup.label} method={presentation.sharedConfig} />}
              {tab.methods.map((method, index) => <SetupSnippet key={`${tab.kind}-${index}`} label={setup.label} method={method} />)}
              <p className="docs-context-links">
                <DocumentationLink slug="coding-agents">
                  Connecting coding agents
                </DocumentationLink>
                {CODING_AGENT_DOCS[agent].map(({ label, url }) => <a key={url} href={url} target="_blank" rel="noreferrer">{label}</a>)}
                {agent === 'claude-code' && (
                  <DocumentationLink slug="coding-agents" anchor="claude-code-compaction-on-openai-models">
                    Claude Code compaction
                  </DocumentationLink>
                )}
              </p>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
