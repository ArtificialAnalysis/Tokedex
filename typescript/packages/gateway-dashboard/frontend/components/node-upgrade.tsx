import { useEffect, useRef, useState } from 'react';
import { controlRequests, isObject } from '../../src/user-management/shared.js';
import type { ReleaseView } from '../../src/user-management/shared-dto.js';
import { readUpgrade, type NodeUpgradeCheck as Check } from '../../src/node-upgrade.js';
import { DocumentationLink } from './documentation-link.js';
import { HttpError, needsStepUp, useGateway } from './gateway.js';
import { UpgradeInstructions } from './upgrade-instructions.js';
import { UpgradeVerification, verifyGateway } from './upgrade-verification.js';
import { useRequiredUserManagement } from './user-management/features.js';
import { Modal } from './user-management/modal.js';

function needsReview(result: Check | undefined) {
  return result?.state === 'review' || result?.state === 'blocked';
}

export function UpgradeImpact({ result }: { result: Check }) {
  if (result.state === 'current') return <p>You’re running the latest stable gateway.</p>;
  if (result.state === 'failed') return <p role="alert">The launcher couldn’t check this release. Check npm access and the gateway log, then try again.</p>;
  if (!('target' in result)) return null;
  const conflicts = result.counts?.conflicts;
  return <>
    {needsReview(result) && <section className="upgrade-facts">
      <strong>{conflicts
        ? `Resolve ${conflicts} custom model ${conflicts === 1 ? 'conflict' : 'conflicts'} before upgrading.`
        : result.state === 'review' ? 'Review the catalogue changes before upgrading.' : 'The check couldn’t confirm a safe upgrade.'}</strong>
      <p>{result.state === 'review' ? 'Your gateway is still running.' : 'Keep this version running.'}</p>
      {result.state === 'review'
        ? <DocumentationLink slug="upgrades" platform="npm" anchor="approve-a-catalogue-change">Review model changes</DocumentationLink>
        : <DocumentationLink slug="upgrades" platform="npm" anchor="with-the-cli-on-node">Review Node upgrade steps</DocumentationLink>}
    </section>}
    <div className="upgrade-notes">
      <strong>Gateway software</strong>
      <a href={`https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v${result.target}`} target="_blank" rel="noreferrer">Release notes</a>
    </div>
    <section className="upgrade-facts">
      <strong>Model catalogue</strong>
      {result.state === 'unchanged' ? <p>No catalogue changes.</p>
        : result.counts ? <>
          <p>{result.counts.added} new · {result.counts.changed} updated · {result.counts.removed} removed</p>
          {conflicts === 0 && <p>No custom model conflicts.</p>}
        </> : <p>Model impact couldn’t be verified.</p>}
    </section>
    {result.state === 'adopts' && <p>This release includes the catalogue update. No separate decision is needed.</p>}
  </>;
}

/** Confirming identity replaces the session. Only a fresh review can grant that session an upgrade. */
export async function submitUpgrade(send: () => Promise<unknown>, confirm: () => Promise<void>) {
  try {
    const reply = await send();
    return isObject(reply) && reply['state'] === 'accepted' ? 'accepted' : 'unknown';
  } catch (error) {
    if (needsStepUp(error)) {
      try { await confirm(); } catch { return 'refused'; }
      return 'recheck';
    }
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) return 'refused';
    throw error;
  }
}

type Progress = 'idle' | 'checking' | 'starting' | 'restarting' | 'ready' | 'degraded' | 'unknown' | 'verifying' | 'refused';

export function UpgradeReconnect({ target, status }: { target: string; status: 'ready' | 'degraded' }) {
  return <>
    {status === 'ready'
      ? <p role="status"><strong>Reconnected.</strong> Gateway {target} is ready with its matching catalogue.</p>
      : <p role="status"><strong>Gateway reconnected with reduced service.</strong> Gateway {target} is running with its matching catalogue.
        Before sending requests, check the startup log and resolve any pending custom models.</p>}
    <p>Reload to review catalogue changes. Your terminal shows the backup location.</p>
    <div className="upgrade-actions"><button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Reload dashboard</button></div>
    <details className="upgrade-recovery">
      <summary>Next time you start Tokedex</summary>
      <p>After the current gateway stops, run <code>npx @tokedex/cli@{target} gateway run</code>.</p>
    </details>
  </>;
}

export function NodeUpgrade({ release, launcher, onClose }: {
  release: ReleaseView;
  launcher: NonNullable<ReleaseView['launcher']>;
  onClose: () => void;
}) {
  const { request } = useGateway();
  const { withStepUp, confirmIdentity } = useRequiredUserManagement();
  const [result, setResult] = useState<Check>();
  const [progress, setProgress] = useState<Progress>('idle');
  const active = useRef<AbortController | null>(null);
  const target = result && 'target' in result ? result.target : undefined;
  const busy = progress === 'checking' || progress === 'starting' || progress === 'restarting';
  const canApply = result && 'ticket' in result && progress === 'idle';
  useEffect(() => () => active.current?.abort(), []);

  async function check() {
    if (active.current) return;
    const attempt = new AbortController();
    active.current = attempt;
    setProgress('checking');
    setResult(undefined);
    try {
      setResult(readUpgrade(await withStepUp(() => request(controlRequests.checkRelease(), attempt.signal)), release.version));
    } catch { setResult({ state: 'failed' }); }
    finally { setProgress('idle'); active.current = null; }
  }

  async function verifyRestart(expected: string, signal: AbortSignal): Promise<'ready' | 'degraded' | 'unknown'> {
    try {
      const response = await request(controlRequests.verifyRelease(), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      const status = verifyGateway(response, expected, launcher);
      return status === 'ready' || status === 'degraded' ? status : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function retryVerification() {
    if (!target || active.current || progress !== 'unknown') return;
    const attempt = new AbortController();
    active.current = attempt;
    setProgress('verifying');
    const status = await verifyRestart(target, attempt.signal);
    if (!attempt.signal.aborted) setProgress(status);
    active.current = null;
  }

  async function upgrade() {
    if (!canApply || active.current) return;
    const attempt = new AbortController();
    active.current = attempt;
    setProgress('starting');
    try {
      const outcome = await submitUpgrade(() => request(controlRequests.upgradeRelease(result.ticket), attempt.signal), confirmIdentity);
      if (outcome === 'recheck') {
        if (attempt.signal.aborted) return;
        active.current = null;
        await check();
        return;
      }
      if (outcome !== 'accepted') { setProgress(outcome); return; }
      setProgress('restarting');
      for (let i = 0; i < 90 && !attempt.signal.aborted; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (attempt.signal.aborted) return;
        const status = await verifyRestart(result.target, attempt.signal);
        if (status !== 'unknown') { setProgress(status); return; }
      }
      setProgress('unknown');
    } catch { setProgress('unknown'); }
    finally { active.current = null; }
  }

  if (target && (progress === 'unknown' || progress === 'verifying')) {
    return <Modal title="Check the gateway" subtitle={`Gateway ${release.version} → ${target}`} onClose={onClose}>
      <p role="status">{progress === 'verifying' ? 'Verifying the gateway…' : 'We couldn’t confirm the restart. Check your terminal for recovery steps.'}</p>
      <p>Keep your data. Restore a backup only to a clean location.</p>
      <div className="upgrade-actions">
        <button type="button" className="btn btn-primary" disabled={progress === 'verifying'} onClick={() => void retryVerification()}>Verify gateway</button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
      <DocumentationLink slug="upgrades" platform="npm" anchor="restore-a-backup">Recovery plan</DocumentationLink>
    </Modal>;
  }

  return <Modal title={progress === 'ready' ? 'Upgrade complete' : progress === 'degraded' ? 'Reduced service' : target ? 'Review upgrade' : 'Gateway updates'}
    subtitle={`Gateway ${release.version}${target ? ` → ${target}` : ''} · Node launcher ${launcher.cliVersion}`} onClose={onClose} wide>
    <div className="upgrade-review">
      {target && (progress === 'ready' || progress === 'degraded') ? <UpgradeReconnect target={target} status={progress} /> : <>
        {!result && <>
          <section className="upgrade-facts">
            <strong>Gateway software</strong>
            <p>Background checks are off. This checks npm once, downloads any newer release and compares it with your local data. You decide whether to upgrade.</p>
          </section>
          <section className="upgrade-facts">
            <strong>Model catalogue</strong>
            <p>Models, prices and provider support update with the gateway.</p>
          </section>
        </>}
        {result && <UpgradeImpact result={result} />}
        {canApply && <section className="upgrade-facts">
          <strong>Backup and recovery</strong>
          <p>Keep your terminal open. Tokedex pauses requests, checks again, backs up your data and restarts.</p>
          <p>Save the recovery guide now. It goes offline during restart.</p>
          <DocumentationLink slug="upgrades" platform="npm" anchor="restore-a-backup">Recovery plan</DocumentationLink>
        </section>}
        <div role="status" aria-live="polite">
          {progress === 'checking' && 'Checking npm and comparing the catalogue locally…'}
          {progress === 'starting' && 'Requesting the upgrade…'}
          {progress === 'restarting' && 'Waiting for backup and restart. Verifying gateway health and catalogue…'}
          {progress === 'refused' && 'Upgrade request declined or cancelled. Check again to review.'}
        </div>
        <div className="upgrade-actions">
          {canApply ? <button type="button" className="btn btn-primary" onClick={() => void upgrade()}>Upgrade now</button>
            : !busy && <button type="button" className={needsReview(result) ? 'btn' : 'btn btn-primary'} onClick={() => void check()}>{result ? 'Check again' : 'Check for updates'}</button>}
          <button type="button" className="btn btn-ghost" onClick={onClose}>{canApply ? 'Cancel' : 'Close'}</button>
        </div>
        {!busy && !target && <UpgradeVerification target={release.version} upgrading={false} />}
        {!busy && <UpgradeFallback result={result} />}
      </>}
    </div>
  </Modal>;
}

export function UpgradeFallback({ result }: { result: Check | undefined }) {
  if (needsReview(result)) return null;
  const target = result && 'target' in result ? result.target : undefined;
  return <details className="upgrade-recovery">
    <summary>Do it yourself or ask your agent</summary>
    <UpgradeInstructions initial="node" {...(target ? { version: target } : {})}
      verify={(expected) => <UpgradeVerification key={expected} target={expected} upgrading />} />
  </details>;
}
