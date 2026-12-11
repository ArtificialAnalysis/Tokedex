import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";

import { format } from "prettier";

import { COPILOT_SHELL_TOOL } from "../config/client-tools.ts";
import { CHAT_SUMMARY_TOOL_CHOICE_LIMITATION } from "../mock/chat-summary-limitation.ts";
import {
  FIXTURES_ROOT,
  FIXTURE_SCHEMA,
  assertNoSecrets,
  canonicalStringify,
  fixturePath,
  loadFixture,
} from "../mock/fixtures.ts";
import { generateFixtures } from "./recorded-fixture-generator.ts";
import { generateFixtures as generateWithAuthority } from "../mock/generate-fixtures.ts";
import {
  checkFixtures,
  pruneFixtures,
  type FixtureAuthority,
} from "../mock/fixture-authority.ts";
import {
  limitationTrigger,
  rowServesKey,
  truncatedResponse,
} from "../mock/generate-fixtures.ts";
import { serveFixture } from "../mock/template.ts";
import type { FixtureBody } from "../mock/types.ts";

const ONE_SHOT = { key: "one-shot", provider: "openai", wire: "responses" };

const syntheticAuthority: FixtureAuthority = {
  deployments: [
    {
      providerId: "anthropic",
      upstreamModelId: "synthetic-upstream",
      operations: [{ providerDialectId: "anthropic.messages" }],
    },
    {
      providerId: "unsupported",
      upstreamModelId: "synthetic-upstream",
      operations: [{ providerDialectId: "openai.responses" }],
    },
    {
      providerId: "xai",
      upstreamModelId: "synthetic-upstream",
      operations: [{ providerDialectId: "unsupported" }],
    },
    {
      providerId: "xai",
      upstreamModelId: "synthetic-upstream",
      operations: [{ providerDialectId: "openai.responses" }],
    },
  ],
};

test("fixture authority keeps native and thinking keys, diagnoses every orphan without writes, and prunes untouched tuples", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixture-authority-"));
  try {
    const retained = {
      status: 200,
      body: { text: "preserve exactly", nested: [3, 1] },
    };
    const tuples = [
      { provider: "xai", wire: "responses", key: "one-shot" },
      { provider: "openai", wire: "responses", key: "one-shot" },
      { provider: "xai", wire: "chat-completions", key: "one-shot" },
      { provider: "xai", wire: "responses", key: "untouched" },
      { provider: "anthropic", wire: "messages", key: "one-shot" },
      { provider: "unsupported", wire: "responses", key: "one-shot" },
    ];
    const snapshots = new Map<string, string>();
    for (const tuple of tuples) {
      const path = fixturePath(tuple, root);
      await mkdir(dirname(path), { recursive: true });
      const raw = JSON.stringify({
        schema: "aa-router.endpoint-mock/v2",
        ...tuple,
        responses: {
          "synthetic-upstream": retained,
          "synthetic-upstream+thinking": retained,
          stale: retained,
          "SYNTHETIC-UPSTREAM": retained,
        },
      });
      await writeFile(path, raw);
      snapshots.set(path, raw);
    }
    await assert.rejects(checkFixtures(syntheticAuthority, root), (error) => {
      const message = (error as Error).message;
      for (const [path] of snapshots)
        assert.ok(message.includes(`${path}: orphan response key "stale"`));
      assert.ok(message.includes('orphan response key "SYNTHETIC-UPSTREAM"'));
      assert.ok(message.includes(`--fixtures ${JSON.stringify(root)}`));
      return true;
    });
    for (const [path, raw] of snapshots)
      assert.equal(await readFile(path, "utf8"), raw);
    const recording = join(root, "empty.jsonl");
    await writeFile(recording, "");
    const written = await generateWithAuthority(recording, root, {
      authority: syntheticAuthority,
      keys: ["one-shot"],
    });
    assert.equal(written.length, 6);
    for (const tuple of [tuples[0]!, tuples[3]!]) {
      assert.deepEqual((await loadFixture(tuple, root))?.responses, {
        "synthetic-upstream": retained,
      });
    }
    for (const tuple of [tuples[1]!, tuples[2]!, tuples[5]!])
      await assert.rejects(readFile(fixturePath(tuple, root)), /ENOENT/u);
    assert.deepEqual((await loadFixture(tuples[4]!, root))?.responses, {
      "synthetic-upstream": retained,
      "synthetic-upstream+thinking": retained,
    });
    assert.equal(await checkFixtures(syntheticAuthority, root), 3);
    assert.deepEqual(await pruneFixtures(syntheticAuthority, root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("secret patterns refuse credential-like fixture content", () => {
  assertNoSecrets('{"text":"harmless provider output"}');
  assert.throws(() => assertNoSecrets("sk-abcdefgh12345678"), /secret/u);
  assert.throws(
    () => assertNoSecrets("Bearer abcdefghijklmnop.qrstuvwx"),
    /secret/u,
  );
  assert.throws(() => assertNoSecrets("aar_dev_np.devh_x.y"), /secret/u);
  assert.throws(() => assertNoSecrets("tokedex_vk_x"), /secret/u);
});

function recordingRow(
  scenario: string,
  model: string,
  text: string,
  timestamp: string,
  options: { provider?: string; responseId?: string; wire?: string } = {},
) {
  const { provider, responseId, wire } = options;
  return JSON.stringify({
    timestamp,
    method: "POST",
    path: "/v1/responses",
    ...(provider === undefined ? {} : { provider }),
    ...(wire === undefined ? {} : { wire }),
    scenario,
    request_model: model,
    request_body: { input: "prompt", model },
    response_status: 200,
    response_body: {
      created_at: 1_788_000_000,
      id: responseId ?? `resp_${scenario}`,
      model,
      object: "response",
      output: [
        {
          content: [{ annotations: [], text, type: "output_text" }],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
      usage: {
        input_tokens: 17,
        input_tokens_details: { cached_tokens: 5 },
        output_tokens: 21,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 38,
      },
    },
  });
}

function pilotRecording(volatileSuffix: string) {
  return [
    recordingRow(
      "one-shot",
      "gpt-5-mini-2025-08-07",
      "AA_MATRIX_ONE_SHOT_419",
      `t1-${volatileSuffix}`,
      { responseId: `resp_${volatileSuffix}_1` },
    ),
    recordingRow(
      "transcript-replay-turn1",
      "gpt-5-mini-2025-08-07",
      "ACK",
      `t2-${volatileSuffix}`,
      { responseId: `resp_${volatileSuffix}_2` },
    ),
    recordingRow(
      "transcript-replay-turn2",
      "gpt-5-mini-2025-08-07",
      "violet-731",
      `t3-${volatileSuffix}`,
      { responseId: `resp_${volatileSuffix}_3` },
    ),
  ].join("\n");
}

test("the generator distills recordings, merges models, and fails on gaps", async () => {
  const root = await mkdtemp(join(tmpdir(), "mockgen-"));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    const fixturesRoot = join(root, "fixtures");
    await writeFile(
      recordingPath,
      [
        pilotRecording("a"),
        // A second model variant for the same key must merge in; explicit
        // provider/wire fields land in the same nested directory as the
        // pilot-era rows that carried none.
        recordingRow(
          "one-shot",
          "gpt-4o-mini",
          "AA_MATRIX_ONE_SHOT_419",
          "t4",
          {
            provider: "openai",
            wire: "responses",
          },
        ),
        // Failed exchanges never become fixtures.
        `${JSON.stringify({ scenario: "one-shot", request_model: "gpt-4o-mini", response_status: 503, response_body: {}, timestamp: "t5" })}`,
      ].join("\n"),
      "utf8",
    );
    const written = await generateFixtures(recordingPath, fixturesRoot);
    assert.equal(written.length, 3);
    assert.ok(
      written.every((path) => path.includes(join("openai", "responses"))),
    );
    const oneShot = await loadFixture(ONE_SHOT, fixturesRoot);
    assert.ok(oneShot);
    assert.deepEqual(Object.keys(oneShot.responses).sort(), [
      "gpt-4o-mini",
      "gpt-5-mini-2025-08-07",
    ]);
    assert.equal(oneShot.key, "one-shot");
    assert.equal(oneShot.provider, "openai");
    assert.equal(oneShot.wire, "responses");
    assert.ok(!("recorded_at" in oneShot));
    // Volatile fields are normalized: deterministic id, zeroed usage.
    const recorded = oneShot.responses["gpt-5-mini-2025-08-07"].body as {
      id: string;
      usage: {
        input_tokens: number;
        output_tokens: number;
        total_tokens: number;
      };
    };
    assert.match(recorded.id, /^resp_mock_[0-9a-f]{16}$/u);
    assert.equal(recorded.usage.input_tokens, 0);
    assert.equal(recorded.usage.output_tokens, 0);
    assert.equal(recorded.usage.total_tokens, 0);
    // Serialization is a fixed point: re-reading, re-canonicalizing, and
    // re-formatting reproduces the file byte for byte.
    const raw = await readFile(fixturePath(ONE_SHOT, fixturesRoot), "utf8");
    assert.equal(
      raw,
      await format(canonicalStringify(JSON.parse(raw)), {
        filepath: fixturePath(ONE_SHOT, fixturesRoot),
      }),
    );

    const gapPath = join(root, "gap.jsonl");
    await writeFile(
      gapPath,
      recordingRow("one-shot", "gpt-4o-mini", "AA_MATRIX_ONE_SHOT_419", "t6"),
      "utf8",
    );
    await assert.rejects(
      () => generateFixtures(gapPath, join(root, "fixtures-gap")),
      /no successful exchange for: transcript-replay-turn1, transcript-replay-turn2/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a Responses fixture keeps what each recorded request asked to include", async () => {
  const root = await mkdtemp(join(tmpdir(), "mockgen-include-"));
  try {
    const fixturesRoot = join(root, "fixtures");
    const recordingPath = join(root, "recordings.jsonl");
    const included = JSON.parse(
      recordingRow(
        "one-shot",
        "gpt-5-mini-2025-08-07",
        "AA_MATRIX_ONE_SHOT_419",
        "t1",
      ),
    ) as {
      request_body: Record<string, unknown>;
      sent_request_body?: Record<string, unknown>;
    };
    included.request_body.include = ["original-only"];
    included.sent_request_body = {
      ...included.request_body,
      include: ["reasoning.encrypted_content"],
    };
    const withoutInclude = JSON.parse(
      recordingRow("one-shot", "gpt-4o-mini", "AA_MATRIX_ONE_SHOT_419", "t2"),
    );
    withoutInclude.request_body.include = ["original-only"];
    withoutInclude.sent_request_body = { ...withoutInclude.request_body };
    delete withoutInclude.sent_request_body.include;
    const historical = JSON.parse(
      recordingRow(
        "one-shot",
        "synthetic-historical",
        "AA_MATRIX_ONE_SHOT_419",
        "t3",
      ),
    );
    historical.request_body.include = ["reasoning.encrypted_content"];
    await writeFile(
      recordingPath,
      [
        JSON.stringify(included),
        JSON.stringify(withoutInclude),
        JSON.stringify(historical),
      ].join("\n"),
      "utf8",
    );
    await generateFixtures(recordingPath, fixturesRoot, { keys: ["one-shot"] });
    const oneShot = await loadFixture(ONE_SHOT, fixturesRoot);
    assert.ok(oneShot);
    assert.deepEqual(
      oneShot.responses["gpt-5-mini-2025-08-07"]?.request_include,
      ["reasoning.encrypted_content"],
    );
    assert.equal(oneShot.responses["gpt-4o-mini"]?.request_include, null);
    assert.ok(oneShot.responses["synthetic-historical"]);
    assert.equal(
      oneShot.responses["synthetic-historical"]?.request_include,
      undefined,
    );
    assert.equal(
      "request_parameters" in oneShot.responses["synthetic-historical"]!,
      false,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

/** A recording row whose response output is exactly the given items. */
function outputRow(
  scenario: string,
  model: string,
  output: unknown[],
  timestamp: string,
) {
  const row = JSON.parse(recordingRow(scenario, model, "", timestamp)) as {
    request_body: { tools: unknown[] };
    response_body: { output: unknown[] };
  };
  row.request_body.tools = output.flatMap((item) => {
    if (typeof item !== "object" || item === null || !("name" in item))
      return [];
    return [
      {
        name:
          "namespace" in item
            ? `${String(item.namespace)}.${String(item.name)}`
            : item.name,
        type:
          "type" in item && item.type === "custom_tool_call"
            ? "custom"
            : "function",
        parameters: { type: "object" },
      },
    ];
  });
  row.response_body.output = output;
  return JSON.stringify(row);
}

function messageItem(text: string) {
  return {
    content: [{ annotations: [], text, type: "output_text" }],
    role: "assistant",
    type: "message",
  };
}

function callItem(name: string, args: Record<string, unknown>) {
  return {
    arguments: JSON.stringify(args),
    call_id: `call_${name}`,
    name,
    type: "function_call",
  };
}

async function generatedModels(key: string, rows: string[]) {
  const root = await mkdtemp(join(tmpdir(), `mockgen-${key}-`));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    await writeFile(recordingPath, rows.join("\n"), "utf8");
    await generateFixtures(recordingPath, join(root, "fixtures"), {
      keys: [key],
    });
    const fixture = await loadFixture(
      { key, provider: "openai", wire: "responses" },
      join(root, "fixtures"),
    );
    return Object.fromEntries(
      Object.entries(fixture?.responses ?? {}).map(([model, entry]) => [
        model,
        JSON.stringify(entry.body),
      ]),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("the generator keeps only a post-tool answer the agent clients accept", async () => {
  const answer = "AA_MATRIX_TOOL_731\n\nThe number 97 is prime.";
  const markerOnly = "AA_MATRIX_TOOL_731 was printed.";
  const models = await generatedModels("agent-post-tool", [
    outputRow("agent-post-tool", "gpt-5-mini", [messageItem(markerOnly)], "t1"),
    // A further call would make the client run a second command.
    outputRow(
      "agent-post-tool",
      "gpt-5-mini",
      [
        messageItem(answer),
        callItem("exec_command", { cmd: "printf AA_MATRIX_TOOL_731" }),
      ],
      "t2",
    ),
    outputRow("agent-post-tool", "gpt-5-mini", [messageItem(answer)], "t3"),
    outputRow(
      "agent-post-tool",
      "gpt-4o-mini",
      [messageItem(markerOnly)],
      "t4",
    ),
  ]);
  assert.deepEqual(Object.keys(models), ["gpt-5-mini"]);
  assert.match(models["gpt-5-mini"] ?? "", /The number 97 is prime/u);
  assert.doesNotMatch(models["gpt-5-mini"] ?? "", /function_call/u);
});

test("the generator keeps only a tool turn that makes exactly one call", async () => {
  const shell = callItem("exec_command", { cmd: "printf AA_MATRIX_TOOL_731" });
  const models = await generatedModels("agent-tool", [
    outputRow("agent-tool", "gpt-5-mini", [shell, shell], "t1"),
    outputRow("agent-tool", "gpt-5-mini", [messageItem("No call.")], "t2"),
    outputRow("agent-tool", "gpt-5-mini", [shell], "t3"),
    outputRow("agent-tool", "gpt-4o-mini", [shell, shell], "t4"),
  ]);
  assert.deepEqual(Object.keys(models), ["gpt-5-mini"]);
  assert.equal(
    (models["gpt-5-mini"] ?? "").match(/"function_call"/gu)?.length,
    1,
  );
});

/** Every committed fixture entry, with whether the generator would keep it. */
async function committedEntries() {
  const entries = [];
  for (const provider of await readdir(FIXTURES_ROOT)) {
    for (const wire of await readdir(join(FIXTURES_ROOT, provider))) {
      for (const file of await readdir(join(FIXTURES_ROOT, provider, wire))) {
        const fixture = await loadFixture(
          { key: file.replace(/\.json$/u, ""), provider, wire },
          FIXTURES_ROOT,
        );
        assert.ok(fixture, `${provider}/${wire}/${file}`);
        for (const [model, entry] of Object.entries(fixture.responses)) {
          entries.push({
            fixture: `${provider}/${wire}/${fixture.key}`,
            model,
            kept: rowServesKey(fixture.key, wire, entry.body as FixtureBody, {
              provider,
              model,
            }),
          });
        }
      }
    }
  }
  return entries;
}

test("only the reviewed model-limitation coordinate keeps a summarize answer calling a tool its request did not offer", () => {
  const finish = {
    choices: [
      {
        finish_reason: "tool_calls",
        index: 0,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: [{ type: "text", text: "Done." }] },
          ],
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "finish", arguments: '{"reason":"done"}' },
            },
          ],
        },
      },
    ],
  } as unknown as FixtureBody;
  const coordinate = {
    provider: "mistral",
    wire: "chat-completions",
    key: "agent-summarize",
    model: "mistral-small-2603",
  };
  const noTools = { model: "mistral-small-2603", messages: [] };
  const offersFinish = {
    ...noTools,
    tools: [
      {
        type: "function",
        function: { name: "finish", parameters: { type: "object" } },
      },
    ],
  };
  assert.equal(limitationTrigger(coordinate, finish, noTools), true);
  assert.equal(
    limitationTrigger(
      { ...coordinate, model: "mistral-large-4-0" },
      finish,
      noTools,
    ),
    false,
    "another model",
  );
  assert.equal(
    limitationTrigger(coordinate, finish, offersFinish),
    false,
    "a call to an offered tool",
  );
  // The ordinary summarize guard still refuses the call.
  assert.equal(
    rowServesKey("agent-summarize", "chat-completions", finish),
    false,
  );
});

test("a plain compaction seed rejects a reply that starts another tool turn", () => {
  const message = { role: "assistant", content: "READY" };
  const tool_calls = [
    {
      id: "fixture-call",
      type: "function",
      function: { name: "bash", arguments: '{"command":"printf READY"}' },
    },
  ];
  const reply = (value: object) =>
    ({ choices: [{ message: value }] }) as FixtureBody;
  assert.equal(
    rowServesKey("agent-seed", "chat-completions", reply(message)),
    true,
  );
  assert.equal(
    rowServesKey(
      "agent-seed",
      "chat-completions",
      reply({ ...message, tool_calls }),
    ),
    false,
  );
});

test("the reviewed Chat summary limitation requires forwarded none, the declared Bash call and no text", () => {
  const coordinate = CHAT_SUMMARY_TOOL_CHOICE_LIMITATION;
  const tool = {
    type: "function",
    function: { name: COPILOT_SHELL_TOOL },
  };
  const request = { tools: [tool], tool_choice: "none" };
  const reply = (
    content: string,
    name: string = COPILOT_SHELL_TOOL,
    refusal?: string,
  ) => ({
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content,
          refusal,
          tool_calls: [{ ...tool, function: { name, arguments: "{}" } }],
        },
      },
    ],
  });
  const response = reply("");
  const recorded = { response_status: 200, sent_request_body: request };
  const replay = (requestBody: Record<string, unknown>, body = response) =>
    serveFixture({
      fixture: {
        schema: FIXTURE_SCHEMA,
        provider: coordinate.provider,
        wire: coordinate.wire,
        key: coordinate.key,
        responses: { [coordinate.model]: { status: 200, body } },
      },
      requestedModel: coordinate.model,
      requestChars: 1,
      requestBody,
    });
  assert.equal(
    limitationTrigger(coordinate, response, request, recorded),
    true,
  );
  assert.equal(rowServesKey(coordinate.key, coordinate.wire, response), false);
  assert.equal(replay(request)?.status, 200);

  for (const sent of [
    { tools: [tool] },
    { ...request, tool_choice: "auto" },
    { ...request, tools: [] },
    { ...request, tools: [{ ...tool, function: { name: "different" } }] },
    { ...request, tools: [tool, tool] },
  ]) {
    assert.equal(
      limitationTrigger(coordinate, response, request, {
        ...recorded,
        sent_request_body: sent,
      }),
      false,
    );
    assert.equal(replay(sent), undefined);
  }
  assert.equal(limitationTrigger(coordinate, response, request), false);
  for (const invalid of [
    reply("", "different"),
    reply("Visible text."),
    reply("", COPILOT_SHELL_TOOL, "Visible refusal."),
  ]) {
    assert.equal(replay(request, invalid), undefined);
    assert.equal(
      limitationTrigger(coordinate, invalid, request, recorded),
      false,
    );
  }
});

test("every committed fixture is one the generator would keep", async () => {
  const entries = await committedEntries();
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.ok(entry.kept, `${entry.fixture} ${entry.model}`);
  }
});

test("an existing model entry survives regeneration untouched", async () => {
  // Provider phrasing varies between record runs; committed content only
  // changes when a fixture is deleted and deliberately re-recorded.
  const root = await mkdtemp(join(tmpdir(), "mockgen-firstwins-"));
  try {
    const fixturesRoot = join(root, "fixtures");
    const first = join(root, "first.jsonl");
    await writeFile(
      first,
      recordingRow("one-shot", "gpt-4o-mini", "AA_MATRIX_ONE_SHOT_419", "t1"),
      "utf8",
    );
    await generateFixtures(first, fixturesRoot, { keys: ["one-shot"] });
    const before = await readFile(fixturePath(ONE_SHOT, fixturesRoot), "utf8");

    const second = join(root, "second.jsonl");
    await writeFile(
      second,
      recordingRow(
        "one-shot",
        "gpt-4o-mini",
        "A different phrasing of AA_MATRIX_ONE_SHOT_419",
        "t2",
      ),
      "utf8",
    );
    await generateFixtures(second, fixturesRoot, { keys: ["one-shot"] });
    assert.equal(
      await readFile(fixturePath(ONE_SHOT, fixturesRoot), "utf8"),
      before,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("regenerating from a fresh record run produces identical fixtures", async () => {
  // Two recordings of the same exchanges differ in every volatile field;
  // normalization must make the generated files byte-identical, or every
  // regeneration shows a noisy diff. This is the offline pin of the
  // mockgen-twice gate.
  const root = await mkdtemp(join(tmpdir(), "mockgen-stable-"));
  try {
    const firstRecording = join(root, "first.jsonl");
    const secondRecording = join(root, "second.jsonl");
    await writeFile(firstRecording, pilotRecording("first"), "utf8");
    await writeFile(secondRecording, pilotRecording("second"), "utf8");
    const firstRoot = join(root, "fixtures-first");
    const secondRoot = join(root, "fixtures-second");
    await generateFixtures(firstRecording, firstRoot);
    await generateFixtures(secondRecording, secondRoot);
    for (const key of [
      "one-shot",
      "transcript-replay-turn1",
      "transcript-replay-turn2",
    ]) {
      const tuple = { key, provider: "openai", wire: "responses" };
      assert.equal(
        await readFile(fixturePath(tuple, firstRoot), "utf8"),
        await readFile(fixturePath(tuple, secondRoot), "utf8"),
        key,
      );
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the generator keeps only a summarize answer that calls no tool", async () => {
  const summary = messageItem("Summary: printf printed AA_MATRIX_TOOL_731.");
  const models = await generatedModels("agent-summarize", [
    outputRow(
      "agent-summarize",
      "gpt-5-mini",
      [summary, callItem("finish", { reason: "Done." })],
      "t1",
    ),
    outputRow("agent-summarize", "gpt-5-mini", [summary], "t2"),
    outputRow(
      "agent-summarize",
      "gpt-4o-mini",
      [summary, callItem("finish", { reason: "Done." })],
      "t3",
    ),
  ]);
  assert.deepEqual(Object.keys(models), ["gpt-5-mini"]);
  assert.doesNotMatch(models["gpt-5-mini"] ?? "", /function_call/u);
});

/** The one function call a generated Responses fixture body makes. */
function generatedCallArguments(body: string | undefined) {
  const output = (
    JSON.parse(body ?? "{}") as {
      output?: { arguments?: string; type: string }[];
    }
  ).output;
  return output?.find((item) => item.type === "function_call")?.arguments;
}

const PADDING_READ = { cmd: "cat AA_MATRIX_PADDING_731.txt" };
const RECORDED_WORKDIR = "/private/tmp/aa-router-endpoint-cell-recorded";

test("a response cut off at its output cap is never a fixture", async () => {
  const cut = JSON.parse(
    outputRow(
      "one-shot",
      "gpt-5.6-luna",
      [messageItem("AA_MATRIX_ONE_SHOT_419 and then")],
      "t1",
    ),
  ) as { response_body: Record<string, unknown> };
  cut.response_body.status = "incomplete";
  const models = await generatedModels("one-shot", [
    JSON.stringify(cut),
    outputRow(
      "one-shot",
      "gpt-5.6-luna",
      [messageItem("AA_MATRIX_ONE_SHOT_419")],
      "t2",
    ),
  ]);
  assert.doesNotMatch(models["gpt-5.6-luna"] ?? "", /and then/u);
  assert.equal(
    truncatedResponse("chat-completions", {
      choices: [{ finish_reason: "length" }],
    }),
    true,
  );
  assert.equal(
    truncatedResponse("messages", { stop_reason: "max_tokens" }),
    true,
  );
  assert.equal(
    truncatedResponse("generate-content", {
      candidates: [{ finishReason: "MAX_TOKENS" }],
    }),
    true,
  );
  assert.equal(
    truncatedResponse("chat-completions", {
      choices: [{ finish_reason: "tool_calls" }],
    }),
    false,
  );
});

test("a chat answer returned as a thinking-then-text chunk list serves its key from the text, never the thinking", () => {
  const chunks = (thinking: string, answer: string) => ({
    choices: [
      {
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: [{ type: "text", text: thinking }] },
            { type: "text", text: answer },
          ],
        },
      },
    ],
  });
  assert.equal(
    rowServesKey(
      "one-shot",
      "chat-completions",
      chunks("Thinking.", "AA_MATRIX_ONE_SHOT_419") as FixtureBody,
    ),
    true,
  );
  assert.equal(
    rowServesKey(
      "one-shot",
      "chat-completions",
      chunks("AA_MATRIX_ONE_SHOT_419", "419") as FixtureBody,
    ),
    false,
  );
  assert.equal(
    rowServesKey(
      "transcript-replay-turn1",
      "chat-completions",
      chunks("Thinking.", "Noted.") as FixtureBody,
    ),
    true,
  );
  assert.equal(
    rowServesKey(
      "transcript-replay-turn1",
      "chat-completions",
      chunks("Thinking.", "") as FixtureBody,
    ),
    false,
  );
});

test("a generated retargeted call keeps no working directory; others keep theirs, scrubbed", async () => {
  const seed = await generatedModels("agent-seed-tool", [
    outputRow(
      "agent-seed-tool",
      "gpt-5.6-luna",
      [
        callItem("exec_command", {
          ...PADDING_READ,
          workdir: RECORDED_WORKDIR,
        }),
      ],
      "t1",
    ),
  ]);
  assert.deepEqual(
    JSON.parse(generatedCallArguments(seed["gpt-5.6-luna"]) ?? ""),
    PADDING_READ,
  );
  const tool = await generatedModels("agent-tool", [
    outputRow(
      "agent-tool",
      "gpt-5.6-luna",
      [
        callItem("exec_command", {
          cmd: "printf AA_MATRIX_TOOL_731",
          workdir: RECORDED_WORKDIR,
        }),
      ],
      "t1",
    ),
    outputRow(
      "agent-tool",
      "gpt-4o-mini",
      [{ ...callItem("exec_command", {}), arguments: "{not json" }],
      "t2",
    ),
  ]);
  assert.deepEqual(
    JSON.parse(generatedCallArguments(tool["gpt-5.6-luna"]) ?? ""),
    { cmd: "printf AA_MATRIX_TOOL_731" },
  );
  assert.equal(generatedCallArguments(tool["gpt-4o-mini"]), undefined);
  const recordedFinish = {
    paths: [],
    reason: "Printed AA_MATRIX_TOOL_731.",
    workdir: RECORDED_WORKDIR,
  };
  const finish = await generatedModels("agent-finish", [
    outputRow(
      "agent-finish",
      "gpt-5.6-luna",
      [callItem("finish", recordedFinish)],
      "t1",
    ),
  ]);
  // The field stays; the run's own workspace path in it does not.
  assert.deepEqual(
    JSON.parse(generatedCallArguments(finish["gpt-5.6-luna"]) ?? ""),
    { ...recordedFinish, workdir: "<cell workspace>" },
  );
});
