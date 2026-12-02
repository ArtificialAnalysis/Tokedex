import { join } from "node:path";

import { ENDPOINT_CONCURRENCY } from "../config/concurrency.ts";
import {
  ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
  ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
} from "../config/compaction.ts";
import { manifestHash } from "../matrix/cells.ts";
import {
  appendEvidence,
  ensureRunManifest,
  readAttempts,
  writeJson,
} from "./evidence-store.ts";
import { artifactSha256, integrationSummary } from "./summary.ts";
import type { EndpointIntegrationRun } from "../run/run.ts";

/**
 * Write the manifest, client versions, invocation record and summary for a
 * completed run. Extracted from EndpointIntegrationRun.finalize so the run
 * class stays about orchestration and this stays about artifact shape.
 */
async function writeRunArtifacts(run: EndpointIntegrationRun) {
  const cells = [...run.participatingCells.values()];
  const attempts = await readAttempts(run.attemptsPath);
  const targetCommit = run.preflight.release?.commit_sha ?? "unknown";
  const discoveryDocument = run.preflight.raw.models.responseText;
  await ensureRunManifest(
    join(run.runDirectory, "manifest.json"),
    {
      schema: "aa-router.endpoint-integration/v1",
      run_id: run.runId,
      phase: "endpoint-integration",
      commit_sha: targetCommit,
      harness_commit_sha: run.harnessCommit,
      manifest_sha256: manifestHash(cells),
      complete_cell_count: cells.length,
      context_window_source:
        run.target.protocol === "router"
          ? "router-model-discovery"
          : "configured-target-model",
      context_window_tokens: null,
      compaction_test_context_window: ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
      compaction_test_auto_compact_token_limit:
        ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
      model_discovery_sha256: artifactSha256(discoveryDocument),
      target_kind:
        run.target.protocol === "router"
          ? "aa-router"
          : `provider-native-${run.target.protocol}`,
      target_base_url: run.target.baseUrl,
      target_label: run.target.label,
      target_model: "model" in run.target ? run.target.model : null,
      target_protocol: run.target.protocol,
      gateway_variant:
        "gatewayVariant" in run.target ? run.target.gatewayVariant : null,
      slug_source: run.slugSource ?? null,
      target_build: run.targetBuild ?? null,
      slug_bindings: Object.fromEntries(
        [...run.bindings.values()].map((binding) => [
          binding.slug,
          binding.kind === "unbound"
            ? { kind: binding.kind, reason: binding.reason }
            : { kind: binding.kind, request_model: binding.requestModel },
        ]),
      ),
      requests_per_minute: null,
      request_pacing: "unthrottled",
      execution_concurrency: {
        strategy: "potential-provider-set",
        ...ENDPOINT_CONCURRENCY,
      },
      client_versions: run.clientVersions,
      started_at: run.startedAt,
    },
    run.secrets,
  );
  await writeJson(
    join(run.runDirectory, "client-versions.json"),
    run.clientVersions,
    run.secrets,
  );
  await appendEvidence(
    join(run.runDirectory, "invocations.jsonl"),
    {
      filters: {
        vitest_name_pattern:
          process.env.AA_ROUTER_INTEGRATION_NAME_FILTER ?? null,
      },
      pending_cell_count: cells.length,
      requests_per_minute: null,
      request_pacing: "unthrottled",
      execution_concurrency: {
        strategy: "potential-provider-set",
        ...ENDPOINT_CONCURRENCY,
      },
      selected_cell_count: cells.length,
      timestamp: new Date().toISOString(),
    },
    run.secrets,
  );
  const summary = {
    ...integrationSummary(
      cells,
      attempts,
      run.preflight.errors,
      run.prerequisiteErrors(),
      run.fidelityRules,
    ),
    client_versions: run.clientVersions,
    completed_at: new Date().toISOString(),
    target_release: run.preflight.release,
    harness_commit_sha: run.harnessCommit,
    run_id: run.runId,
  };
  await writeJson(join(run.runDirectory, "summary.json"), summary, run.secrets);
}

export { writeRunArtifacts };
