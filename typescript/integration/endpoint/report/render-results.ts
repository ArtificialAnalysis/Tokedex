import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { format } from "prettier";

import { ARTIFACT_ROOT, INTEGRATION_ROOT } from "../config/paths.ts";
import { PROTOCOLS } from "../matrix/dimensions.ts";
import { readAttempts, latestAttempts } from "./evidence-store.ts";
import { runDirectories, runKind } from "./run-kind.ts";
import type {
  EvidenceRow,
  RunManifest,
  RenderSummary,
  Invocation,
} from "./types.ts";
import { isInvokedAsMain } from "../../../scripts/invoked-as-main.mjs";

const PROTOCOL_LABELS = Object.freeze({
  "chat-completions": "Chat Completions",
  messages: "Messages",
  responses: "Responses",
});

const SCENARIO_LABELS = Object.freeze({
  "agent-native-compaction": "Native compaction",
  "agent-native-compaction-phased": "Mocked phased native compaction",
  "agent-tool-turn": "Agent tool",
  "non-agent-native-continuation": "Continuation",
  "non-agent-one-shot": "One-shot",
  "non-agent-transcript-replay": "Replay",
});

const CLIENT_LABELS = Object.freeze({
  "claude-cli": "Claude",
  "codex-cli": "Codex",
  "copilot-cli": "Copilot",
  curl: "curl",
  stirrup: "Stirrup",
  "stirrup-agent": "Stirrup Agent",
});

const ACCEPTED = Object.freeze([
  "semantic_pass",
  "semantic_pass_reduced_evidence",
]);
const REJECTED = Object.freeze([
  "expected_fidelity_rejection",
  "expected_public_contract_rejection",
]);

/** Map a recorded disposition onto the legend used in the tables. */
function symbol(row: EvidenceRow | undefined) {
  if (row === undefined) return "?";
  if (ACCEPTED.some((value) => value === row.outcome)) return "✅";
  if (REJECTED.some((value) => value === row.outcome)) return "⛔";
  if (row.outcome === "expected_static_limitation") return "—";
  if (row.outcome === "coverage_debt") return "COVERAGE DEBT";
  return "⚠️";
}

function label(map: Readonly<Record<string, string>>, id: string) {
  return map[id] ?? id;
}

/** Latest attempt per cell, keyed by the coordinates the tables are built on. */
function index(rows: EvidenceRow[]) {
  const byCell: Map<string, EvidenceRow> = new Map();
  for (const row of rows) {
    byCell.set(
      [row.scenario, row.client, row.protocol, row.slug, row.fidelity].join(
        "::",
      ),
      row,
    );
  }
  return byCell;
}

function cellList(
  byCell: Map<string, EvidenceRow>,
  protocol: string,
  slug: string,
  fidelity: string,
) {
  const entries = [];
  for (const row of byCell.values()) {
    if (row.protocol !== protocol) continue;
    if (row.slug !== slug) continue;
    if (row.fidelity !== fidelity) continue;
    if (row.outcome === "expected_static_limitation") continue;
    entries.push({
      client: label(CLIENT_LABELS, row.client),
      scenario: label(SCENARIO_LABELS, row.scenario),
      symbol: symbol(row),
    });
  }
  entries.sort(
    (a, b) =>
      a.scenario.localeCompare(b.scenario) || a.client.localeCompare(b.client),
  );
  return entries;
}

/**
 * Slugs a run did not address as themselves, as the Provider-column label
 * each must carry: a stand-in names the model actually sent, and an unbound
 * slug had nothing to address.
 */
function boundSlugLabels(
  rows: Iterable<EvidenceRow>,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const row of rows) {
    if (row.slug_binding === "stand-in") {
      labels.set(
        row.slug,
        `\`${row.slug}\` → \`${row.request_model}\` (stand-in)`,
      );
    } else if (row.slug_binding === "unbound" && !labels.has(row.slug)) {
      labels.set(row.slug, `\`${row.slug}\` (unbound)`);
    }
  }
  return labels;
}

function renderCompatibility(
  byCell: Map<string, EvidenceRow>,
  slugs: string[],
  slugLabels: ReadonlyMap<string, string> = new Map(),
) {
  const lines = [
    "| Interface | Provider | Scenarios exercised × client × strict | Scenarios exercised × client × best_effort | Result |",
    "| --------- | -------- | ------------------------------------- | ------------------------------------------ | ------ |",
  ];
  for (const { id: protocol } of PROTOCOLS) {
    for (const slug of slugs) {
      const strict = cellList(byCell, protocol, slug, "strict");
      const effort = cellList(byCell, protocol, slug, "best_effort");
      if (strict.length === 0 && effort.length === 0) continue;
      const render = (entries: ReturnType<typeof cellList>) =>
        entries
          .map((e) => `${e.scenario} × ${e.client} — ${e.symbol}`)
          .join("<br>");
      const accepted = (entries: ReturnType<typeof cellList>) =>
        entries.filter((e) => e.symbol === "✅").length;
      // A target that never exercises a fidelity has no tally to report;
      // "0/0 accepted" would read as a failure rather than "not applicable".
      const tally = (name: string, entries: ReturnType<typeof cellList>) =>
        entries.length === 0
          ? undefined
          : `${name}: **${accepted(entries)}/${entries.length}** accepted.`;
      const result = [tally("Strict", strict), tally("Best effort", effort)]
        .filter(Boolean)
        .join(" ");
      lines.push(
        `| ${label(PROTOCOL_LABELS, protocol)} | ${slugLabels.get(slug) ?? `\`${slug}\``} | ${render(strict)} | ${render(effort)} | ${result} |`,
      );
    }
  }
  return lines.join("\n");
}

function renderCoverage(byCell: Map<string, EvidenceRow>) {
  const pairs: Map<
    string,
    {
      client: string;
      scenario: string;
      why: string;
      protocols: Record<string, { exposed: boolean; debt: number }>;
    }
  > = new Map();
  for (const row of byCell.values()) {
    const key = `${row.scenario}::${row.client}`;
    const entry = pairs.get(key) ?? {
      client: label(CLIENT_LABELS, row.client),
      protocols: {},
      scenario: label(SCENARIO_LABELS, row.scenario),
      why: "",
    };
    const protocol = entry.protocols[row.protocol] ?? {
      exposed: false,
      debt: 0,
    };
    if (row.outcome === "coverage_debt") {
      protocol.debt++;
    } else if (row.outcome !== "expected_static_limitation") {
      protocol.exposed = true;
    } else if (!entry.why) entry.why = row.reason ?? "";
    entry.protocols[row.protocol] = protocol;
    pairs.set(key, entry);
  }
  const lines = [
    "| Scenario × client | Responses | Chat Completions | Messages | Why |",
    "| ----------------- | :-------: | :--------------: | :------: | --- |",
  ];
  for (const entry of [...pairs.values()].sort(
    (a, b) =>
      a.scenario.localeCompare(b.scenario) || a.client.localeCompare(b.client),
  )) {
    const cells = PROTOCOLS.map(({ id }) => {
      const protocol = entry.protocols[id];
      const debt = protocol?.debt
        ? `COVERAGE DEBT (${protocol.debt})`
        : undefined;
      return (
        [protocol?.exposed ? "✅" : undefined, debt]
          .filter(Boolean)
          .join("; ") || "—"
      );
    }).join(" | ");
    lines.push(
      `| ${entry.scenario} × ${entry.client} | ${cells} | ${entry.why} |`,
    );
  }
  return lines.join("\n");
}

/**
 * Client version probes return whatever each CLI prints, from a bare number to
 * curl's full build banner. Reduce each to `name version` so the table stays
 * readable; the artifact keeps the untrimmed string.
 */
function clientSummary(versions: Record<string, unknown>) {
  const entries = Object.entries(versions).map(([name, reported]) => {
    const first = String(reported).split("\n")[0].trim();
    const version = first.match(/\d+(?:\.\d+)+/u)?.[0];
    return version === undefined ? `${name} ${first}` : `${name} ${version}`;
  });
  return entries.join("; ") || "unknown";
}

/**
 * The suite can target any configured endpoint,
 * so the provenance row has to name the one this run used.
 */
function environmentLabel(manifest: RunManifest) {
  const base = manifest.target_base_url;
  if (base === undefined) return "unknown target";
  return manifest.target_kind === "aa-router"
    ? `AA Router ingress at ${base}`
    : `${manifest.target_kind ?? "configured"} endpoint at ${base}`;
}

function renderSummary(
  manifest: RunManifest,
  summary: RenderSummary,
  versions: Record<string, unknown>,
  invocation: string | null | undefined,
) {
  const rows = [
    ["Evidence completed", summary.completed_at ?? "unknown"],
    ["Environment", environmentLabel(manifest)],
    ["Deployed commit", `\`${manifest.commit_sha ?? "unknown"}\``],
    [
      "Harness implementation commit",
      `\`${manifest.harness_commit_sha ?? "unknown"}\``,
    ],
    ["Run", `\`${manifest.run_id ?? "unknown"}\``],
    ["Command filter", invocation ? `\`${invocation}\`` : "full suite"],
    [
      "Cells recorded",
      `${summary.recorded_cells ?? 0} of ${summary.total_cells ?? 0}`,
    ],
    ["Green cells", String(summary.green_cells ?? 0)],
    ["Unresolved cells", String(summary.unresolved_cells ?? 0)],
    ["Assertion failures", String(summary.assertion_failures ?? 0)],
    [
      "Compaction evidence",
      `Advertised window retained; test window \`${manifest.compaction_test_context_window}\`; ` +
        `automatic-compaction threshold \`${manifest.compaction_test_auto_compact_token_limit}\``,
    ],
    ["Clients", clientSummary(versions)],
  ];
  return [
    "| Field | Value |",
    "| ----- | ----- |",
    ...rows.map(([field, value]) => `| ${field} | ${value} |`),
  ].join("\n");
}

async function readJson<T = Record<string, unknown>>(
  path: string,
  fallback: T = {} as T,
): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Newest live run directory under the artifact root. Runs kind-stamped by the
 * mock orchestrator (record or replay pilot passes) are skipped: their
 * artifacts are local-target evidence and must never regenerate the tracked
 * results as if they were deployed-provider runs.
 */
async function latestRunDirectory(root = ARTIFACT_ROOT) {
  const runs = await runDirectories(root);
  for (const name of runs.reverse()) {
    if ((await runKind(join(root, name))) === undefined) {
      return join(root, name);
    }
  }
  if (runs.length === 0) {
    // A missing root stays a loud ENOENT rather than an empty listing.
    await readdir(root);
    throw new Error(`no endpoint-integration run directories under ${root}`);
  }
  throw new Error(
    `only mock-stamped pilot runs under ${root}; run pnpm integration:endpoint, or pass a run path explicitly`,
  );
}

async function renderResults(
  runDirectory: string,
  { allowStandIns = false }: { allowStandIns?: boolean } = {},
) {
  const manifest: RunManifest = await readJson(
    join(runDirectory, "manifest.json"),
  );
  const summary: RenderSummary = await readJson(
    join(runDirectory, "summary.json"),
  );
  const versions = await readJson(join(runDirectory, "client-versions.json"));
  const invocations: Invocation[] = await readAttempts(
    join(runDirectory, "invocations.jsonl"),
  );
  const invocation = invocations.at(-1)?.filters?.vitest_name_pattern;

  const attempts = await readAttempts(join(runDirectory, "attempts.jsonl"));
  const byCell = index([...latestAttempts(attempts).values()]);
  // A preflight-only or aborted run records no cells. Rendering it would
  // replace a real result with empty tables, so refuse instead.
  if (byCell.size === 0) {
    throw new Error(
      `${runDirectory} recorded no matrix cells, so it cannot produce results. ` +
        `Run pnpm integration:endpoint first, or pass the path of a run that executed cells.`,
    );
  }
  const slugs = [
    ...new Set([...byCell.values()].map((row) => row.slug)),
  ].sort();
  // A stand-in cell ran another model under an aa/* slug, and an unbound one
  // ran nothing; neither may render as that slug's own evidence.
  const slugLabels = boundSlugLabels(byCell.values());
  if (slugLabels.size > 0 && !allowStandIns) {
    throw new Error(
      `${runDirectory} addressed slugs through stand-ins or left them unbound (${[...slugLabels.values()].join(", ")}), which is not aa/* evidence. Pass --allow-stand-ins to render it labelled as such.`,
    );
  }
  const banner =
    slugLabels.size === 0
      ? ""
      : `> **Stand-in run, not \`aa/*\` evidence.** A stand-in slug's cells ran the compiled model named beside it; an unbound slug had nothing to address.\n\n`;
  const debtCount = [...byCell.values()].filter(
    (row) => row.outcome === "coverage_debt",
  ).length;
  const debtBanner =
    debtCount === 0
      ? ""
      : `> **COVERAGE DEBT: ${debtCount} of ${summary.total_cells ?? byCell.size} required cells excluded from replay.** NOT QUALIFIED: these cells remain required, are not passes and provide no qualification.\n\n`;

  // pnpm lint runs prettier --check over the repository, so the generated file
  // has to match what prettier would produce or every regeneration fails CI.
  return format(
    `# Latest validated endpoint result

<!-- Generated by \`pnpm integration:results\`. Do not edit by hand. -->

${banner}${debtBanner}${renderSummary(manifest, summary, versions, invocation)}

Legend:

- ✅ accepted and completed the semantic assertions;
- ⛔ rejected with the exact expected error code and coordinates;
- — the native client or public protocol does not expose that interface;
- ⚠️ unresolved: neither an accepted result nor a documented rejection.
- COVERAGE DEBT: replay excluded for a still-required recording gap; not a pass or qualification.

Expected rejections are passing contract tests. They prove the gateway fails
closed instead of silently dropping mandatory state or controls.

## Interface and provider compatibility

${renderCompatibility(byCell, slugs, slugLabels)}

## Native scenario and interface coverage

The representative matrix reports each unsupported client/protocol/scenario
interface once as a static row. The tables list only observed coordinates;
other model/client permutations are untested, not implicit passes.

${renderCoverage(byCell)}
`,
    { filepath: "RESULTS.md" },
  );
}

async function main(argv = process.argv.slice(2)) {
  const allowStandIns = argv.includes("--allow-stand-ins");
  const positional = argv.filter(
    (argument) => argument !== "--allow-stand-ins",
  );
  const runDirectory = positional[0] ?? (await latestRunDirectory());
  const document = await renderResults(runDirectory, { allowStandIns });
  const out = join(INTEGRATION_ROOT, "RESULTS.md");
  await writeFile(out, document, "utf8");
  console.log(`Wrote ${out} from ${runDirectory}`);
}

if (isInvokedAsMain(import.meta.url)) {
  await main();
}

export {
  clientSummary,
  latestRunDirectory,
  renderCompatibility,
  renderCoverage,
  renderResults,
};
