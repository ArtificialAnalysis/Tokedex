import { useEffect, useState } from 'react';
import { formatUtc } from '../../src/user-management/shared.js';
import { UpgradeVerification } from './upgrade-verification.js';
import type { ReleaseView } from '../../src/user-management/shared-dto.js';
import { Icon } from './nav-icon.js';
import { currentReleaseCheck } from './release-line.js';
import { Modal } from './user-management/modal.js';
import { UpgradeInstructions } from './upgrade-instructions.js';
import { NodeUpgrade } from './node-upgrade.js';

function ReleaseCheck({ release }: { release: ReleaseView }) {
  const { state, checkedAt } = release.update;
  if (state === 'off') return <p>Background checks are off. You can look up releases on GitHub yourself.</p>;
  if (state === 'source') return <p>Source builds do not check for releases.</p>;
  if (state !== 'current' && state !== 'available') return <p>No release check has succeeded yet. The gateway may be offline.</p>;
  if (checkedAt === null) return <p>The gateway did not report when it last checked for releases.</p>;
  return <p>
    Last successful check on {formatUtc(new Date(checkedAt).toISOString())}.{' '}
    {!currentReleaseCheck(checkedAt, Date.now()) ? 'This result may be out of date. Confirm the release before continuing.'
      : state === 'current' ? 'No newer release was found.' : null}
  </p>;
}

export function UpgradeReview({ release, onCancel }: { release: ReleaseView; onCancel: () => void }) {
  const { state, url, latest } = release.update;
  const available = state === 'available' && url !== null && latest !== null;
  return <>
    <div className="upgrade-review">
      <UpgradeInstructions {...(available ? { version: latest } : {})}
        verify={(target) => <UpgradeVerification key={target} target={target} upgrading />}>
        <div className="upgrade-notes">
          {available ? <a href={url} target="_blank" rel="noreferrer">Release notes</a>
            : <a href="https://github.com/ArtificialAnalysis/Tokedex/releases" target="_blank" rel="noreferrer">Releases on GitHub</a>}
        </div>
        <ReleaseCheck release={release} />
        <details className="upgrade-recovery">
          <summary>Recovery plan</summary>
          <p>Save your current version and a complete backup. Check that you can restore it. An older gateway may need that backup.</p>
          <a target="_blank" rel="noreferrer" href="/docs/backup-restore/">Backup and restore</a>
        </details>
      </UpgradeInstructions>
      <p>Run commands in your terminal. This page makes no changes.</p>
      {!available && <UpgradeVerification target={release.version} upgrading={false} />}
      <div className="upgrade-actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>{available ? 'Cancel' : 'Close'}</button>
      </div>
    </div>
  </>;
}

const day = 24 * 60 * 60 * 1000;
const reminderKey = (target: string) => `tokedex-upgrade-reminder-${target}`;

function reminderDelay(target: string, now: number): number {
  try {
    const remaining = Number(localStorage.getItem(reminderKey(target))) - now;
    return remaining > 0 && remaining <= day ? remaining : 0;
  } catch { return 0; }
}

/** Only Home defers the notice. Help always offers the same review. */
function HomeNotice({ release, target, onReview }: { release: ReleaseView; target: string; onReview: () => void }) {
  const [delay, setDelay] = useState(() => reminderDelay(target, Date.now()));
  useEffect(() => {
    if (!delay) return;
    const timer = setTimeout(() => setDelay(0), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  if (delay) return null;
  function defer() {
    try { localStorage.setItem(reminderKey(target), String(Date.now() + day)); }
    catch { /* Keep the in-memory reminder when storage is blocked. */ }
    setDelay(day);
  }
  return <div className="um-banners">
    <section className="um-banner upgrade-notice" aria-label="Gateway update">
      <div role="status">
        <strong>A new version of Tokedex is available</strong>
        <div className="upgrade-versions">Gateway {release.version} → {target}</div>
        <span>{release.update.catalogue === 'check' ? 'Check the catalogue before upgrading. ' : ''}Model impact unknown.</span>
      </div>
      <div className="upgrade-actions">
        <button type="button" className="btn btn-primary" aria-haspopup="dialog" onClick={onReview}>Review upgrade</button>
        <button type="button" className="btn btn-ghost" title="Hide this release for 24 hours. Review it anytime in Help." onClick={defer}>Remind me later</button>
      </div>
    </section>
  </div>;
}

/** The shell remounts both entry points when the release or active catalogue changes. */
export function UpdateBanner({ release, help = false, managed = false }: { release: ReleaseView; help?: boolean; managed?: boolean }) {
  const { state, latest, url } = release.update;
  const [reviewing, setReviewing] = useState(false);
  const available = state === 'available' && latest !== null && url !== null;
  if (!help && !available) return null;
  const title = available ? 'Review upgrade' : 'Gateway updates';
  const close = () => setReviewing(false);
  const open = () => setReviewing(true);
  return <>
    {help ? <button type="button" className="sb-link upgrade-help" title={title} aria-label={title} aria-haspopup="dialog" onClick={open}>
      <span className="sb-link-icon"><Icon name="monitor" /></span>
      <span>{title}</span>
    </button> : available && <HomeNotice release={release} target={latest} onReview={open} />}
    {reviewing && (managed && release.launcher ? <NodeUpgrade release={release} launcher={release.launcher} onClose={close} /> : <Modal title={title} subtitle={<span className="upgrade-versions">Gateway {release.version}{available && ` → ${latest}`}</span>} onClose={close} wide>
      <UpgradeReview release={release} onCancel={close} />
    </Modal>)}
  </>;
}
