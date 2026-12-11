import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Which Tokedex release this gateway is: the version its image build stamped,
// else the exact release tag of the Tokedex checkout it runs from, else
// `source`. It is read once, on first use.

export const SOURCE_RELEASE = 'source';
/** Written by the image build (`docker/stamp-release.mjs`) beside the gateway's code. */
export const RELEASE_STAMP = join('dist', 'release.json');
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const PACKAGE_NAME = '@tokedex/gateway';
/** Where the gateway package sits in a Tokedex checkout. A checkout of any other repository has its own tags. */
const CHECKOUT_PATH = 'typescript/packages/gateway';
const GIT_TIMEOUT_MS = 2_000;

export interface ReleaseVersionSources {
  /** The gateway package directory; found from this module's location by default. */
  readonly packageDir?: string;
  /** Runs git in `cwd`, giving its trimmed output, or undefined when it fails. */
  readonly git?: (args: readonly string[], cwd: string) => string | undefined;
}

/** A release version as its tag names it, without the `v`: `0.4.1`, `0.4.1-rc.2`. */
export function isReleaseVersion(value: string): boolean {
  return VERSION.test(value);
}

export function resolveReleaseVersion(sources: ReleaseVersionSources = {}): string {
  const found = sources.packageDir ?? gatewayPackageDir();
  if (found === undefined) return SOURCE_RELEASE;
  const packageDir = realpathSync(found);
  const stamped = readStamp(join(packageDir, RELEASE_STAMP));
  if (stamped !== undefined) return stamped;
  const git = sources.git ?? runGit;
  const top = git(['rev-parse', '--show-toplevel'], packageDir);
  if (top === undefined || relative(realpathSync(top), packageDir).split(sep).join('/') !== CHECKOUT_PATH) return SOURCE_RELEASE;
  // A modified checkout of a tag is not that release.
  const tag = git(['describe', '--tags', '--exact-match', '--dirty', '--match', 'v[0-9]*'], top);
  if (tag === undefined || !tag.startsWith('v') || tag.endsWith('-dirty')) return SOURCE_RELEASE;
  return isReleaseVersion(tag.slice(1)) ? tag.slice(1) : SOURCE_RELEASE;
}

let resolved: string | undefined;
/** This process's release, resolved on first use. */
export function releaseVersion(): string {
  resolved ??= resolveReleaseVersion();
  return resolved;
}

function readStamp(path: string): string | undefined {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch { return undefined; }
  try {
    const version: unknown = (JSON.parse(text) as { version?: unknown }).version;
    return typeof version === 'string' && isReleaseVersion(version) ? version : undefined;
  } catch { return undefined; }
}

function gatewayPackageDir(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      if ((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }).name === PACKAGE_NAME) return dir;
    } catch { /* not the package root */ }
    dir = dirname(dir);
  }
  return undefined;
}

function runGit(args: readonly string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return undefined; }
}
