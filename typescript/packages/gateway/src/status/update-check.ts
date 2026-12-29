// Whether a newer Tokedex release is out. Each replica asks GitHub once a day
// and keeps the answer in memory; startup and requests never wait for it. The
// request carries nothing about this gateway: GitHub sees only its address.

import type { EnvSource } from '@tokedex/engine';
import type { UpdateDto, UpdateState } from '../access/contract/index.js';

export const UPDATE_CHECK_ENV = 'TOKEDEX_UPDATE_CHECK';
/** On authenticated control-plane responses while a newer release is out. */
export const UPDATE_HEADER = 'Tokedex-Update';

const REPOSITORY = 'ArtificialAnalysis/Tokedex';
const LATEST_RELEASE = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
/** A release's supported-predecessors file, which names the catalogues it upgrades. */
export const predecessorsAt = (tag: string) => `https://raw.githubusercontent.com/${REPOSITORY}/${tag}/typescript/catalogue/production/supported-predecessors.v1.json`;
const releasePage = (tag: string) => `https://github.com/${REPOSITORY}/releases/tag/${tag}`;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/u;
const RELEASE = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/u;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FIRST_CHECK_MS = { from: MINUTE_MS, span: 4 * MINUTE_MS };
const RETRY_MS = 6 * HOUR_MS;
const REQUEST_TIMEOUT_MS = 10_000;

export interface UpdateChecker {
  read(): UpdateDto;
  /** The `Tokedex-Update` value, only while a newer release is out. */
  header(): string | undefined;
  check(): Promise<void>;
  start(): void;
  stop(): void;
}

export interface UpdateCheckerOptions {
  /** This gateway's release, or `source`. */
  readonly version: string;
  /** The digest of the catalogue this replica serves, which a new release's start-up compares; read each time the answer is reported. */
  readonly storedRevision: () => string | undefined;
  readonly env: EnvSource;
  readonly log: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly random?: () => number;
}

const FALSY = new Set(['0', 'false', 'no', 'off']);
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/** On unless `TOKEDEX_UPDATE_CHECK` says off. A value it cannot read turns the check off, and says so. */
export function updateCheckSetting(env: EnvSource): { readonly enabled: boolean; readonly warning?: string } {
  const raw = env[UPDATE_CHECK_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === '' || TRUTHY.has(raw)) return { enabled: true };
  if (FALSY.has(raw)) return { enabled: false };
  return { enabled: false, warning: `[tokedex] ${UPDATE_CHECK_ENV}="${env[UPDATE_CHECK_ENV]}" is not on or off, so the update check is off.` };
}

function isNewer(latest: string, current: string): boolean {
  const a = RELEASE.exec(latest);
  const b = RELEASE.exec(current);
  if (a === null || b === null) return false;
  for (const i of [1, 2, 3]) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  // The stable release of the same number follows its prereleases.
  return b[4] !== undefined;
}

export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
  const setting = updateCheckSetting(options.env);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const fixed: UpdateState | undefined = !setting.enabled ? 'off' : RELEASE.test(options.version) ? undefined : 'source';
  /** The last answer, and the catalogues its newer release upgrades (none known when that file could not be read). */
  let found: { readonly answer: Omit<UpdateDto, 'catalogue'>; readonly upgrades: ReadonlySet<unknown> } | undefined;
  let lastFailureLog: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function json(url: string, accept: string): Promise<unknown> {
    const response = await fetchImpl(url, {
      headers: { Accept: accept, 'User-Agent': 'tokedex-gateway' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // GitHub redirects a renamed repository, and the request carries no key.
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
    return response.json() as Promise<unknown>;
  }

  async function upgradesFrom(tag: string): Promise<ReadonlySet<unknown>> {
    try {
      const file = await json(predecessorsAt(tag), 'application/json') as { target?: unknown; predecessors?: unknown };
      const digests = Array.isArray(file.predecessors) ? file.predecessors.map((entry: { digest?: unknown }) => entry?.digest) : [];
      return new Set([file.target, ...digests]);
    } catch {
      return new Set();
    }
  }

  // Compared with the catalogue served now, which can change between checks.
  function read(): UpdateDto {
    if (found === undefined) return { state: fixed ?? 'unknown', latest: null, url: null, checkedAt: null, catalogue: null };
    if (found.answer.state !== 'available') return { ...found.answer, catalogue: null };
    const revision = options.storedRevision();
    return { ...found.answer, catalogue: revision !== undefined && found.upgrades.has(revision) ? 'known' : 'check' };
  }

  async function check(): Promise<void> {
    if (fixed !== undefined) return;
    try {
      const release = await json(LATEST_RELEASE, 'application/vnd.github+json') as { tag_name?: unknown };
      const tag = release.tag_name;
      if (typeof tag !== 'string' || !STABLE_TAG.test(tag)) throw new Error('the latest release has no vX.Y.Z tag');
      const latest = tag.slice(1);
      const available = isNewer(latest, options.version);
      found = {
        answer: { state: available ? 'available' : 'current', latest, url: releasePage(tag), checkedAt: now() },
        upgrades: available ? await upgradesFrom(tag) : new Set(),
      };
    } catch (error) {
      // Kept quiet for an air-gapped gateway: one line, then at most one a day. The last answer stands.
      if (lastFailureLog === undefined || now() - lastFailureLog >= DAY_MS) {
        lastFailureLog = now();
        options.log(`[tokedex] the update check could not reach GitHub (${error instanceof Error ? error.message : String(error)}); set ${UPDATE_CHECK_ENV}=off to stop checking.`);
      }
      throw error;
    }
  }

  function schedule(delay: number): void {
    if (stopped) return;
    timer = setTimeout(() => {
      void check().then(
        () => schedule(DAY_MS - HOUR_MS + random() * 2 * HOUR_MS),
        () => schedule(RETRY_MS),
      );
    }, delay);
    timer.unref?.();
  }

  return {
    read,
    header() {
      const update = read();
      return update.state !== 'available' ? undefined
        : `latest="${update.latest}", url="${update.url}", catalogue=${update.catalogue === 'known' ? '?1' : '?0'}`;
    },
    check: () => check().catch(() => undefined),
    start() {
      if (setting.warning !== undefined) options.log(setting.warning);
      if (fixed === undefined) schedule(FIRST_CHECK_MS.from + random() * FIRST_CHECK_MS.span);
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
