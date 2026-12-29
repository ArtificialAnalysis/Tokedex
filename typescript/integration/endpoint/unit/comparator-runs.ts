// The comparator CLI and the synthetic runs its tests compare, shared by
// mock-compare.test.ts and mock-compare-cross-target.test.ts.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";

import { compareRuns } from "../mock/compare-runs.ts";
import { resolveScope } from "../mock/scope.ts";

const COMPARATOR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "mock",
  "compare-runs.ts",
);

export const PILOT = await resolveScope("pilot");

export function passRow(cellId: string) {
  return JSON.stringify({
    cell_id: cellId,
    classification: "pass",
    evidence_level: "response_headers",
  });
}

export function deferredRow(cellId: string) {
  return JSON.stringify({
    cell_id: cellId,
    classification: "coverage_debt",
    outcome: "coverage_debt",
    green: false,
    evidence_kind: "recording_coverage_debt",
    gateway_attempted: false,
    provider_dispatched: false,
  });
}

export async function writeRun(root: string, name: string, rows: string[]) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "attempts.jsonl"),
    `${rows.join("\n")}\n`,
    "utf8",
  );
  return directory;
}

/**
 * The comparator in this process, with what it prints. A child process would
 * read and validate the shipped catalogue afresh on every comparison;
 * runComparatorCommand covers the command itself.
 */
export async function runComparator(...argumentsList: string[]) {
  let output = "";
  const print = (...values: unknown[]) => {
    output += `${format(...values)}\n`;
  };
  const code = await compareRuns(argumentsList, { log: print, error: print });
  return { code, output };
}

/** The comparator command in a child process: its exit code and output. */
export async function runComparatorCommand(...argumentsList: string[]) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", COMPARATOR, ...argumentsList],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "exit");
  return { code, output };
}
