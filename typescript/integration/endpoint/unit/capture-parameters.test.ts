import assert from "node:assert/strict";
import { test } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { generateFixtures } from "./recorded-fixture-generator.ts";
import {
  captureBody,
  sentParameters,
  validateSentParameters,
} from "../mock/capture-parameters.ts";

const explicit = (value: unknown) => ({ state: "explicit", value });

test("capture rejects other scope selectors before opening the selection or credentials", () => {
  for (const flag of [
    "--cells",
    "--scope",
    "--cells=missing",
    "--scope=missing",
  ]) {
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        new URL("../mock/run-mockgen.ts", import.meta.url).pathname,
        "--capture-cover",
        "/nonexistent-selection",
        flag,
        "missing",
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /cannot be combined with --cells or --scope/);
  }
});

test("capture maps the complete Responses atom and sends literal none", () => {
  const parameters = {
    "reasoning.effort": explicit("none"),
    "reasoning.context": explicit("current_turn"),
    "reasoning.summary": explicit("auto"),
    "continuation.provider-state-kind": explicit("encrypted-reasoning"),
  };
  const body = captureBody(
    "responses",
    { model: "synthetic", reasoning: { enabled: false } },
    parameters,
  );
  assert.deepEqual(body, {
    model: "synthetic",
    reasoning: { effort: "none", context: "current_turn", summary: "auto" },
    include: ["reasoning.encrypted_content"],
  });
  assert.deepEqual(
    validateSentParameters("responses", body, parameters),
    sentParameters("responses", body),
  );
  assert.throws(
    () =>
      validateSentParameters(
        "responses",
        { ...body, reasoning: { enabled: false } },
        parameters,
      ),
    /provider-bound capture parameters changed/,
  );
  assert.throws(
    () =>
      validateSentParameters("responses", { ...body, include: [] }, parameters),
    /provider-bound capture parameters changed/,
  );
});

test("capture uses native Chat effort and keeps an empty atom empty", () => {
  assert.deepEqual(
    captureBody(
      "chat-completions",
      {},
      { "reasoning.effort": explicit("none") },
    ),
    { reasoning_effort: "none" },
  );
  for (const wire of ["chat-completions", "responses"]) {
    assert.deepEqual(captureBody(wire, { model: "synthetic" }, {}), {
      model: "synthetic",
    });
    assert.throws(
      () => validateSentParameters(wire, { reasoning: { effort: "low" } }, {}),
      /parameters changed/,
    );
  }
});

test("capture refuses unmapped ids and non-explicit states by name", () => {
  assert.throws(
    () => captureBody("responses", {}, { "unknown.parameter": explicit(1) }),
    /unknown.parameter/,
  );
  assert.throws(
    () =>
      captureBody(
        "chat-completions",
        {},
        { "reasoning.context": explicit("current_turn") },
      ),
    /reasoning.context/,
  );
  assert.throws(
    () =>
      captureBody("responses", {}, { "reasoning.effort": { state: "absent" } }),
    /reasoning.effort/,
  );
  assert.equal(sentParameters("responses", undefined), undefined);
});

test("distillation records sent fields but never backfills an existing response", async () => {
  const root = await mkdtemp(join(tmpdir(), "capture-evidence-"));
  try {
    const fixtures = join(root, "fixtures");
    const directory = join(fixtures, "openai", "chat-completions");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "one-shot.json");
    const legacy = { status: 200, body: { legacy: true } };
    await writeFile(
      path,
      JSON.stringify({
        schema: "aa-router.endpoint-mock/v2",
        provider: "openai",
        wire: "chat-completions",
        key: "one-shot",
        responses: { "synthetic-old": legacy },
      }),
    );
    const recording = join(root, "recordings.jsonl");
    await writeFile(
      recording,
      ["synthetic-old", "synthetic-new", "synthetic-historical"]
        .map((model) =>
          JSON.stringify({
            provider: "openai",
            wire: "chat-completions",
            scenario: "one-shot",
            request_model: model,
            ...(model === "synthetic-historical"
              ? {}
              : { sent_request_body: { reasoning_effort: "none" } }),
            request_body: {
              model,
              messages: [{ role: "user", content: "AA_MATRIX_ONE_SHOT_419" }],
              reasoning_effort: "none",
            },
            response_status: 200,
            response_body: {
              id: "synthetic-response",
              object: "chat.completion",
              created: 1,
              model,
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: "AA_MATRIX_ONE_SHOT_419",
                  },
                },
              ],
              usage: {
                prompt_tokens: 1,
                completion_tokens: 1,
                total_tokens: 2,
              },
            },
          }),
        )
        .join("\n"),
    );
    await generateFixtures(recording, fixtures, { keys: ["one-shot"] });
    const result = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(result.responses["synthetic-old"], legacy);
    assert.equal(
      result.responses["synthetic-historical"].request_parameters,
      undefined,
    );
    assert.deepEqual(result.responses["synthetic-new"].request_parameters, {
      reasoning_effort: "none",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
