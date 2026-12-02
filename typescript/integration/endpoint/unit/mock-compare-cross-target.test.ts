import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { cellRoute, resolveScope, scopeStamp } from "../mock/scope.ts";
import { reasoningToolReplayDebt } from "../mock/recording-known-gaps.ts";
import {
  NOT_RE_QUALIFIED,
  NOT_REPRESENTABLE,
  notReQualified,
} from "../mock/not-re-qualified.ts";
import { stampRunKind } from "../report/run-kind.ts";
import {
  PILOT,
  deferredRow,
  passRow,
  runComparator,
  writeRun,
} from "./comparator-runs.ts";

test("compiled target comparisons reject failures and replay fallbacks and enforce whole-matrix gates", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compare-runtime-"));
  try {
    const ordinaryScope = await resolveScope("non-agent", {
      targetKind: "gateway",
    });
    const compiledScope = await resolveScope("non-agent", {
      environment: {},
      targetKind: "gateway-compiled",
    });
    const unbound = compiledScope.cells.filter(
      (cell) => compiledScope.bindings.get(cell.slug)?.kind === "unbound",
    );
    const sealedCell =
      "non-agent-one-shot::curl::messages::google/gemini-3.8-flash::strict";
    const fallbackCell =
      "non-agent-one-shot::curl::chat-completions::openai/gpt-6-luna::strict";
    const improvedCell =
      "non-agent-one-shot::curl::responses::google/gemini-3.8-flash::strict";
    const ordinary = await writeRun(root, "endpoint-ordinary", [
      ...ordinaryScope.cellIds
        .filter((cellId) => cellId !== improvedCell)
        .map(passRow),
      JSON.stringify({
        cell_id: improvedCell,
        classification: "provider_semantic_failure",
      }),
    ]);
    await stampRunKind(
      ordinary,
      "mocked",
      scopeStamp(ordinaryScope),
      "gateway",
    );
    const compiled = await writeRun(root, "endpoint-compiled", [
      ...compiledScope.cellIds.map((cellId) => {
        const cell = fixtureValue(
          compiledScope.cells.find((candidate) => candidate.id === cellId),
        );
        if (unbound.includes(cell)) {
          return JSON.stringify({
            cell_id: cellId,
            classification: "gateway_model_discovery_failure",
            evidence_kind: "expected_target_limitation",
          });
        }
        if (cellId === fallbackCell) {
          return JSON.stringify({
            cell_id: cellId,
            classification: "pass",
            evidence_level: "response_headers",
            provider_dispatched: true,
            replay_fallback: [
              {
                fixture: "openai/chat-completions/one-shot",
                requested_model: "fixture-luna-model",
                served_model: "gpt-4o-mini",
              },
            ],
          });
        }
        return passRow(cellId);
      }),
    ]);
    await stampRunKind(
      compiled,
      "mocked",
      scopeStamp(compiledScope),
      "gateway-compiled",
    );

    const result = await runComparator(ordinary, compiled);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /gateway vs gateway-compiled/u);
    assert.match(result.output, /REPLAY_FALLBACK=1/u);
    // Production authority seals every aa/* id, so no cell is unbound.
    assert.equal(unbound.length, 0);
    assert.doesNotMatch(result.output, /COMPILED_UNBOUND/u);
    assert.match(result.output, /DIFFER=1/u);
    // A semantic mismatch is a failing comparison across compiled targets.
    assert.match(
      result.output,
      new RegExp(`DIFFER ROUTE_NONE ${improvedCell}`, "u"),
    );
    // Every single-model slug is sealed, so no cell runs on a stand-in.
    assert.doesNotMatch(result.output, /stand-in cells/u);
    const parity = JSON.parse(
      await readFile(
        join(compiled, "parity.gateway-vs-gateway-compiled.json"),
        "utf8",
      ),
    );
    assert.equal(parity.mode, "cross-target");
    assert.equal(parity.unbound_cells, unbound.length);
    assert.equal(parity.stand_in_cells, 0);
    assert.equal(parity.gate, null);
    const sealed = parity.cells.find(
      (cell: { cell_id: string }) => cell.cell_id === sealedCell,
    );
    assert.equal(sealed.class, "MATCH_GREEN");
    const fallback = parity.cells.find(
      (cell: { cell_id: string }) => cell.cell_id === fallbackCell,
    );
    assert.equal(fallback.class, "REPLAY_FALLBACK");
    assert.equal(fallback.allowed, false);

    // A gate comparison refuses an interim run however its cells land.
    const gated = await runComparator("--gate", ordinary, compiled);
    assert.equal(gated.code, 1, gated.output);
    assert.match(
      gated.output,
      /gate: the gateway-compiled run was not a gate run/u,
    );
    assert.doesNotMatch(gated.output, /cells ran on stand-ins/u);
    assert.doesNotMatch(gated.output, /cells have no compiled binding/u);
    // A green subset can never stand in for the whole matrix.
    assert.match(
      gated.output,
      /gate: the gateway run covered the non-agent scope, not all/u,
    );
    assert.match(
      gated.output,
      /gate: the gateway-compiled run covered the non-agent scope, not all/u,
    );
    const intersected = await runComparator(
      "--gate",
      "--intersect",
      ordinary,
      compiled,
    );
    assert.equal(intersected.code, 2, intersected.output);
    assert.match(intersected.output, /--intersect compares a subset/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("historical Worker stamps cannot be reinterpreted as compiled runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-legacy-worker-"));
  try {
    const current = await writeRun(root, "current", PILOT.cellIds.map(passRow));
    await stampRunKind(current, "mocked", scopeStamp(PILOT), "worker");
    const historical = await writeRun(
      root,
      "historical",
      PILOT.cellIds.map(passRow),
    );
    for (const scope of [
      undefined,
      { ...scopeStamp(PILOT), slug_source: "legacy-catalogue" },
    ]) {
      await stampRunKind(historical, "record", scope, "worker");
      const result = await runComparator(historical, current);
      assert.notEqual(result.code, 0);
      assert.match(
        result.output,
        /historical legacy target evidence requires its source revision/u,
      );
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("compiled cross-target route parity rejects foreign and differing data-ranked routes", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compiled-routes-"));
  try {
    const scope = await resolveScope("non-agent", {
      environment: {},
      targetKind: "gateway",
    });
    const cell = fixtureValue(
      scope.cells.find(
        (candidate) =>
          candidate.slug === "aa/cheapest" &&
          candidate.protocol === "responses" &&
          candidate.scenario === "non-agent-one-shot",
      ),
    );
    const route = fixtureValue(cellRoute(scope, cell));
    // A member Group holding two deployments, and a deployment of another member.
    const siblings = (groupId: string | undefined) =>
      route.deployments.filter((deployment) => deployment.groupId === groupId);
    const first = fixtureValue(
      route.deployments.find(
        (deployment) => siblings(deployment.groupId).length > 1,
      ),
    );
    const sibling = fixtureValue(
      siblings(first.groupId).find(
        (deployment) => deployment.deploymentId !== first.deploymentId,
      ),
    );
    const other = fixtureValue(
      route.deployments.find(
        (deployment) => deployment.groupId !== first.groupId,
      ),
    );
    const deployments = [first.deploymentId, other.deploymentId];
    const rows = (deployment: string) =>
      scope.cellIds.map((cellId) =>
        JSON.stringify({
          ...JSON.parse(passRow(cellId)),
          serving_routes: cellId === cell.id ? [{ deployment }] : [],
        }),
      );
    const left = await writeRun(root, "left", rows(deployments[0]!));
    const right = await writeRun(root, "right", rows(deployments[0]!));
    await stampRunKind(left, "mocked", scopeStamp(scope), "gateway");
    await stampRunKind(right, "mocked", scopeStamp(scope), "gateway-compiled");
    const matching = await runComparator(left, right);
    assert.equal(matching.code, 0, matching.output);
    assert.match(matching.output, /ROUTE_MATCH=1/u);
    // Every member routing policy is deterministic: even a sibling inside one member Group differs.
    for (const [deployment, expected] of [
      [sibling.deploymentId, "ROUTE_DIFFER"],
      [deployments[1]!, "ROUTE_DIFFER"],
      ["unsealed-deployment", "ROUTE_FOREIGN"],
    ]) {
      await writeRun(root, "right", rows(deployment!));
      const result = await runComparator(left, right);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, new RegExp(`${expected}=1`, "u"));
      const parity = JSON.parse(
        await readFile(
          join(right, "parity.gateway-vs-gateway-compiled.json"),
          "utf8",
        ),
      );
      const compared = parity.cells.find(
        (candidate: { cell_id: string }) => candidate.cell_id === cell.id,
      );
      assert.equal(compared.route.class, expected);
      assert.equal(compared.allowed, false);
      assert.deepEqual(compared.route.left, [deployments[0]]);
      assert.deepEqual(compared.route.right, [deployment]);
    }
    await writeRun(root, "left", scope.cellIds.map(passRow));
    await writeRun(root, "right", rows("unsealed-deployment"));
    const oneSided = await runComparator(left, right);
    assert.equal(oneSided.code, 1, oneSided.output);
    assert.match(oneSided.output, /ROUTE_FOREIGN=1/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("ordinary and phased mocked matrix contracts require deliberate identity intersection", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-matrix-contract-"));
  try {
    const ordinary = await resolveScope("all", {
      environment: {},
      record: true,
    });
    const mocked = await resolveScope("all", { environment: {} });
    const record = await writeRun(
      root,
      "record",
      ordinary.cellIds.map((id) =>
        notReQualified(id) ? deferredRow(id) : passRow(id),
      ),
    );
    const replay = await writeRun(
      root,
      "replay",
      mocked.cellIds.map((id) =>
        notReQualified(id) ? deferredRow(id) : passRow(id),
      ),
    );
    await stampRunKind(record, "record", scopeStamp(ordinary), "worker");
    await stampRunKind(replay, "mocked", scopeStamp(mocked), "worker");
    const incompatible = await runComparator(record, replay);
    assert.equal(incompatible.code, 2, incompatible.output);
    assert.match(incompatible.output, /different matrix contracts/u);
    const intersected = await runComparator("--intersect", record, replay);
    assert.equal(intersected.code, 1, intersected.output);
    assert.match(
      intersected.output,
      new RegExp(
        `NOT_QUALIFIED=${NOT_RE_QUALIFIED.length + NOT_REPRESENTABLE.length}(?!\\d)`,
        "u",
      ),
    );
    const mockedIds = new Set(mocked.cellIds);
    const sharedIds = ordinary.cellIds.filter((id) => mockedIds.has(id)).sort();
    assert.match(
      intersected.output,
      new RegExp(`INTERSECTION.*${sharedIds.length} cells`, "u"),
    );
    const parity = JSON.parse(
      await readFile(join(replay, "parity.json"), "utf8"),
    );
    assert.deepEqual(
      parity.cells.map((cell: { cell_id: string }) => cell.cell_id).sort(),
      sharedIds,
    );
    assert.ok(
      parity.cells.every(
        (cell: { cell_id: string }) =>
          !cell.cell_id.includes("compaction-phased::") &&
          cell.cell_id !==
            "agent-native-compaction::copilot-cli::chat-completions::google/gemini-3.8-flash::strict",
      ),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("cross-target parity allows matching current coverage debt only", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compare-debt-"));
  try {
    const [worker, gateway] = await Promise.all(
      ["worker", "gateway"].map((targetKind) =>
        resolveScope("reasoning-tool", { environment: {}, targetKind }),
      ),
    );
    const debtIds = worker!.cells
      .filter(
        (cell) =>
          reasoningToolReplayDebt(cell, cellRoute(worker!, cell)).length > 0,
      )
      .map((cell) => cell.id);
    const clean = worker!.cellIds.find((cellId) => !debtIds.includes(cellId));
    assert.ok(debtIds.length > 0 && clean !== undefined);
    const debtRow = (cellId: string) =>
      JSON.stringify({
        cell_id: cellId,
        classification: "coverage_debt",
        outcome: "coverage_debt",
        green: false,
        evidence_kind: "recording_coverage_debt",
        gateway_attempted: false,
        provider_dispatched: false,
      });
    const rows = (debt: readonly string[]) =>
      worker!.cellIds.map((cellId) =>
        debt.includes(cellId) ? debtRow(cellId) : passRow(cellId),
      );
    const listed = (parityClass: string, cellId: string) =>
      new RegExp(
        `^  ${parityClass} ROUTE_NONE ${cellId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`,
        "mu",
      );
    const compare = async (left: string[], right: string[]) => {
      const leftRun = await writeRun(root, "worker", left);
      const rightRun = await writeRun(root, "gateway", right);
      await stampRunKind(leftRun, "mocked", scopeStamp(worker!), "worker");
      await stampRunKind(rightRun, "mocked", scopeStamp(gateway!), "gateway");
      return runComparator(leftRun, rightRun);
    };

    const matching = await compare(rows(debtIds), rows(debtIds));
    assert.equal(matching.code, 0, matching.output);
    assert.match(
      matching.output,
      new RegExp(`MATCH_COVERAGE_DEBT=${debtIds.length}(?!\\d)`, "u"),
    );

    const notKnown = await compare(
      rows([...debtIds, clean!]),
      rows([...debtIds, clean!]),
    );
    assert.equal(notKnown.code, 1, notKnown.output);
    assert.match(notKnown.output, listed("MATCH_RED", clean!));

    const oneSided = await compare(rows(debtIds), rows(debtIds.slice(1)));
    assert.equal(oneSided.code, 1, oneSided.output);
    assert.match(oneSided.output, listed("DIFFER", debtIds[0]!));

    const dispatched = rows(debtIds).map((row) =>
      row.replace('"provider_dispatched":false', '"provider_dispatched":true'),
    );
    const realRed = await compare(dispatched, dispatched);
    assert.equal(realRed.code, 1, realRed.output);
    assert.match(
      realRed.output,
      new RegExp(`MATCH_RED=${debtIds.length}(?!\\d)`, "u"),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
