import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { executeCell } from "../clients/index.ts";
import { CODEX_QUIET_ARGS, startEgressGuard } from "../clients/codex-egress.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { errorDetails } from "../report/classify.ts";
import { failureClassification } from "../run/run.ts";
import { fixtureValue } from "./fixture-values.ts";

// What pinned Codex 0.152.0 tries to reach on its own when nothing stops it.
const PHONE_HOME = [
  "chatgpt.com:443",
  "ab.chatgpt.com:443",
  "github.com:443",
  "api.github.com:443",
];

/** A CONNECT through `proxy` to `target`, answered with the proxy's status. */
function connectThrough(proxy: string, target: string) {
  const { hostname, port } = new URL(proxy);
  return new Promise<number | undefined>((resolve, reject) => {
    const connecting = request({
      host: hostname,
      method: "CONNECT",
      path: target,
      port,
    });
    connecting.on("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    connecting.on("error", reject);
    connecting.end();
  });
}

test("the egress guard refuses and records a connection outside loopback, and lets the target through", async () => {
  const local = await startEgressGuard("http://127.0.0.1:8787");
  try {
    assert.equal(
      await connectThrough(local.environment.HTTPS_PROXY, "chatgpt.com:443"),
      403,
    );
    assert.deepEqual(local.attempts(), ["chatgpt.com:443"]);
    assert.equal(local.environment.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(local.environment.no_proxy, local.environment.NO_PROXY);
    assert.match(local.environment.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/u);
  } finally {
    await local.stop();
  }
  const deployed = await startEgressGuard("https://preview.example.test");
  try {
    assert.equal(
      deployed.environment.NO_PROXY,
      "localhost,127.0.0.1,::1,preview.example.test",
    );
  } finally {
    await deployed.stop();
  }
});

/**
 * A fake Codex that records its arguments and tries each of `targets`
 * through the proxy its environment names, then finishes a turn.
 */
async function fakeCodex(root: string, targets: readonly string[]) {
  const client = join(root, "fake-codex.mjs");
  const argv = join(root, "argv.json");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { request } from "node:http";
writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));
const proxy = new URL(process.env.HTTPS_PROXY);
for (const target of ${JSON.stringify(targets)}) {
  await new Promise((resolve) => {
    const connecting = request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: target });
    connecting.on("connect", (_response, socket) => { socket.destroy(); resolve(); });
    connecting.on("error", resolve);
    connecting.end();
  });
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
`,
  );
  await chmod(client, 0o700);
  return { argv, client };
}

async function runToolTurn(targets: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-codex-egress-"));
  try {
    const { argv, client } = await fakeCodex(root, targets);
    const cell = fixtureValue(
      (await buildMatrix()).find(
        (candidate) =>
          candidate.client === "codex-cli" &&
          candidate.scenario === "agent-tool-turn" &&
          candidate.static_limitation === undefined,
      ),
    );
    let failure: unknown;
    try {
      await executeCell(cell, {
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:8787",
        claudeBin: "claude",
        codexBin: client,
        contextWindow: 32_000,
        copilotBin: "copilot",
        requestHeaders: { authorization: "Bearer test-key" },
        stirrupPython: "python",
        temporaryRoot: root,
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "the fake never completes the tool");
    return {
      args: JSON.parse(await readFile(argv, "utf8")) as string[],
      error: failure,
      message: failure.message,
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("a harness Codex run that tries to reach anything but loopback fails as the client's own, naming what it tried", async () => {
  const phoning = await runToolTurn(PHONE_HOME);
  assert.equal(
    phoning.message,
    "Codex tried to reach ab.chatgpt.com:443, api.github.com:443, chatgpt.com:443, github.com:443 outside loopback and its target",
  );
  assert.equal(
    failureClassification(errorDetails(phoning.error), "unknown"),
    "client_execution_failure",
  );
  // Codex is told to start none of that traffic in the first place.
  const quiet = phoning.args.join("\n");
  assert.ok(
    quiet.includes(CODEX_QUIET_ARGS.join("\n")),
    `the quiet switches in order: ${quiet}`,
  );
  // A run that stays on loopback fails, if at all, for its own reason.
  const quietRun = await runToolTurn([]);
  assert.doesNotMatch(quietRun.message, /outside loopback/u);
});
