import assert from "node:assert/strict";
import {
  recordSelectionFrom,
  selectRecordCells,
} from "./config/record-selection.ts";

import { cellOrderFrom, orderedCells } from "./config/cell-order.ts";
import { reportOnlyCellsFrom } from "./config/report-only.ts";
import { APPROVED_PARITY_EXCEPTION } from "./report/classify.ts";
import { buildMatrix, matrixContractFrom } from "./matrix/cells.ts";
import { readCatalogue } from "./config/catalogue.ts";
import { buildContinuationLossCells } from "./matrix/continuation-loss-cells.ts";
import { buildFaultCells } from "./matrix/fault-cells.ts";
import {
  buildDirectGroupCells,
  DIRECT_GROUP_DELAY_SCENARIO,
  DIRECT_GROUPS_ENV,
} from "./matrix/direct-group-cells.ts";
import {
  buildDirectRecordCells,
  DIRECT_RECORD_ENV,
} from "./matrix/direct-record-cells.ts";
import {
  buildFableRecordCells,
  FABLE_RECORD_ENV,
} from "./matrix/fable-record-cells.ts";
import {
  buildProviderPinCells,
  PROVIDER_PIN_ENV,
} from "./matrix/provider-pin-cells.ts";
import {
  indexGroupsRecordPlan,
  INDEX_GROUPS_RECORD_ENV,
} from "./matrix/index-groups-record-cells.ts";
import { PREFLIGHT_CHECKS } from "./run/preflight-checks.ts";
import { REQUIRED_CLIENTS } from "./run/run.ts";
import type { prepareEndpointIntegrationRun } from "./run/run.ts";
import type { RouterPreflightAssertion } from "./run/types.ts";
import type { MatrixCell } from "./matrix/cells.ts";

type Suite = (name: string, body: () => void) => void;
type Case = (
  name: string,
  body: (context: { skip: (reason: string) => void }) => void | Promise<void>,
) => void;

export interface EndpointSuiteBindings {
  beforeAll: (body: () => Promise<void>) => void;
  afterAll: (body: () => Promise<void>) => void;
  describe: Suite & { sequential: Suite };
  test: Case & { concurrent: Case };
}

export async function registerEndpointIntegrationSuite(
  prepareRun: () => ReturnType<typeof prepareEndpointIntegrationRun>,
  { beforeAll, afterAll, describe, test }: EndpointSuiteBindings,
  preflightAssertions: readonly RouterPreflightAssertion[] = PREFLIGHT_CHECKS,
  suppliedCells?: readonly MatrixCell[],
) {
  const selection = recordSelectionFrom(process.env);
  const cells = orderedCells(
    selectRecordCells(
      suppliedCells ??
        (process.env[INDEX_GROUPS_RECORD_ENV] === "1"
          ? indexGroupsRecordPlan(readCatalogue(undefined, "routes")).cells
          : await buildMatrix({
              contract: matrixContractFrom(process.env),
              slugs: selection?.slugs,
            })),
      selection,
    ),
    cellOrderFrom(process.env),
  );
  const reportOnly = reportOnlyCellsFrom(process.env);

  let run: Awaited<ReturnType<typeof prepareEndpointIntegrationRun>>;

  beforeAll(async () => {
    run = await prepareRun();
  });

  afterAll(async () => {
    const lifecycleErrors = run?.lifecycleErrors() ?? [];
    await run?.finalize();
    if (lifecycleErrors.length > 0) {
      throw new Error(
        `endpoint integration prerequisites failed:\n${lifecycleErrors.join("\n")}`,
      );
    }
  });

  describe.sequential("endpoint preflight", () => {
    for (const { name } of preflightAssertions) {
      test(name, ({ skip }) => {
        const check = run.preflightCheck(name);
        if (check === undefined) {
          skip(`${name} does not apply to ${run.target.protocol} targets`);
          return;
        }
        assert.equal(check?.ok, true, check?.error ?? `${name} failed`);
      });
    }
  });

  describe.sequential("native client prerequisites", () => {
    for (const client of REQUIRED_CLIENTS) {
      test(client, async ({ skip }) => {
        if (!run.requiredClients.has(client)) {
          skip(`${client} does not apply to ${run.target.protocol} targets`);
          return;
        }
        assert.notEqual(await run.ensureClient(client), undefined);
      });
    }
  });

  // Fault cells replay injected provider faults, so only the mocked fault
  // scope runs them; they sit outside the ordinary matrix and its hash.
  describe("fault-injection scenarios", () => {
    for (const cell of buildFaultCells()) {
      test.concurrent(cell.id, async ({ skip }) => {
        if (run.faultLedgerOrigin === undefined) {
          skip("fault cells run only in the mocked fault scope");
          return;
        }
        const result = await run.executeFault(cell);
        if (result.blocked) {
          skip(result.row.reason);
          return;
        }
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  // Lifecycle controls restart or replace one owned gateway, so these cells share
  // no concurrent serving state and never join the ordinary matrix contract.
  describe.sequential("continuation loss scenarios", () => {
    for (const cell of buildContinuationLossCells()) {
      test(cell.id, async ({ skip }) => {
        if (run.continuationControlUrl === undefined) {
          skip("continuation loss runs only in its isolated mocked scope");
          return;
        }
        const result = await run.executeContinuationLoss(cell);
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  describe.sequential("direct Group scenarios", () => {
    for (const cell of buildDirectGroupCells()) {
      test(cell.id, async ({ skip }) => {
        if (process.env[DIRECT_GROUPS_ENV] !== "1") {
          skip("direct Groups run only in their isolated mocked scope");
          return;
        }
        const result =
          cell.scenario === DIRECT_GROUP_DELAY_SCENARIO
            ? await run.executeDirectGroupDelay(cell)
            : await run.execute(cell);
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  describe.sequential("Fable recording scenarios", () => {
    for (const cell of buildFableRecordCells()) {
      test(cell.id, async ({ skip }) => {
        if (process.env[FABLE_RECORD_ENV] !== "1") {
          skip("Fable recording runs only in its approved record scope");
          return;
        }
        const result = await run.execute(cell);
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  describe.sequential("refreshed direct Group scenarios", () => {
    for (const cell of buildDirectRecordCells()) {
      test(cell.id, async ({ skip }) => {
        if (process.env[DIRECT_RECORD_ENV] !== "1") {
          skip("refreshed direct Groups run only in their record scope");
          return;
        }
        const result = await run.execute(cell);
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  describe.sequential("provider pin scenarios", () => {
    for (const cell of buildProviderPinCells()) {
      test(cell.id, async ({ skip }) => {
        if (process.env[PROVIDER_PIN_ENV] !== "1") {
          skip("provider-pinned cells run only in their own scope");
          return;
        }
        const result = await run.execute(cell);
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });

  // Real recording clients share one approval and recorder reservation boundary.
  // Like the Fable recording suite, run them serially; ordinary replay stays concurrent.
  const matrixSuite =
    process.env[INDEX_GROUPS_RECORD_ENV] === "1"
      ? describe.sequential
      : describe;
  const matrixCase =
    process.env[INDEX_GROUPS_RECORD_ENV] === "1" ? test : test.concurrent;
  matrixSuite("representative endpoint matrix", () => {
    for (const cell of cells) {
      if (cell.static_limitation !== undefined) {
        matrixCase(cell.id, async ({ skip }) => {
          const row = await run.recordStatic(cell);
          skip(row.reason);
        });
        continue;
      }

      matrixCase(cell.id, async ({ skip }) => {
        const result = await run.execute(cell);
        if (process.env[INDEX_GROUPS_RECORD_ENV] === "1") {
          assert.equal(result.blocked, false, result.row.reason);
          assert.equal(
            result.row.outcome,
            "semantic_pass_reduced_evidence",
            result.row.reason,
          );
          assert.equal(result.row.green, true, result.row.reason);
          return;
        }
        if (result.blocked) {
          skip(result.row.reason);
          return;
        }
        if (reportOnly.has(cell.id)) {
          skip(`report-only: ${result.row.classification}`);
          return;
        }
        if (result.row.outcome === APPROVED_PARITY_EXCEPTION) {
          skip(`approved parity exception: ${result.row.reason}`);
          return;
        }
        assert.equal(
          result.row.green,
          true,
          `${result.row.classification}: ${result.row.reason}`,
        );
      });
    }
  });
}
