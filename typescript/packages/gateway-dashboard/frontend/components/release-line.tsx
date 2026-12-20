import type { ReleaseView } from '../../src/user-management/shared-dto.js';

/** Which release and catalogue the gateway runs, at the foot of Help; the full catalogue revision is its tooltip. */
export function ReleaseLine({ release }: { release: ReleaseView }) {
  const revision = release.catalogueRevision;
  return (
    <p className="sb-release" title={revision ?? undefined}>
      {release.version === 'source' ? 'Tokedex, built from source' : `Tokedex ${release.version}`}
      {revision !== null && ` · catalogue ${revision.replace(/^sha256:/u, '').slice(0, 8)}`}
      {revision !== null && !release.isReleaseCatalogue && ', not this release’s catalogue'}
      {updateNote(release)}
    </p>
  );
}

// Successful checks normally arrive 23 to 25 hours apart. A failed check leaves the old answer in place.
export function currentReleaseCheck(checkedAt: number | null, now: number): boolean {
  return checkedAt !== null && checkedAt <= now && now - checkedAt <= 25 * 60 * 60 * 1000;
}

function updateNote(release: ReleaseView): string {
  switch (release.update.state) {
    case 'available': return ` · ${release.update.latest} available`;
    case 'current': return currentReleaseCheck(release.update.checkedAt, Date.now()) ? ' · up to date' : ' · check date uncertain';
    case 'off': return ' · update check off';
    default: return '';
  }
}
