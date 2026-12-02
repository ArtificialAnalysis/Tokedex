import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { TYPESCRIPT_ROOT } from "../config/paths.ts";

const GATEWAY_DIST = join(TYPESCRIPT_ROOT, "packages", "gateway", "dist");
const TSC_MANIFEST = new URL(
  import.meta.resolve("@typescript/native/package.json"),
);

/** The projects a `tsc -b --dry` report says it would rebuild. */
function staleProjects(dryRunOutput: string) {
  return [
    ...dryRunOutput.matchAll(/A non-dry build would build project '([^']+)'/gu),
  ].map((match) => relative(TYPESCRIPT_ROOT, match[1] ?? ""));
}

/**
 * The compiled gateway targets load the built gateway, so a dist older than
 * its sources (or than a package it builds on) would test code that is not
 * on this branch. Refuse rather than record evidence from it.
 */
async function assertGatewayDistCurrent(
  run: (file: string, args: string[]) => Promise<{ stdout: string }> = (
    file,
    args,
  ) => promisify(execFile)(file, args, { cwd: TYPESCRIPT_ROOT, env: {} }),
) {
  const compiler = JSON.parse(await readFile(TSC_MANIFEST, "utf8")) as {
    bin: { tsc: string };
  };
  const entrypoint = fileURLToPath(new URL(compiler.bin.tsc, TSC_MANIFEST));
  const { stdout } = await run(process.execPath, [
    entrypoint,
    "-b",
    "--dry",
    "packages/gateway",
  ]);
  const stale = staleProjects(stdout);
  if (stale.length > 0) {
    throw new Error(
      `the built gateway is older than its sources (${stale.join(", ")}); run pnpm build:refs`,
    );
  }
}

/** A content hash of the built gateway's JavaScript, for the run manifest. */
async function gatewayDistIdentity(root = GATEWAY_DIST) {
  const files = (await readdir(root, { recursive: true }))
    .filter((path) => path.endsWith(".js"))
    .sort();
  const hash = createHash("sha256");
  for (const path of files) {
    hash.update(`${path}\0`);
    hash.update(await readFile(join(root, path)));
  }
  return `sha256:${hash.digest("hex")}`;
}

export { assertGatewayDistCurrent, gatewayDistIdentity, staleProjects };
