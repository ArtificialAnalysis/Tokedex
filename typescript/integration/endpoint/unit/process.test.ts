import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, test } from "vitest";

import {
  AgentCliSmokeError,
  runProcess,
  smokeEnvironment,
  timedOutMessage,
} from "../clients/process.ts";
import type {
  ProcessChild,
  CapturedProcessOutput,
} from "../clients/process.ts";

test("endpoint integration inherits only allowlisted runtime variables", () => {
  const environment = smokeEnvironment({
    AA_ROUTER_CODEX_BIN: "/tmp/codex",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    CUSTOM_PASSWORD: "custom-secret",
    DATABASE_URL: "postgres://credential",
    GH_TOKEN: "github-secret",
    HOME: "/safe/home",
    HTTPS_PROXY: "http://proxy.invalid",
    OPENAI_API_KEY: "openai-secret",
    PATH: "/safe/path",
    PGPASSWORD: "postgres-secret",
    REDIS_URL: "redis://credential",
    TMPDIR: "/safe/tmp",
    UNRELATED_VALUE: "not-required-by-the-smoke",
  });
  assert.deepEqual(environment, {
    CI: "true",
    HOME: "/safe/home",
    NO_PROXY: "localhost,127.0.0.1,::1",
    OTEL_SDK_DISABLED: "true",
    PATH: "/safe/path",
    TMPDIR: "/safe/tmp",
    no_proxy: "localhost,127.0.0.1,::1",
  });
});

test("endpoint integration subprocess errors redact the bearer and await interruption", async () => {
  const bearer = `aar_dev_np.devh_${"a".repeat(32)}.${"b".repeat(43)}`;
  await assert.rejects(
    runProcess(
      process.execPath,
      [
        "-e",
        'require("node:fs").writeSync(2, process.env.SMOKE_SECRET); process.exit(3)',
      ],
      {
        env: { ...smokeEnvironment(), SMOKE_SECRET: bearer },
        secrets: [bearer],
      },
    ),
    (error) => {
      assert.ok(error instanceof AgentCliSmokeError);
      assert.match(error.message, /\[redacted\]/);
      assert.equal(error.message.includes(bearer), false);
      return true;
    },
  );

  const controller = new AbortController();
  const interrupted = runProcess(
    process.execPath,
    ["-e", "setInterval(() => undefined, 1000)"],
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(interrupted, /was interrupted/);
});

test("endpoint integration process cleanup tolerates a child error before abort setup", async () => {
  const child: ProcessChild = {
    kill: () => true,
    once(event, listener) {
      if (event === "error") {
        const errorListener = listener as (error: Error) => void;
        errorListener(new Error("immediate child failure"));
      }
      return child;
    },
  };
  await assert.rejects(
    runProcess("fake-agent", [], {
      spawnProcess: () => child,
    }),
    (error) => {
      assert.ok(error instanceof AgentCliSmokeError);
      assert.equal(
        error.message,
        "could not start fake-agent: immediate child failure",
      );
      return true;
    },
  );
});

describe("endpoint integration stop paths settle after bounded process cleanup", () => {
  type FakeChild = EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: (signal?: NodeJS.Signals) => boolean;
  };
  const cases: {
    expected: RegExp;
    name: string;
    start: (child: FakeChild, controller: AbortController) => void;
  }[] = [
    {
      expected: /was interrupted/,
      name: "abort",
      start(_child, controller) {
        controller.abort();
      },
    },
    {
      expected: /exceeded the bounded smoke output limit/,
      name: "output limit",
      start(child) {
        child.stdout.write(Buffer.alloc(2));
      },
    },
    {
      expected: /timed out/,
      name: "timeout",
      start() {},
    },
  ];
  for (const testCase of cases) {
    test(testCase.name, async () => {
      const kills: (NodeJS.Signals | undefined)[] = [];
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill(signal?: NodeJS.Signals) {
          kills.push(signal);
          return true;
        },
      });
      const controller = new AbortController();
      const running = runProcess("fake-agent", [], {
        maxOutputBytes: 1,
        processTimeoutMs: 10,
        shutdownTimeoutMs: 10,
        signal: controller.signal,
        spawnProcess: () => child,
      });
      testCase.start(child, controller);
      await assert.rejects(running, testCase.expected);
      assert.deepEqual(kills, ["SIGTERM", "SIGKILL"]);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
    });
  }
});

test("endpoint integration interruption terminates descendants retaining stdio", async () => {
  const helperSource = `
    process.on("SIGTERM", () => undefined);
    require("node:fs").writeSync(1, "HELPER_READY:" + String(process.pid) + "\\n");
    setInterval(() => undefined, 1_000);
  `;
  const parentSource = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => undefined);
    spawn(process.execPath, ["-e", ${JSON.stringify(helperSource)}], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    setInterval(() => undefined, 1_000);
  `;
  const controller = new AbortController();
  let helperPid: number | undefined;
  let readyOutput = "";
  const { promise: ready, resolve: resolveReady } = Promise.withResolvers();
  const running = runProcess(process.execPath, ["-e", parentSource], {
    shutdownTimeoutMs: 50,
    signal: controller.signal,
    spawnProcess(command, args, options) {
      const child = spawn(command, args, options);
      assert.ok(child.stdout);
      child.stdout.on("data", (chunk) => {
        readyOutput += chunk.toString("utf8");
        const match = readyOutput.match(/HELPER_READY:([0-9]+)/);
        if (match !== null) {
          helperPid = Number(match[1]);
          resolveReady(undefined);
        }
      });
      return child;
    },
  });
  const exists = () => {
    if (helperPid === undefined || !Number.isInteger(helperPid)) return false;
    try {
      process.kill(helperPid, 0);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH")
        return false;
      throw error;
    }
  };
  try {
    let readinessTimeout;
    try {
      await Promise.race([
        ready,
        new Promise((_, reject) => {
          readinessTimeout = setTimeout(
            () => reject(new Error("helper did not start")),
            2_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(readinessTimeout);
    }
    controller.abort();
    let cleanupTimeout;
    try {
      await assert.rejects(
        Promise.race([
          running,
          new Promise((_, reject) => {
            cleanupTimeout = setTimeout(
              () => reject(new Error("process cleanup exceeded its deadline")),
              2_000,
            );
          }),
        ]),
        /was interrupted/,
      );
    } finally {
      clearTimeout(cleanupTimeout);
    }
    for (let attempt = 0; attempt < 20 && exists(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(exists(), false);
  } finally {
    controller.abort();
    await running.catch(() => undefined);
    if (exists() && helperPid !== undefined) process.kill(helperPid, "SIGKILL");
  }
});

test("a timed-out process reports exactly the message Codex's guard matches", async () => {
  await assert.rejects(
    runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
      processTimeoutMs: 50,
    }),
    (error) =>
      error instanceof Error &&
      error.message === timedOutMessage(process.execPath),
  );
});

test("process output capture redacts split secrets and retains separate stdout/stderr on success and error", async () => {
  for (const code of [0, 1]) {
    let captured: CapturedProcessOutput | undefined;
    const running = runProcess(
      process.execPath,
      [
        "-e",
        `process.stdout.write("capture-secret-"); setTimeout(() => { process.stdout.write("placeholder\\n"); process.stderr.write("diagnostic capture-secret-placeholder\\n"); process.exit(${code}); }, 10);`,
      ],
      {
        secrets: ["capture-secret-placeholder"],
        captureOutput: async (output) => {
          captured = output;
        },
      },
    );
    if (code === 0) await running;
    else await assert.rejects(running, AgentCliSmokeError);
    assert.deepEqual(captured, {
      stdout: "[redacted]\n",
      stderr: "diagnostic [redacted]\n",
    });
  }
});

test("process output capture survives an abort and reports evidence write failures", async () => {
  const controller = new AbortController();
  let captured: CapturedProcessOutput | undefined;
  const running = runProcess(
    process.execPath,
    [
      "-e",
      'process.stdout.write("before-abort\\n"); setInterval(() => {}, 1000);',
    ],
    {
      signal: controller.signal,
      captureOutput: (output) => {
        captured = output;
      },
      spawnProcess(command, args, options) {
        const child = spawn(command, args, options);
        child.stdout!.once("data", () => controller.abort());
        return child;
      },
    },
  );
  await assert.rejects(running, /was interrupted/u);
  assert.deepEqual(captured, { stdout: "before-abort\n", stderr: "" });
  await assert.rejects(
    runProcess(process.execPath, ["-e", 'process.stdout.write("ok")'], {
      captureOutput: () => {
        throw new Error("evidence write failed");
      },
    }),
    /evidence write failed/u,
  );
});
