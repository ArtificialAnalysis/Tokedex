import { useId, useState, type ReactNode } from 'react';
import { installationChoices, upgradeInstructions } from '../../src/upgrade-instructions.js';
import { CopyButton } from './user-management/copy-button.js';

export function UpgradeInstructions({ version, initial = '', verify, children }: {
  version?: string;
  children?: ReactNode;
  initial?: 'node' | '';
  verify?: (target: string) => ReactNode;
}) {
  const [installation, setInstallation] = useState<string>(initial);
  const [entered, setEntered] = useState('');
  const target = version ?? entered;
  return <section className="manual-upgrade" aria-label="Upgrade instructions">
    <label className="field">How do you normally start Tokedex?
      <select className="input" value={installation} onChange={(event) => setInstallation(event.target.value)}>
        <option value="">Select installation</option>
        {installationChoices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    {installation && version === undefined && <label className="field">Target version
      <input className="input" value={entered} onChange={(event) => setEntered(event.target.value)}
        autoComplete="off" spellCheck={false} placeholder="Major.minor.patch" />
      <span>Enter the exact stable version from the release notes.</span>
    </label>}
    {children}
    {installation && <ManualSteps key={JSON.stringify([installation, target])} installation={installation} target={target} />}
    <a href="/docs/upgrades/" target="_blank" rel="noreferrer">Upgrade guide</a>
    {verify && installation && upgradeInstructions(installation, 'upgrade', target) && verify(target)}
  </section>;
}

export function ManualSteps({ installation, target }: { installation: string; target: string }) {
  const instructions = upgradeInstructions(installation, 'upgrade', target || undefined);
  if (!instructions) return <p role="alert">Check the installation and enter an exact stable release version.</p>;
  const { steps, prompt } = instructions;
  const view = installation === 'kubernetes' ? 'Kubernetes' : installation === 'node' || installation === 'source' ? 'npm' : 'Docker';
  return <>
    <strong>Do it yourself</strong>
    <ol className="upgrade-steps">{steps.map(({ text, command, copyLabel }) => <li key={text}>
      {text}
      {target && command && copyLabel && <>
        <pre className="manual-upgrade-text" tabIndex={0}><code>{command}</code></pre>
        <CopyButton text={command} label={copyLabel} successMessage="Command copied"
          failureAction="Select the command above and copy it manually." />
      </>}
    </li>)}</ol>
    <strong>Ask your agent</strong>
    <PromptCopy prompt={prompt} />
    <p>In the guide, set <strong>Run with</strong> to <strong>{view}</strong>.</p>
  </>;
}

function PromptCopy({ prompt }: { prompt: string }) {
  const id = useId();
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [above, setAbove] = useState(true);

  function placePreview(control: HTMLElement) {
    const bounds = control.closest('.modal-body')?.getBoundingClientRect();
    const group = control.parentElement?.getBoundingClientRect();
    if (bounds && group) setAbove(group.top - bounds.top >= bounds.bottom - group.bottom);
  }

  return <div className="manual-upgrade-prompt" onMouseLeave={() => setHovered(false)}>
    <div onMouseEnter={(event) => { placePreview(event.currentTarget); setHovered(true); }}
      onFocus={(event) => { placePreview(event.currentTarget); setFocused(true); }} onBlur={() => setFocused(false)}>
      <CopyButton text={prompt} label="Copy prompt for your agent" describedBy={id} successMessage="Prompt copied"
        onCopyFailed={() => setPinned(true)} failureAction="Select the prompt below and copy it manually." />
    </div>
    <button type="button" className="link-button" aria-expanded={pinned} aria-controls={id}
      onClick={() => { setHovered(false); setPinned(!pinned); }}>{pinned ? 'Hide prompt' : 'Preview prompt'}</button>
    <p>Copy only. Nothing is sent.</p>
    <pre id={id} className="manual-upgrade-text" role="tooltip" hidden={!pinned && !hovered && !focused}
      data-placement={pinned ? undefined : above ? 'above' : 'below'} tabIndex={pinned ? 0 : undefined}>{prompt}</pre>
  </div>;
}
