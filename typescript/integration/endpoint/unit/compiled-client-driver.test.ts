import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { readClientPins } from "../clients/pins.ts";
import { CODEX_QUIET_ARGS } from "../clients/codex-egress.ts";
import {
  CLIENT_TURNS,
  SYNTHETIC_IMAGE_ONLY_MARKER,
  SYNTHETIC_IMAGE_SHA256,
  SYNTHETIC_TERMINAL_TEXT,
  assertCompletedClientTurn,
  assertClosedReceipt,
  clientArguments,
  runCompiledClientThreeTurns,
  sessionIdFromCodex,
  sessionIdFromClaude,
} from "../clients/compiled-client-driver.ts";
import type {
  DriverObservation,
  DriverRunOptions,
} from "../clients/compiled-client-driver.ts";

const { codex } = await readClientPins();
const COMMIT = "c".repeat(40);

test("the contained driver configures one public compiled Codex session and resumes it", () => {
  const target = { baseUrl: "http://127.0.0.1:1234" };
  const first = clientArguments("codex", target, undefined, 0, {
    diffPath: "/safe/boundary-check.diff",
    imagePath: "/safe/expected-output.png",
  });
  const resumed = clientArguments("codex", target, "thread_fixture", 1, {
    diffPath: "/safe/boundary-check.diff",
    imagePath: "/safe/expected-output.png",
  });
  assert.ok(first.includes("openai/gpt-5.6-luna"));
  assert.ok(
    first.includes(
      'model_providers.aa_compiled_fixture.name="AA compiled fixture"',
    ),
  );
  assert.ok(
    first.includes("model_providers.aa_compiled_fixture.request_max_retries=0"),
  );
  assert.ok(
    first.includes("model_providers.aa_compiled_fixture.stream_max_retries=0"),
  );
  assert.ok(first.includes("exec"));
  assert.ok(
    first.join("\n").includes(CODEX_QUIET_ARGS.join("\n")),
    "Codex starts none of its own outbound traffic",
  );
  assert.ok(
    first.some((argument) => argument.includes("/safe/boundary-check.diff")),
  );
  assert.ok(
    first.some((argument) => argument.includes("/safe/expected-output.png")),
  );
  assert.ok(
    !first.some((argument) => argument.includes(SYNTHETIC_IMAGE_ONLY_MARKER)),
  );
  assert.match(CLIENT_TURNS[1], /prior finding/u);
  assert.match(CLIENT_TURNS[2], /without rereading/u);
  assert.ok(!first.includes("resume"));
  assert.deepEqual(
    resumed.slice(resumed.indexOf("resume"), resumed.indexOf("resume") + 3),
    ["resume", "--json", "--ignore-rules"],
  );
  assert.ok(resumed.includes("thread_fixture"));
  assert.equal(
    sessionIdFromCodex(
      '{"type":"thread.started","thread_id":"thread_fixture"}\n',
    ),
    "thread_fixture",
  );
  assert.throws(() => sessionIdFromCodex("{}\n"), /resumable session/u);
  assert.equal(
    sessionIdFromClaude('{"session_id":"claude_fixture"}\n'),
    "claude_fixture",
  );
  assert.throws(() => sessionIdFromClaude("{}\n"), /resumable session/u);
  assert.doesNotThrow(() =>
    assertCompletedClientTurn(
      "codex",
      '{"type":"thread.started","thread_id":"thread_fixture"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Synthetic compiled review turn 1 complete."}}\n{"type":"turn.completed"}\n',
      "thread_fixture",
      SYNTHETIC_TERMINAL_TEXT[0],
    ),
  );
  assert.doesNotThrow(() =>
    assertCompletedClientTurn(
      "claude",
      '{"session_id":"claude_fixture"}\n{"type":"result","subtype":"success","result":"Synthetic compiled review turn 1 complete."}\n',
      "claude_fixture",
      SYNTHETIC_TERMINAL_TEXT[0],
    ),
  );
  assert.throws(
    () =>
      assertCompletedClientTurn(
        "codex",
        '{"type":"thread.started","thread_id":"thread_fixture"}\n{"type":"turn.failed"}\n',
        "thread_fixture",
      ),
    /failed terminal event/u,
  );
  assert.throws(
    () =>
      assertCompletedClientTurn(
        "claude",
        '{"session_id":"claude_fixture"}\n',
        "claude_fixture",
      ),
    /completed terminal event/u,
  );
  assert.throws(
    () =>
      assertCompletedClientTurn(
        "codex",
        '{"type":"thread.started","thread_id":"thread_fixture"}\n{"type":"item.completed","item":{"type":"agent_message","content":[{"type":"output_text","text":"Synthetic compiled review turn 1 complete."}]}}\n{"type":"turn.completed"}\n',
        "thread_fixture",
        SYNTHETIC_TERMINAL_TEXT[0],
      ),
    /terminal output/u,
  );
  assert.throws(
    () =>
      assertCompletedClientTurn(
        "claude",
        '{"session_id":"claude_fixture"}\n{"type":"result","subtype":"error","result":"Synthetic compiled review turn 1 complete."}\n',
        "claude_fixture",
        SYNTHETIC_TERMINAL_TEXT[0],
      ),
    /completed terminal event/u,
  );
});

test("the closed receipt requires a linked tool result and exact synthetic image bytes", () => {
  const image = {
    bytes: 449,
    mime: "image/png",
    sha256: SYNTHETIC_IMAGE_SHA256,
  };
  const observation = (overrides: Partial<DriverObservation>) => ({
    cache: { keySha256: "a".repeat(64) },
    continuation: true,
    model: "gpt-5.6-luna",
    stream: true,
    targetId: "openai.responses",
    toolCallIds: [],
    toolResultIds: [],
    ...overrides,
  });
  const observations: DriverObservation[] = [
    observation({ continuation: false, image, toolCallIds: ["tool_1"] }),
    observation({ toolCallIds: ["tool_1"], toolResultIds: ["tool_1"] }),
    observation({}),
    observation({}),
  ];
  const ranges = [
    { start: 0, end: 2 },
    { start: 2, end: 3 },
    { start: 3, end: 4 },
  ];
  assert.doesNotThrow(() =>
    assertClosedReceipt({
      client: "codex",
      image,
      observations,
      sessionId: "thread_fixture",
      turnRanges: ranges,
    }),
  );
  assert.throws(
    () =>
      assertClosedReceipt({
        client: "codex",
        image,
        observations: observations.map((value) => ({
          ...value,
          toolResultIds: [],
        })),
        sessionId: "thread_fixture",
        turnRanges: ranges,
      }),
    /tool call\/result linkage/u,
  );
  assert.throws(
    () =>
      assertClosedReceipt({
        client: "codex",
        image,
        observations: [...observations, observations[3]],
        sessionId: "thread_fixture",
        turnRanges: [
          { start: 0, end: 2 },
          { start: 2, end: 3 },
          { start: 3, end: 5 },
        ],
      }),
    /bounded native request sequence/u,
  );
  for (const lostHistoryTurn of [2, 3]) {
    assert.throws(
      () =>
        assertClosedReceipt({
          client: "codex",
          image,
          observations: observations.map((value, index) =>
            index === lostHistoryTurn
              ? { ...value, continuation: false }
              : value,
          ),
          sessionId: "thread_fixture",
          turnRanges: ranges,
        }),
      /without prior native fixture state/u,
      `lost history in turn ${lostHistoryTurn + 1} must reject the receipt`,
    );
  }
});

test("the driver runs three contained review turns and removes its fixture", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-router-compiled-driver-"));
  let stopped = false;
  const calls: {
    command: string;
    args: string[];
    options: DriverRunOptions;
  }[] = [];
  const image = {
    bytes: 449,
    mime: "image/png",
    sha256: SYNTHETIC_IMAGE_SHA256,
  };
  const target = {
    baseUrl: "http://127.0.0.1:1234",
    bearer:
      "aar_dev_np.devh_0123456789abcdef0123456789abcdef.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    compiledAuthority: {
      contentDigest: `sha256:${"a".repeat(64)}`,
      revision: `sha256:${"b".repeat(64)}`,
    },
    nativeObservations: [] as DriverObservation[],
    sourceCommit: COMMIT,
    stop: async () => {
      stopped = true;
    },
  };
  const scriptedObservations = [
    {
      cache: { keySha256: "a".repeat(64) },
      image,
      model: "gpt-5.6-luna",
      continuation: false,
      stream: true,
      targetId: "openai.responses",
      toolCallIds: ["tool_1"],
      toolResultIds: [],
    },
    {
      cache: { keySha256: "a".repeat(64) },
      model: "gpt-5.6-luna",
      continuation: true,
      stream: true,
      targetId: "openai.responses",
      toolCallIds: ["tool_1"],
      toolResultIds: ["tool_1"],
    },
    {
      cache: { keySha256: "a".repeat(64) },
      model: "gpt-5.6-luna",
      continuation: true,
      stream: true,
      targetId: "openai.responses",
      toolCallIds: [],
      toolResultIds: [],
    },
    {
      cache: { keySha256: "a".repeat(64) },
      model: "gpt-5.6-luna",
      continuation: true,
      stream: true,
      targetId: "openai.responses",
      toolCallIds: [],
      toolResultIds: [],
    },
  ];
  let invocation = 0;
  try {
    const receipt = await runCompiledClientThreeTurns({
      client: "codex",
      command: "codex-pinned-fixture",
      commitSha: COMMIT,
      run: async (command, args, options) => {
        calls.push({ args, command, options });
        if (args[0] === "--version")
          return { output: `codex ${codex.version}\n` };
        target.nativeObservations.push(
          ...scriptedObservations.splice(0, invocation === 0 ? 2 : 1),
        );
        invocation += 1;
        return {
          output: `{"type":"thread.started","thread_id":"thread_fixture"}\n{"type":"item.completed","item":{"type":"agent_message","text":"${SYNTHETIC_TERMINAL_TEXT[invocation - 1]}"}}\n{"type":"turn.completed"}\n`,
        };
      },
      resolveCommit: async () => COMMIT,
      start: async (kind, options) => {
        assert.equal(kind, "compiled-client");
        assert.equal(options.commitSha, COMMIT);
        assert.match(options.fixtureImagePath, /expected-output\.png$/u);
        return target;
      },
      temporaryRoot: root,
    });
    assert.equal(receipt.turns, 3);
    assert.equal(receipt.sessionId, "thread_fixture");
    assert.equal(receipt.reviewProfile, "image");
    assert.equal(receipt.sourceCommit, COMMIT);
    assert.equal(calls.length, 4);
    assert.ok(
      calls.slice(2).every(({ args }) => args.includes("thread_fixture")),
    );
    assert.ok(
      calls
        .slice(1)
        .every(({ options }) => options.secrets?.includes(target.bearer)),
    );
    assert.ok(
      calls.every(({ options }) => options.signal !== undefined),
      "one aggregate signal must bound version and every client invocation",
    );
    assert.equal(
      new Set(calls.map(({ options }) => options.signal)).size,
      1,
      "all client invocations must share the aggregate cancellation signal",
    );
    assert.ok(
      calls
        .slice(1)
        .every(({ options }) =>
          /^http:\/\/127\.0\.0\.1:\d+$/u.test(String(options.env?.HTTPS_PROXY)),
        ),
      "every Codex turn goes out only through the loopback egress guard",
    );
    assert.equal(stopped, true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the driver closes its target after a failed client turn", async () => {
  const root = await mkdtemp(
    join(tmpdir(), "aa-router-compiled-driver-failure-"),
  );
  let stopped = false;
  const signals: (AbortSignal | undefined)[] = [];
  try {
    await assert.rejects(
      runCompiledClientThreeTurns({
        client: "codex",
        command: "codex-pinned-fixture",
        resolveCommit: async () => COMMIT,
        run: async (_command, args, options) => {
          signals.push(options.signal);
          if (args[0] === "--version")
            return { output: `codex ${codex.version}\n` };
          return {
            output:
              '{"type":"thread.started","thread_id":"thread_fixture"}\n{"type":"turn.failed"}\n',
          };
        },
        start: async () => ({
          baseUrl: "http://127.0.0.1:1234",
          bearer: "synthetic",
          nativeObservations: [] as DriverObservation[],
          sourceCommit: COMMIT,
          stop: async () => {
            stopped = true;
          },
        }),
        temporaryRoot: root,
      }),
      /failed terminal event/u,
    );
    assert.equal(
      stopped,
      true,
      "target stop must run from the driver's finally block",
    );
    assert.equal(
      new Set(signals).size,
      1,
      "failure still shares the aggregate signal",
    );
    assert.equal(signals[0]?.aborted, true, "cleanup aborts outstanding work");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the driver refuses a caller-supplied commit that differs from the checkout", async () => {
  await assert.rejects(
    runCompiledClientThreeTurns({
      client: "codex",
      command: "never-runs",
      commitSha: COMMIT,
      resolveCommit: async () => "d".repeat(40),
      start: async () => {
        throw new Error("must not start a target for an unverified source");
      },
      temporaryRoot: tmpdir(),
    }),
    /differs from the verified checkout/u,
  );
});
