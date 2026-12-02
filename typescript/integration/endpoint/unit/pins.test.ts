import assert from "node:assert/strict";
import { test } from "vitest";

import {
  assertClientPins,
  clientBinaries,
  enforceClientPins,
  pinsEnforced,
  readClientPins,
} from "../clients/pins.ts";

test("the committed pins name an npm package and a version per agent client", async () => {
  const pins = await readClientPins();
  assert.deepEqual(Object.keys(pins).sort(), ["claude", "codex", "copilot"]);
  for (const pin of Object.values(pins)) {
    assert.match(pin.package, /^@[a-z0-9-]+\/[a-z0-9-]+$/u);
    assert.match(pin.version, /^\d+\.\d+\.\d+$/u);
  }
});

test("pin enforcement is opt-in and compares the reported version lines", async () => {
  assert.equal(pinsEnforced({}), false);
  assert.equal(
    pinsEnforced({ AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS: "1" }),
    true,
  );
  const pins = {
    codex: { package: "@openai/codex", version: "0.1.0" },
    claude: { package: "@anthropic-ai/claude-code", version: "2.0.0" },
  };
  assertClientPins({ codex: "codex-cli 0.1.0", curl: "curl 8.7.1" }, pins);
  assert.throws(
    () => assertClientPins({ codex: "codex-cli 0.2.0" }, pins),
    /codex: found "codex-cli 0.2.0", pinned @openai\/codex@0\.1\.0/u,
  );
  assert.throws(
    () => assertClientPins({ claude: undefined }, pins),
    /claude: found null/u,
  );
  for (const version of ["0.1.01", "0.1.0-beta", "0.1.0.1", "2.0.1.0"]) {
    assert.throws(
      () => assertClientPins({ codex: `codex-cli ${version}` }, pins),
      /codex: found/u,
    );
  }
  // Not enforced: drift is tolerated and recorded by the run as usual.
  await enforceClientPins(
    { codex: "codex-cli 9.9.9" },
    {
      AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
    },
  );
});

test("pin enforcement accepts each pinned client's real version output", async () => {
  const pins = await readClientPins();
  assertClientPins(
    {
      codex: `codex-cli ${pins.codex!.version}`,
      claude: `${pins.claude!.version} (Claude Code)`,
      copilot: `GitHub Copilot CLI ${pins.copilot!.version}.`,
    },
    pins,
  );
});

test("client binary resolution uses defaults and environment overrides", () => {
  assert.deepEqual(clientBinaries({}), {
    codexBin: "codex",
    claudeBin: "claude",
    copilotBin: "copilot",
  });
  assert.deepEqual(
    clientBinaries({
      AA_ROUTER_CODEX_BIN: "/fixture/codex",
      AA_ROUTER_CLAUDE_BIN: "/fixture/claude",
      AA_ROUTER_COPILOT_BIN: "/fixture/copilot",
    }),
    {
      codexBin: "/fixture/codex",
      claudeBin: "/fixture/claude",
      copilotBin: "/fixture/copilot",
    },
  );
});
