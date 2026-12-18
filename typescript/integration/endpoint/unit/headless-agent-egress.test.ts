import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { headlessAgentBins } from "../clients/headless-agent-bins.ts";
import { executeHeadlessAgent } from "../clients/headless-agents.ts";
import type { MatrixCell } from "../clients/types.ts";

/**
 * A fake agent that tries each CONNECT target and each path-form request
 * through the proxy its environment names, then exits without a tool turn.
 */
async function fakeAgent(
  root: string,
  targets: readonly string[],
  paths: readonly string[],
) {
  const client = join(root, "fake-agent.mjs");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { request } from "node:http";
import { writeFile } from "node:fs/promises";
await writeFile("cline-trust", process.env.CLINE_TRUST_WORKSPACE ?? "");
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

async function runToolTurn(
  targets: readonly string[],
  paths: string[],
  client: "opencode" | "cline" = "opencode",
) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-headless-egress-"));
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    const protocol = client === "cline" ? "chat-completions" : "responses";
    const cell: MatrixCell = {
      id: `agent-tool-turn::${client}::${protocol}::fixture/model::strict`,
      scenario: "agent-tool-turn",
      client,
      protocol,
      slug: "fixture/model",
      fidelity: "strict",
      static_limitation: undefined,
    };
    const failure = await executeHeadlessAgent(
      client,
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
          [client]: await fakeAgent(root, targets, paths),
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
    assert.equal(
      await readFile(join(workspace, "cline-trust"), "utf8"),
      client === "cline" ? "1" : "",
    );
    return failure.message;
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("Cline trusts its temporary workspace for a headless tool turn", async () => {
  assert.equal(
    await runToolTurn([], [], "cline"),
    "cline did not complete the required tool turn",
  );
});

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
