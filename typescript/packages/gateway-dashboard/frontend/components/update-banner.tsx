import Link from 'next/link';
import type { ReleaseView } from '../../src/user-management/shared-dto.js';

/** A newer Tokedex release, for the people who can upgrade the gateway. */
export function UpdateBanner({ release, onDismiss }: { release: ReleaseView; onDismiss: () => void }) {
  const { latest, url, catalogue } = release.update;
  if (release.update.state !== 'available' || latest === null || url === null) return null;
  return (
    <div className="um-banner" role="status">
      <span>
        <strong>Tokedex {latest} is available.</strong> This gateway runs {release.version}.
        {catalogue === 'check' && ' Its catalogue change needs a check before you upgrade.'}{' '}
        <a href={url} target="_blank" rel="noreferrer">Release notes</a> · <Link prefetch={false} href="/docs/upgrades/">How to upgrade</Link>
      </span>
      <button type="button" className="btn btn-ghost push-end" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

/** Dismissed for one release only: the next one shows again. */
export const UPDATE_BANNER_KEY = (latest: string) => `tokedex-update-banner-dismissed-${latest}`;
