import { AsyncLocalStorage } from 'node:async_hooks';
import type { Environment } from './connection.js';
import { readNoticeStamps, writeNoticeStamps } from './profiles.js';

// A gateway names a newer Tokedex release in the Tokedex-Update header of its
// control-plane replies. tdx passes it on: always in doctor and auth status, and
// otherwise as one stderr line a day for each gateway, where it keeps profiles.

export const UPDATE_HEADER = 'tokedex-update';
const RELEASE_PAGE = 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v';
const HEADER = /^latest="(\d+\.\d+\.\d+)", url="([^"]+)", catalogue=\?([01])$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UpdateNotice {
  readonly kind: 'update';
  readonly latest: string;
  readonly url: string;
  /** `known`: the new release upgrades this gateway's catalogue; `check`: check the catalogue change before upgrading. */
  readonly catalogue: 'known' | 'check';
  readonly message: string;
}

export function updateNotice(latest: string, catalogue: 'known' | 'check'): UpdateNotice {
  const url = `${RELEASE_PAGE}${latest}`;
  const check = catalogue === 'check' ? ' Its catalogue change needs a check before you upgrade.' : '';
  return { kind: 'update', latest, url, catalogue, message: `This gateway can be upgraded to Tokedex ${latest}.${check} Release notes: ${url}` };
}

/** The header, or undefined for anything but the gateway's exact form; the link is only ever Tokedex's own release page. */
export function parseUpdateHeader(value: string | null): UpdateNotice | undefined {
  const match = value === null ? null : HEADER.exec(value);
  if (match === null || match[2] !== `${RELEASE_PAGE}${match[1]}`) return undefined;
  return updateNotice(match[1]!, match[3] === '1' ? 'known' : 'check');
}

// The notice this run's replies carried, per run so in-process runs never share it.
const seen = new AsyncLocalStorage<{ notice?: { readonly origin: string; readonly notice: UpdateNotice } }>();

export function withUpdateNotices<T>(body: () => Promise<T>): Promise<T> {
  return seen.run({}, body);
}

export function noteUpdateHeader(origin: string, headers: { get(name: string): string | null }): void {
  const notice = parseUpdateHeader(headers.get(UPDATE_HEADER));
  const store = seen.getStore();
  if (notice !== undefined && store !== undefined) store.notice = { origin, notice };
}

/** What doctor and auth status report: the notice a reply of this run carried. */
export function seenNotices(): UpdateNotice[] {
  const notice = seen.getStore()?.notice?.notice;
  return notice === undefined ? [] : [notice];
}

/**
 * At most one stderr line a day for each gateway. Without a profile directory to
 * keep the day in (a token from the environment, a container), it stays quiet:
 * doctor and auth status still report the notice.
 */
export function printUpdateNotice(env: Environment, stderr: (text: string) => void, now = Date.now()): void {
  const seenNotice = seen.getStore()?.notice;
  if (seenNotice === undefined) return;
  const stamps = readNoticeStamps(env);
  const last = stamps[seenNotice.origin];
  if (last !== undefined && now - last < DAY_MS && last <= now) return;
  if (writeNoticeStamps(env, { ...stamps, [seenNotice.origin]: now })) stderr(`tdx: ${seenNotice.notice.message}\n`);
}
