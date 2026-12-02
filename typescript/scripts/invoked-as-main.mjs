// Whether a module is the script Node was started with. Node real-paths the
// main module, so a guard comparing it with the path as invoked skips its main
// block, and exits 0 having done nothing, whenever the script is run through a
// symlinked path. Both sides are compared as real paths here instead.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True only when `argv1` and the module at `moduleUrl` are the same file once
 * both are real-pathed. A missing `argv1` is not main, nor is one that does not
 * exist (ENOENT) and resolves to a path other than the module's, such as
 * `[worker eval]` or `-`. Any other failure throws, rather than skipping main:
 * a module path that does not convert or real-path, an `argv1` that names the
 * module's own path but is gone, and any `argv1` error other than ENOENT.
 * Known limit: if a symlinked `argv1` itself disappears mid-run, it is not the
 * module's path, so this returns false.
 * @param {string} moduleUrl
 * @param {string | undefined} [argv1]
 * @returns {boolean}
 */
export function isInvokedAsMain(moduleUrl, argv1 = process.argv[1]) {
  if (argv1 === undefined || argv1 === "") return false;
  const modulePath = fileURLToPath(moduleUrl);
  const moduleRealPath = realpathSync(modulePath);
  let argvRealPath;
  try {
    argvRealPath = realpathSync(argv1);
  } catch (error) {
    if (error?.code === "ENOENT" && resolve(argv1) !== modulePath) return false;
    throw error;
  }
  return argvRealPath === moduleRealPath;
}
