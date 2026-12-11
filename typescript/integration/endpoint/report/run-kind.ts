import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_TARGET_KIND } from "../targets/capabilities.ts";

import { ARTIFACT_ROOT } from "../config/paths.ts";
import { writeJson } from "./evidence-store.ts";
import { RUN_ID_PREFIX } from "./run-id.ts";
import type {
  RunScope,
  RunDiagnostics,
  RunVerdict,
  RunStamp,
} from "./types.ts";

const RUN_KIND_MARKER = "mock-run.json";
const RUN_KIND_SCHEMA = "aa-router.endpoint-mock-run/v5";
const RUN_KIND_SCHEMAS = Object.freeze([
  "aa-router.endpoint-mock-run/v1",
  "aa-router.endpoint-mock-run/v2",
  "aa-router.endpoint-mock-run/v3",
  "aa-router.endpoint-mock-run/v4",
  RUN_KIND_SCHEMA,
]);
const RUN_KINDS = Object.freeze(["record", "mocked"]);

/**
 * Run-directory names under the artifact root, oldest-first (run ids embed a
 * timestamp, so a lexicographic sort is chronological). Regular files are
 * excluded so a stray `endpoint-*` file next to the runs cannot masquerade as
 * one.
 */
async function runDirectories(root = ARTIFACT_ROOT) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      return [];
    throw error;
  }
  return entries
    .filter(
      (entry) => entry.isDirectory() && entry.name.startsWith(RUN_ID_PREFIX),
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Mark an artifact directory as produced by the mock orchestrator. The
 * harness itself never learns the kind; the marker is the orchestrator's own
 * claim, kept out of the suite's sanitized evidence files. `scope` names what
 * the run covered so the comparator can refuse to pair runs of different
 * scopes: { name, cell_count, filter_sha256, matrix_manifest_hash }.
 * `target` is the kind of target the run drove (worker, gateway, engine).
 * `diagnostics` records what the orchestrator had to do to get this run -
 * `target_restarts` for a target it restarted mid-session - so a green
 * artifact still carries the fact that an earlier attempt died. `verdict`
 * marks a run stamped although it failed its gate (a compiled replay, kept
 * as parity evidence); a run without one passed.
 */
async function stampRunKind(
  runDirectory: string,
  kind: string,
  scope: RunScope | undefined = undefined,
  target: string = DEFAULT_TARGET_KIND,
  diagnostics: RunDiagnostics | undefined = undefined,
  verdict: RunVerdict | undefined = undefined,
) {
  if (!RUN_KINDS.includes(kind)) {
    throw new Error(`unknown mock run kind ${kind}`);
  }
  await writeJson(join(runDirectory, RUN_KIND_MARKER), {
    schema: RUN_KIND_SCHEMA,
    kind,
    ...(scope === undefined ? {} : { scope }),
    ...(target === undefined ? {} : { target }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(verdict === undefined ? {} : { verdict }),
  });
}

/**
 * The full stamp for a marked run: { kind, scope, target } where scope is
 * undefined for pre-scope markers. A marker without explicit target identity
 * is not current evidence. Returns undefined for live/unknown runs.
 */
async function runStamp(runDirectory: string): Promise<RunStamp | undefined> {
  let raw;
  try {
    raw = await readFile(join(runDirectory, RUN_KIND_MARKER), "utf8");
  } catch (error) {
    // ENOTDIR: the "run directory" is a regular file, so it carries no marker.
    if (
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ||
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR"
    )
      return undefined;
    throw error;
  }
  let marker: (Partial<RunStamp> & { schema: string }) | null;
  try {
    marker = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const valid =
    typeof marker === "object" &&
    marker !== null &&
    RUN_KIND_SCHEMAS.includes(marker.schema) &&
    typeof marker.kind === "string" &&
    RUN_KINDS.includes(marker.kind) &&
    typeof marker.target === "string";
  if (!valid || marker === null || typeof marker.kind !== "string")
    return undefined;
  return {
    kind: marker.kind,
    ...(typeof marker.scope === "object" ? { scope: marker.scope } : {}),
    target: marker.target!,
    ...(typeof marker.diagnostics === "object"
      ? { diagnostics: marker.diagnostics }
      : {}),
    ...(typeof marker.verdict === "object" ? { verdict: marker.verdict } : {}),
  };
}

/**
 * The red verdict one stamp carries, as a line for the comparator to print:
 * a parity result must never hide that one side failed its own gate.
 * Undefined for a run that passed.
 */
function verdictLine(stamp: Pick<RunStamp, "target" | "verdict"> | undefined) {
  const verdict = stamp?.verdict;
  if (verdict === undefined || verdict === null) return undefined;
  const fidelity =
    verdict.fidelity_header === "ignored"
      ? ", target ignores x-tokedex-fidelity-policy"
      : verdict.fidelity_header === "inconclusive"
        ? ", fidelity-header probe inconclusive"
        : "";
  return `${stamp?.target}: stamped red (${verdict.out_of_family_cells} cells outside their families, ${verdict.replay_fallback_cells} replay fallbacks${fidelity}, suite exit ${verdict.suite_exit})`;
}

/**
 * How many target restarts one stamp records, as a line for the comparator
 * to print: a green parity check must never hide a first attempt that died.
 * Undefined when the run needed none.
 */
function targetRestartLine(
  stamp: Pick<RunStamp, "target" | "diagnostics"> | undefined,
) {
  const restarts = stamp?.diagnostics?.target_restarts;
  if (!Array.isArray(restarts) || restarts.length === 0) return undefined;
  const classifications = [
    ...new Set(restarts.map((restart) => restart?.classification ?? "unnamed")),
  ].join(",");
  return `${stamp?.target}: target restarts ${restarts.length} (diagnostic; ${classifications})`;
}

/**
 * How many POSTs the Worker's dev proxy resent after their fetch to the user
 * Worker rejected with "Network connection lost.": each one is a loss a green
 * run absorbed, and its first attempt may already have run.
 */
function proxyPostRetryLine(target: string | undefined, count: number) {
  return `${target}: dev proxy POST retries ${count} (diagnostic; wrangler-proxy-post-retry after a fetch rejected with "Network connection lost."; each first attempt may already have run)`;
}

/** The row marker of a client stopped for not exiting after an expected refusal. */
const CLIENT_EXIT_HANG = "hung_after_terminal_failure";

/**
 * The row marker of a client stopped for not exiting after it announced its
 * failed exit. The cell is judged as that exit; the marker only records the
 * linger.
 */
const CLIENT_EXIT_LINGER = "stopped_after_announced_exit";

/**
 * How many cells failed because their client printed its terminal failure
 * event after the gateway's expected refusal and then did not exit.
 */
function clientExitHangLine(target: string | undefined, count: number) {
  return `${target}: client exit hangs ${count} (failing; ${CLIENT_EXIT_HANG} after an expected refusal)`;
}

/** "record" | "mocked" for a stamped run; undefined for live/unknown runs. */
async function runKind(runDirectory: string) {
  return (await runStamp(runDirectory))?.kind;
}

/**
 * The newest stamped run of each kind among run names sorted oldest-first,
 * restricted to one target. Reads newest-first and stops once every
 * kind is resolved, so it opens only a few marker files however many runs
 * have accumulated.
 */
async function newestRunsByKind(
  runNames: string[],
  root = ARTIFACT_ROOT,
  {
    target = DEFAULT_TARGET_KIND,
    scope = undefined,
  }: { target?: string; scope?: string } = {},
) {
  const newest: Record<string, string> = {};
  for (let index = runNames.length - 1; index >= 0; index -= 1) {
    const name = runNames[index];
    if (name === undefined) throw new Error(`Missing run at index ${index}`);
    const stamp = await runStamp(join(root, name));
    if (
      stamp !== undefined &&
      stamp.target === target &&
      (scope === undefined || stamp.scope?.name === scope) &&
      newest[stamp.kind] === undefined
    ) {
      newest[stamp.kind] = name;
    }
    if (RUN_KINDS.every((known) => newest[known] !== undefined)) break;
  }
  return newest;
}

export {
  CLIENT_EXIT_HANG,
  CLIENT_EXIT_LINGER,
  RUN_KINDS,
  clientExitHangLine,
  newestRunsByKind,
  proxyPostRetryLine,
  runDirectories,
  runKind,
  runStamp,
  stampRunKind,
  targetRestartLine,
  verdictLine,
};
