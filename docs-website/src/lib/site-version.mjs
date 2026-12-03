/**
 * The header badge shows the latest stable Tokedex release: the highest `vMAJOR.MINOR.PATCH`
 * tag in the build's history. A pre-release (`v0.1.1-rc.3`) never counts. With no stable tag,
 * or no git, there is no badge, and the build carries on.
 */
import { execFileSync } from "node:child_process";

const STABLE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The highest stable release tag among `tags`, or null when there is none. */
export function latestStableTag(tags) {
  // BigInt, so a part beyond Number.MAX_SAFE_INTEGER still compares exactly.
  const newer = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  };
  let best = null;
  for (const raw of tags) {
    const tag = raw.trim();
    const match = STABLE.exec(tag);
    if (!match) continue;
    const version = match.slice(1).map(BigInt);
    if (!best || newer(version, best.version)) best = { tag, version };
  }
  return best?.tag ?? null;
}

/**
 * The latest stable release tag reachable from HEAD in `cwd`, or null when git or tags are unavailable.
 * A shallow checkout (Vercel clones ten commits deep) may hold an older release but not the latest,
 * so it fetches the full history and tags first, without prompting. If the history is still
 * incomplete afterwards, there is no badge rather than a stale one.
 */
export function readSiteVersion(cwd = process.cwd(), run = execFileSync) {
  const git = (args, timeout) =>
    String(run("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }));
  const shallow = () => git(["rev-parse", "--is-shallow-repository"], 10000).trim() !== "false";
  try {
    if (shallow()) {
      git(["fetch", "--quiet", "--tags", "--unshallow"], 30000);
      if (shallow()) return null;
    }
    return latestStableTag(git(["tag", "--merged", "HEAD", "--list", "v*"], 10000).split("\n"));
  } catch {
    return null;
  }
}
