import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { headlessAgentBins } from "../clients/headless-agent-bins.ts";
import { executeHeadlessAgent } from "../clients/headless-agents.ts";
import type { MatrixCell } from "../clients/types.ts";

/**
 * A fake OpenCode that tries each CONNECT target and each path-form request
 * through the proxy its environment names, then exits without a tool turn.
 */
async function fakeAgent(
  root: string,
  targets: readonly string[],
  paths: readonly string[],
) {
  const client = join(root, "fake-opencode.mjs");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { request } from "node:http";
const proxy = new URL(process.env.HTTP_PROXY);
const ask = (options) => new Promise((resolve) => {
  const sent = request({ host: proxy.hostname, port: proxy.port, ...options });
  sent.on("connect", (_response, socket) => { socket.destroy(); resolve(); });
  sent.on("response", (response) => { response.resume(); resolve(); });
  sent.on("error", resolve);
  sent.end();
});
for (const target of ${JSON.stringify(targets)}) await ask({ method: "CONNECT", path: target });
for (const path of ${JSON.stringify(paths)}) await ask({ method: "POST", path });
`,
  );
  await chmod(client, 0o700);
  return client;
}

async function runToolTurn(targets: readonly string[], paths: string[]) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-headless-egress-"));
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    const cell: MatrixCell = {
      id: "agent-tool-turn::opencode::responses::fixture/model::strict",
      scenario: "agent-tool-turn",
      client: "opencode",
      protocol: "responses",
      slug: "fixture/model",
      fidelity: "strict",
      static_limitation: undefined,
    };
    const failure = await executeHeadlessAgent(
      "opencode",
      cell,
      {
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:8787",
        claudeBin: "claude",
        codexBin: "codex",
        contextWindow: 32_000,
        copilotBin: "copilot",
        headlessAgentBins: {
          ...headlessAgentBins({}),
          opencode: await fakeAgent(root, targets, paths),
        },
        requestHeaders: { authorization: "Bearer test-key" },
        stirrupPython: "python",
        temporaryRoot: root,
      },
      home,
      workspace,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error, "the fake never completes the tool");
    return failure.message;
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("a headless agent run that tries to reach anything but loopback fails, naming what it tried", async () => {
  assert.equal(
    await runToolTurn(["telemetry.example.test:443"], []),
    "opencode tried to reach telemetry.example.test:443 outside loopback and its target",
  );
});

test("a request the agent's setup points at the guard is refused without failing the run on egress", async () => {
  assert.equal(
    await runToolTurn([], ["/v1/chat/completions"]),
    "opencode did not complete the required tool turn",
  );
});
