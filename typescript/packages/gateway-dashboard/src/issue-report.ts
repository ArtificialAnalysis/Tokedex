/**
 * Build a GitHub issue draft from public release metadata and minimal browser context. `version` is
 * the release a signed-in read reported; without it the draft names none.
 */
export function issueReportUrl(metadata?: unknown, browser?: { pathname: string; userAgent: string }, version?: string): string {
  const record = metadata !== null && typeof metadata === 'object'
    ? metadata as Record<string, unknown> : undefined;
  const release = record?.release !== null && typeof record?.release === 'object'
    ? record.release as Record<string, unknown> : undefined;
  const environment = release?.environment;
  const commit = release?.commit_sha;
  // At most 256 code points across fields keeps even fully escaped Unicode below 4 KiB.
  const bounded = (value: unknown, fallback: string, limit: number) =>
    typeof value === 'string' && value.trim() !== ''
      ? Array.from(value).slice(0, limit).join('') : fallback;
  const body = [
    'What happened, or what I need:', '',
    'What I expected (for a bug):', '',
    'Steps to reproduce (for a bug):', '1. ', '',
    ...(version === undefined ? [] : [`Version: ${bounded(version, 'unknown', 32)}`]),
    `Environment: ${bounded(environment, 'unknown', 32)}`,
    `Commit: ${bounded(commit, 'not reported', 64)}`,
    `Browser: ${bounded(browser?.userAgent, 'unknown', 96)}`,
    `Page path: ${bounded(browser?.pathname.split(/[?#]/, 1)[0], 'unknown', 64)}`,
  ].join('\r\n');
  return `https://github.com/ArtificialAnalysis/Tokedex/issues/new?${new URLSearchParams({ body })}`;
}
