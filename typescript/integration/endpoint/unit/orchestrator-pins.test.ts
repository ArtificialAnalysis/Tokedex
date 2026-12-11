import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test, vi } from "vitest";

import { enforceClientPinsForRun, readClientPins } from "../clients/pins.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { runMockSession } from "../mock/run-shared.ts";
import { resolveScope } from "../mock/scope.ts";

test("Copilot's version probe selects the installed client used during replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orchestrator-pins-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const cli = join(directory, "copilot");
  const { copilot } = await readClientPins();
  await writeFile(
    cli,
    `#!${process.execPath}\nconst installed = process.env.COPILOT_AUTO_UPDATE === 'false';\nconsole.log(installed ? '${copilot!.version}' : '9.9.9');\n`,
    { mode: 0o755 },
  );
  await enforceClientPinsForRun(["copilot-cli"], {
    environment: {
      AA_ROUTER_COPILOT_BIN: cli,
      AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS: "1",
    },
  });
});

for (const [kind, enforced, matching] of [
  ["mocked", true, false],
  ["mocked", true, true],
  ["mocked", false, false],
  ["record", false, false],
] as const) {
  test(`${kind} orchestrator ${matching ? "accepts the pinned client" : enforced || kind === "record" ? "refuses drift before orchestration" : "permits replay drift without the flag"}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestrator-pins-"));
    const cli = join(directory, "codex");
    const pin = (await readClientPins()).codex!;
    const matrix = await buildMatrix();
    const selected = matrix
      .filter(
        (cell) =>
          cell.client === "codex-cli" && cell.static_limitation === undefined,
      )
      .slice(0, 1);
    const unused = matrix.find(
      (cell) =>
        cell.client === "claude-cli" && cell.static_limitation !== undefined,
    )!;
    const unavailable = matrix.find(
      (cell) =>
        cell.client === "copilot-cli" && cell.static_limitation === undefined,
    )!;
    const cells = [...selected, unused, unavailable];
    const base = await resolveScope("non-agent", {
      targetKind: "gateway",
      environment: {},
    });
    const scope = {
      ...base,
      cells,
      cellIds: cells.map((cell) => cell.id),
      families: new Map(
        cells.map((cell) => [
          cell.id,
          new Set([
            cell.id === unavailable.id
              ? "expected_target_limitation"
              : "semantic_pass_reduced_evidence",
          ]),
        ]),
      ),
    };
    let starts = 0;
    const boundary = new Error("test stopped at proxy setup");
    const signals = ["SIGINT", "SIGTERM"] as const;
    const listeners = signals.map((signal) => process.listeners(signal));
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw boundary;
    });
    try {
      await writeFile(
        cli,
        `#!${process.execPath}\nconsole.log('codex-cli ${matching ? pin.version : "9.9.9"}');\n`,
      );
      await chmod(cli, 0o755);
      const run = () =>
        runMockSession({
          kind,
          scope,
          proxyLabel: "test proxy",
          environment: {
            AA_ROUTER_CODEX_BIN: cli,
            AA_ROUTER_CLAUDE_BIN: join(directory, "unused-claude"),
            AA_ROUTER_COPILOT_BIN: join(directory, "unused-copilot"),
            ...(enforced
              ? { AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS: "1" }
              : {}),
          },
          startProxy: async () => {
            starts++;
            throw boundary;
          },
        });
      if (!matching && (enforced || kind === "record")) {
        await assert.rejects(
          run,
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes('codex: found "codex-cli 9.9.9"') &&
            error.message.includes(`@openai/codex@${pin.version}`),
        );
        assert.equal(
          starts,
          0,
          "drift must refuse before proxy, target or cell setup",
        );
      } else {
        await assert.rejects(run, (error: unknown) => error === boundary);
        assert.equal(
          starts,
          1,
          "accepted versions or an unset replay flag must allow orchestration to start",
        );
      }
    } finally {
      for (const [index, signal] of signals.entries()) {
        for (const listener of process.listeners(signal)) {
          if (!listeners[index]!.includes(listener))
            process.removeListener(signal, listener);
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });
}
