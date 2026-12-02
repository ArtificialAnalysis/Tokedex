import { isReviewRecord } from "../clients/compiled-client-review-witness.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { createClientReviewOracle } from "../clients/compiled-client-review-oracle.ts";
import {
  clientArguments,
  SYNTHETIC_REVIEW_DIFF,
  SYNTHETIC_IMAGE_ONLY_MARKER,
  writeSyntheticImageFixture,
} from "../clients/compiled-client-driver.ts";
import type { Boundary } from "../clients/compiled-client-review-report.ts";

const report = (turn: number) => ({
  boundary: { input: 10, before: false, after: true, expected: false },
  imageMarker: SYNTHETIC_IMAGE_ONLY_MARKER,
  ...(turn === 2 ? { test: { input: 10, expected: false } } : {}),
});
const output = (
  turn: number,
  value: unknown = report(turn),
  tools: boolean = turn === 1,
) =>
  [
    ...(tools
      ? [
          {
            type: "assistant",
            message: { content: [{ type: "tool_use", name: "Read" }] },
          },
        ]
      : []),
    {
      type: "result",
      result: typeof value === "string" ? value : JSON.stringify(value),
    },
  ]
    .map((value) => JSON.stringify(value))
    .join("\n");
const textToolsReport = (
  turn: number,
  boundary: Boundary = {
    input: 10,
    before: false,
    after: true,
    expected: false,
  },
) => ({
  boundary,
  ...(turn === 2 ? { test: { input: 10, expected: false } } : {}),
});

async function textToolsFixture(client: string) {
  const root = await mkdtemp(join(tmpdir(), "aa-review-oracle-text-tools-"));
  const image = await writeSyntheticImageFixture(root);
  const bytes = await readFile(image.imagePath);
  const fixture = {
    diffPath: image.diffPath,
    diffSha256: image.diffSha256,
    imagePath: image.imagePath,
    image: { bytes: image.bytes, mime: image.mime, sha256: image.sha256 },
  };
  const route =
    client === "claude"
      ? {
          client,
          providerDialectId: "anthropic.messages",
          upstreamModelId: "claude-sonnet-5",
        }
      : {
          client,
          providerDialectId: "openai.responses",
          upstreamModelId: "gpt-5.6-luna",
        };
  const body = (turn: number, options: TestOptions = {}) => {
    if (client === "claude") {
      const messages = [
        { role: "user", content: "COMPILED_REVIEW_TURN_1" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "diff",
              name: "Read",
              input: { file_path: image.diffPath },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "diff",
              ...(options.badLink ? { is_error: true } : {}),
              content: SYNTHETIC_REVIEW_DIFF,
            },
          ],
        },
      ];
      for (let prior = 1; prior < turn; prior++)
        messages.push(
          {
            role: "assistant",
            content: JSON.stringify(textToolsReport(prior)),
          },
          { role: "user", content: `COMPILED_REVIEW_TURN_${prior + 1}` },
        );
      if (options.lostHistory) messages.shift();
      return { model: route.upstreamModelId, stream: true, messages };
    }
    const input = [
      { role: "user", content: "COMPILED_REVIEW_TURN_1" },
      {
        type: "custom_tool_call",
        namespace: "functions",
        name: "exec",
        call_id: "diff",
        input: `cat ${image.diffPath}`,
      },
      {
        type: "custom_tool_call_output",
        call_id: "diff",
        ...(options.badLink ? { is_error: true } : {}),
        output: SYNTHETIC_REVIEW_DIFF,
      },
    ];
    for (let prior = 1; prior < turn; prior++)
      input.push(
        { role: "assistant", content: JSON.stringify(textToolsReport(prior)) },
        { role: "user", content: `COMPILED_REVIEW_TURN_${prior + 1}` },
      );
    if (options.lostHistory) input.shift();
    return { model: route.upstreamModelId, stream: true, input };
  };
  const outputFor = (turn: number, options: TestOptions = {}) =>
    client === "claude"
      ? output(
          turn,
          textToolsReport(turn, options.boundary),
          !options.failedTool && turn === 1,
        ) +
        (options.failedTool
          ? `\n${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: true }] } })}`
          : "")
      : [
          ...(turn === 1
            ? [{ type: "item.completed", item: { type: "tool_call" } }]
            : []),
          ...(options.failedTool
            ? [
                {
                  type: "item.completed",
                  item: { type: "command_execution", exit_code: 1 },
                },
              ]
            : []),
          {
            type: "item.completed",
            item: {
              type: "agent_message",
              text: JSON.stringify(textToolsReport(turn, options.boundary)),
            },
          },
        ]
          .map((value) => JSON.stringify(value))
          .join("\n");
  const observe = async (oracle: Oracle, turn: number, options?: TestOptions) =>
    oracle.observeNativeRequest(
      new Request(
        client === "claude"
          ? "https://api.anthropic.com/v1/messages"
          : "https://api.openai.com/v1/responses",
        { method: "POST", body: JSON.stringify(body(turn, options)) },
      ),
    );
  const make = () =>
    createClientReviewOracle({ client, route, fixture, profile: "text-tools" });
  const validate = (oracle: Oracle, turn: number, options: TestOptions = {}) =>
    oracle.validateClientTurn({
      client,
      reviewProfile: options.reviewProfile ?? "text-tools",
      turn,
      sessionId: "text-tools-session",
      output: outputFor(turn, options),
      turnRange: { start: turn - 1, end: turn },
    });
  return {
    bytes,
    close: () => rm(root, { recursive: true, force: true }),
    make,
    observe,
    validate,
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aa-review-oracle-"));
  const image = await writeSyntheticImageFixture(root);
  const bytes = await readFile(image.imagePath);
  const route = {
    client: "claude",
    providerDialectId: "anthropic.messages",
    upstreamModelId: "claude-sonnet-5",
  };
  const data = {
    diffPath: image.diffPath,
    diffSha256: image.diffSha256,
    imagePath: image.imagePath,
    image: { bytes: image.bytes, mime: image.mime, sha256: image.sha256 },
  };
  const body = () => ({
    model: "claude-sonnet-5",
    stream: true,
    messages: [
      { role: "user", content: "COMPILED_REVIEW_TURN_1" },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "diff",
            name: "Read",
            input: { file_path: image.diffPath },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "diff",
            content: SYNTHETIC_REVIEW_DIFF,
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "image",
            name: "Read",
            input: { file_path: image.imagePath },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "image",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: bytes.toString("base64"),
                },
              },
            ],
          },
        ],
      },
    ],
  });
  const make = () =>
    createClientReviewOracle({ client: "claude", route, fixture: data });
  const observe = (oracle: Oracle, value: ReturnType<typeof body> = body()) =>
    oracle.observeNativeRequest(
      new Request("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify(value),
      }),
    );
  const turn = (number: number, text: string = output(number)) => ({
    client: "claude",
    reviewProfile: "image",
    turn: number,
    sessionId: "session",
    output: text,
    turnRange: { start: number - 1, end: number },
  });
  return {
    make,
    body,
    observe,
    turn,
    image,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("semantic oracle requires observed linked native facts and retained three-turn state", async () => {
  const f = await fixture();
  try {
    const oracle = f.make();
    for (let number = 1; number <= 3; number++) {
      const body = f.body();
      for (let prior = 1; prior < number; prior++)
        body.messages.push(
          { role: "assistant", content: JSON.stringify(report(prior)) },
          { role: "user", content: `COMPILED_REVIEW_TURN_${prior + 1}` },
        );
      await f.observe(oracle, body);
      assert.doesNotThrow(() => oracle.validateClientTurn(f.turn(number)));
    }
    assert.ok(
      !JSON.stringify(oracle.nativeObservations).includes(
        SYNTHETIC_IMAGE_ONLY_MARKER,
      ),
    );
    assert.ok(
      !JSON.stringify(oracle.nativeObservations).includes(f.image.diffPath),
    );
    const args = clientArguments(
      "claude",
      {
        providerMode: "controller-owned-provider-transport",
        baseUrl: "http://127.0.0.1",
        route: { publicModelId: "claude-sonnet-5" },
      },
      "session",
      0,
      f.image,
    );
    assert.ok(
      !args.some((value) => value.includes(SYNTHETIC_IMAGE_ONLY_MARKER)),
    );
    assert.ok(
      !args.some(
        (value) =>
          value.includes('"input":10') || value.includes('"after":true'),
      ),
    );
  } finally {
    await f.close();
  }
});

test("valid-looking reports cannot replace native image/tool evidence or a correct answer", async () => {
  const f = await fixture();
  try {
    for (const [mutate, text, code] of [
      [
        (body) => {
          body.messages.pop();
        },
        output(1),
        "client-native-evidence-invalid",
      ],
      [
        (body) => {
          contentPart(body.messages[2].content).is_error = true;
        },
        output(1),
        "client-native-evidence-invalid",
      ],
      [
        () => {},
        output(1, { ...report(1), imageMarker: "wrong" }),
        "client-review-semantics-invalid",
      ],
      [
        () => {},
        output(1, "unstructured prose"),
        "client-output-format-invalid",
      ],
      [() => {}, output(1, report(1), false), "client-review-tool-use-invalid"],
    ] as [(body: ReturnType<typeof f.body>) => void, string, string][]) {
      const oracle = f.make();
      const body = f.body();
      mutate(body);
      await f.observe(oracle, body);
      assert.throws(
        () => oracle.validateClientTurn(f.turn(1, text)),
        (error) => isReviewRecord(error) && error.code === code,
      );
    }
  } finally {
    await f.close();
  }
});

test("later rereads, lost native history, changed sessions and skipped turns reject", async () => {
  const f = await fixture();
  try {
    for (const mode of ["reread", "history", "replay", "session", "turn"]) {
      const oracle = f.make();
      await f.observe(oracle);
      oracle.validateClientTurn(f.turn(1));
      const body = f.body();
      if (mode === "history") body.messages.shift();
      if (mode !== "replay")
        body.messages.push(
          { role: "assistant", content: JSON.stringify(report(1)) },
          { role: "user", content: "COMPILED_REVIEW_TURN_2" },
        );
      await f.observe(oracle, body);
      const next = f.turn(2, output(2, report(2), mode === "reread"));
      if (mode === "session") next.sessionId = "other";
      if (mode === "turn") next.turn = 3;
      assert.throws(
        () => oracle.validateClientTurn(next),
        (error) =>
          isReviewRecord(error) &&
          [
            "client-review-history-invalid",
            "client-review-tool-use-invalid",
          ].some((code) => code === error.code),
      );
    }
  } finally {
    await f.close();
  }
});

test("text-tools oracle rejects incorrect boundary, lost history, broken links, and failed tools for both clients", async () => {
  for (const client of ["claude", "codex"]) {
    const f = await textToolsFixture(client);
    try {
      for (const [name, nativeOptions, outputOptions, code] of [
        [
          "boundary",
          {},
          {
            boundary: { input: 9, before: false, after: true, expected: false },
          },
          "client-review-semantics-invalid",
        ],
        [
          "history",
          { lostHistory: true },
          {},
          "client-native-evidence-invalid",
        ],
        ["link", { badLink: true }, {}, "client-native-evidence-invalid"],
        ["tool", {}, { failedTool: true }, "client-review-tool-use-invalid"],
      ] as [string, TestOptions, TestOptions, string][]) {
        const oracle = f.make();
        await f.observe(oracle, 1, nativeOptions);
        assert.throws(
          () => f.validate(oracle, 1, outputOptions),
          (error) => isReviewRecord(error) && error.code === code,
          `${client} ${name}`,
        );
      }
    } finally {
      await f.close();
    }
  }
});

export type Oracle = ReturnType<typeof createClientReviewOracle>;
export type TestOptions = {
  badLink?: boolean;
  lostHistory?: boolean;
  boundary?: Boundary;
  failedTool?: boolean;
  reviewProfile?: string;
};
function contentPart(content: unknown): Record<string, unknown> {
  assert.ok(Array.isArray(content));
  const part = content[0];
  assert.ok(part !== null && typeof part === "object");
  return part;
}
