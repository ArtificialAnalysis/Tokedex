// Offboarding a person, from a reviewed plan: every key they hold, created or
// were shown, each with a decision; then one confirmation that applies it
// all. The plan's digest travels with the decisions, so a plan that changed
// since it was reviewed is refused and read again rather than applied to
// keys nobody looked at. What their workspaces add is listed beside the keys.
// The new secrets a rotation reveals are shown once, so the wizard holds them
// as a revealed key does: Done waits until each is copied, closing before
// then asks first, and nothing closes it while the offboarding is applied.

import { useEffect, useId, useState } from 'react';
import {
  controlRequests,
  defaultOffboardingChoice,
  defaultOffboardingChoices,
  deprovisionDecision,
  offboardingClose,
  offboardingIncomplete,
  offboardingRows,
  offboardingUncopied,
  parseOffboardingPlan,
  parseRevealed,
  relativeTime,
  type OffboardingChoice,
} from '../../../src/user-management/shared.js';
import type { OffboardingGrace, OffboardingPlanView, OffboardingRowView, RevealedTokenView, UserView } from '../../../src/user-management/shared-dto.js';
import { ErrorMessage } from '../common.js';
import { HttpError, useGateway } from '../gateway.js';
import { CopyButton } from './copy-button.js';
import { useRequiredUserManagement } from './features.js';
import { Modal } from './modal.js';
import { WorkspacesOffboarding } from './workspaces/access.js';

const STEPS = ['Review', 'Decide', 'Confirm', 'Done'] as const;
type Step = (typeof STEPS)[number];

const ACTION_WORDS: Readonly<Record<string, string>> = {
  revoke: 'Revoke',
  transfer: 'Transfer',
  rotate: 'Rotate (you get the new secret)',
  keep: 'Keep as it is',
};

const GRACE_WORDS: Readonly<Record<OffboardingGrace, string>> = {
  now: 'End old secret now',
  '1h': 'Old secret for 1h',
  '24h': 'Old secret for 24h',
};

function PlanRows({ title, rows, choices, plan, onChoose }: { title: string; rows: readonly OffboardingRowView[]; choices: Readonly<Record<string, OffboardingChoice>>; plan: OffboardingPlanView; onChoose?: (keyId: string, choice: OffboardingChoice) => void }) {
  const id = useId();
  if (rows.length === 0) return null;
  return (
    <div className="stack-tight">
      <h4 className="section-title">
        {title} ({rows.length})
      </h4>
      <div className="tbl-scroll">
        <table className="tbl plan-table">
          <thead>
            <tr>
              <th>Key</th>
              <th>Last used</th>
              <th>{onChoose ? 'Decision' : 'Will'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const choice = choices[row.keyId] ?? defaultOffboardingChoice(row);
              return (
                <tr key={row.keyId}>
                  <td>
                    {row.name}
                    <div className="subtle mono">{row.keyId}</div>
                    {row.via !== null && <div className="subtle">Made or re-secreted through <span className="mono">{row.via}</span></div>}
                    {row.holdsSecret && <div className="subtle">They could hold its secret</div>}
                  </td>
                  <td>{relativeTime(row.lastUsedAt, Date.now())}</td>
                  <td>
                    {onChoose === undefined ? (
                      <>
                        {ACTION_WORDS[choice.action] ?? choice.action}
                        {(choice.action === 'transfer' || choice.action === 'rotate') && <div className="subtle">{GRACE_WORDS[choice.grace]}</div>}
                      </>
                    ) : (
                      <div className="stack-tight">
                        <select className="input" aria-label={`Decision for ${row.name}`} value={choice.action} onChange={(event) => onChoose(row.keyId, { ...choice, action: event.target.value as OffboardingChoice['action'] })}>
                          {row.actions.map((action) => (
                            <option key={action} value={action}>
                              {ACTION_WORDS[action] ?? action}
                            </option>
                          ))}
                        </select>
                        {choice.action === 'transfer' && (
                          <select
                            className="input"
                            aria-label={`Transfer ${row.name} to`}
                            value={plan.transferTargets.findIndex((target) => JSON.stringify(target.to) === JSON.stringify(choice.to))}
                            onChange={(event) => onChoose(row.keyId, { ...choice, to: plan.transferTargets[Number(event.target.value)]?.to })}
                          >
                            <option value={-1}>Choose who takes it over</option>
                            {plan.transferTargets.map((target, index) => (
                              <option key={index} value={index}>
                                {target.label}
                              </option>
                            ))}
                          </select>
                        )}
                        {(choice.action === 'transfer' || choice.action === 'rotate') && (
                          <div className="choice-list" role="radiogroup" aria-label={`How long ${row.name}'s old secret keeps working`}>
                            {row.graces.map((grace) => (
                              <label className="choice" key={grace}>
                                <input type="radio" name={`${id}-${row.keyId}`} checked={choice.grace === grace} onChange={() => onChoose(row.keyId, { ...choice, grace })} />
                                {GRACE_WORDS[grace]}
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function OffboardWizard({ user, onClose, onDone }: { user: UserView; onClose: () => void; onDone: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [step, setStep] = useState<Step>('Review');
  const [plan, setPlan] = useState<OffboardingPlanView | null>(null);
  const [choices, setChoices] = useState<Readonly<Record<string, OffboardingChoice>>>({});
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [revealed, setRevealed] = useState<readonly RevealedTokenView[]>([]);
  const [copied, setCopied] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmClose, setConfirmClose] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    // Parsed inside the chain, so a plan it cannot read is the error shown, not a review that never loads.
    request(controlRequests.offboardingPlan(user.id), abort.signal).then(parseOffboardingPlan).then(
      (loaded) => {
        if (abort.signal.aborted) return;
        setPlan(loaded);
        setChoices(defaultOffboardingChoices(loaded));
      },
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request, user.id, revision]);
  const incomplete = plan === null ? [] : offboardingIncomplete(plan, choices);
  function retryReview() {
    setError('');
    setRevision((value) => value + 1);
  }
  async function apply() {
    if (plan === null || pending) return;
    setPending(true);
    setError('');
    try {
      const reply = await um.withStepUp(() => request(controlRequests.deprovision(user.id, deprovisionDecision(plan, choices))));
      setRevealed(parseRevealed(reply));
      setStep('Done');
    } catch (e) {
      if (e instanceof HttpError && e.code === 'plan_stale') {
        setNotice(`What ${user.displayName} holds changed since you reviewed it. Review it again.`);
        setPlan(null);
        setChoices({});
        setTyped('');
        setStep('Review');
        retryReview();
      } else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  const choose = (keyId: string, choice: OffboardingChoice) => setChoices({ ...choices, [keyId]: choice });
  const rows = (onChoose?: (keyId: string, choice: OffboardingChoice) => void) =>
    plan !== null && (
      <>
        <PlanRows title="Their own API keys" rows={plan.personalKeys} choices={choices} plan={plan} {...(onChoose ? { onChoose } : {})} />
        <PlanRows title="Their access tokens" rows={plan.personalTokens} choices={choices} plan={plan} {...(onChoose ? { onChoose } : {})} />
        <PlanRows title="Keys they created or were shown" rows={plan.automationKeys} choices={choices} plan={plan} {...(onChoose ? { onChoose } : {})} />
        <PlanRows title="Other people's keys they created or handed out (only the holder ever sees the secret)" rows={plan.othersKeys} choices={choices} plan={plan} {...(onChoose ? { onChoose } : {})} />
      </>
    );
  const next = step === 'Review' ? 'Decide' : step === 'Decide' ? 'Confirm' : null;
  const uncopied = step === 'Done' ? offboardingUncopied(revealed, copied) : [];
  // Escape, the backdrop and the × come here.
  function close() {
    const decision = offboardingClose({ pending, uncopied });
    if (decision === 'ask') setConfirmClose(true);
    else if (decision === 'close') (step === 'Done' ? onDone : onClose)();
  }
  return (
    <Modal
      title={`Offboard ${user.displayName}`}
      subtitle={user.email}
      wide
      onClose={close}
      footer={
        step === 'Done' ? (
          <>
            {revealed.length > 0 && <span className="notice push-start">{uncopied.length > 0 ? 'Copy each new secret to continue.' : 'Copied. Keep them somewhere safe.'}</span>}
            <button type="button" className="btn btn-primary" disabled={uncopied.length > 0} onClick={onDone}>
              Done
            </button>
          </>
        ) : (
          <>
            {step !== 'Review' && (
              <button type="button" className="btn btn-secondary push-start" onClick={() => setStep(step === 'Confirm' ? 'Decide' : 'Review')} disabled={pending}>
                Back
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={pending}>
              Cancel
            </button>
            {plan === null && error !== '' && (
              <button type="button" className="btn btn-secondary" onClick={retryReview}>
                Retry review
              </button>
            )}
            {next !== null ? (
              <button type="button" className="btn btn-primary" disabled={plan === null || (next === 'Confirm' && incomplete.length > 0)} onClick={() => setStep(next)}>
                Next
              </button>
            ) : (
              <button type="button" className="btn btn-danger" disabled={plan === null || pending || typed !== user.email} onClick={() => void apply()}>
                {pending ? 'Offboarding…' : 'Offboard'}
              </button>
            )}
          </>
        )
      }
    >
      <ol className="stepper" aria-label="Steps">
        {STEPS.map((name) => (
          <li key={name} aria-current={name === step ? 'step' : undefined}>
            {name}
          </li>
        ))}
      </ol>
      {notice && (
        <p className="um-banner warn" role="status">
          {notice}
        </p>
      )}
      <ErrorMessage error={error} />
      {plan === null && !error && <p className="notice" role="status">Reading what they hold…</p>}
      {plan !== null && step === 'Review' && (
        <>
          <p className="notice">
            Offboarding ends {user.displayName}'s {plan.sessions} session{plan.sessions === 1 ? '' : 's'}, removes their access and sign-in methods, and revokes {plan.pendingInvites} invite{plan.pendingInvites === 1 ? '' : 's'} they sent. It cannot be undone; to pause someone instead, disable them.
          </p>
          {plan.notes.map((note) => (
            <p className="notice" key={note}>
              {note}
            </p>
          ))}
          {rows()}
          {offboardingRows(plan).length === 0 && <p className="notice">They hold no keys.</p>}
        </>
      )}
      {plan !== null && step === 'Decide' && (
        <>
          {rows(choose)}
          <WorkspacesOffboarding plan={plan} />
          {incomplete.length > 0 && <p className="form-error">Choose who takes over {incomplete.join(', ')}.</p>}
        </>
      )}
      {plan !== null && step === 'Confirm' && (
        <>
          {rows()}
          <label className="field" htmlFor="offboard-confirm">
            <span className="field-label">
              Type <strong className="mono">{user.email}</strong> to offboard them
            </span>
            <input id="offboard-confirm" className="input mono" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
          </label>
        </>
      )}
      {step === 'Done' && (
        <>
          <p className="form-ok" role="status">
            {user.displayName} is offboarded.
          </p>
          {revealed.length > 0 && (
            <div className="stack">
              <p className="secret-warning">These new secrets are shown once. Put each where the old one was stored.</p>
              {revealed.map((entry) => (
                <div className="stack-tight" key={entry.keyId}>
                  <strong>{entry.name}</strong>
                  <span className="secret-field">
                    <input className="input" readOnly value={entry.token} aria-label={`New secret for ${entry.name}`} />
                    <CopyButton text={entry.token} label="Copy" className="btn btn-primary" onCopied={() => setCopied((done) => new Set([...done, entry.keyId]))} />
                  </span>
                  {entry.warning && <span className="notice">{entry.warning}</span>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {confirmClose && (
        <Modal
          title="Close without saving?"
          role="alertdialog"
          onClose={() => setConfirmClose(false)}
          footer={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirmClose(false)}>
                Keep it open
              </button>
              <button type="button" className="btn btn-danger" onClick={onDone}>
                Close anyway
              </button>
            </>
          }
        >
          <p className="notice">You have not copied the new secret for {uncopied.join(', ')}. It cannot be shown again: you would have to rotate that key again, and put the new secret where the old one was stored.</p>
        </Modal>
      )}
    </Modal>
  );
}
