import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { observeClientReviewNativeRequest as observe } from "../clients/compiled-client-review-witness.ts";
import {
  SYNTHETIC_REVIEW_DIFF,
  SYNTHETIC_REVIEW_DIFF_SHA256,
} from "../clients/compiled-client-driver.ts";

const bytes = Buffer.from([255, 128, 1, 2]);
const fixture = {
  diffPath: "/safe/review.diff",
  imagePath: "/safe/image.png",
  diffSha256: SYNTHETIC_REVIEW_DIFF_SHA256,
  image: {
    bytes: bytes.length,
    mime: "image/png",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  },
};
const image = {
  type: "image",
  source: {
    type: "base64",
    media_type: "image/png",
    data: bytes.toString("base64"),
  },
};
const anthropic = () => ({
  messages: [
    { role: "user", content: "COMPILED_REVIEW_TURN_1" },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "diff-id",
          name: "Read",
          input: { file_path: fixture.diffPath },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "diff-id",
          content: SYNTHETIC_REVIEW_DIFF,
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "image-id",
          name: "Read",
          input: { file_path: fixture.imagePath },
        },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "image-id", content: [image] },
      ],
    },
  ],
});
test("Anthropic evidence requires ordered nonerror Read results and exact binary bytes", () => {
  const source = anthropic();
  const duplicate = anthropic();
  duplicate.messages.push(structuredClone(duplicate.messages[2]));
  assert.throws(
    () =>
      observe({
        body: duplicate,
        providerDialectId: "anthropic.messages",
        fixture,
      }),
    /result duplicated/,
  );
  const before = JSON.stringify(source);
  const result = observe({
    body: source,
    providerDialectId: "anthropic.messages",
    fixture,
  });
  assert.equal(result.diffReadLinked, true);
  assert.equal(result.imageReadLinked, true);
  assert.equal(result.historyRetained, true);
  assert.equal(JSON.stringify(source), before);
  assert.ok(result.toolResultIds.every((id) => /^[a-f0-9]{64}$/u.test(id)));
  assert.ok(!JSON.stringify(result).includes(fixture.diffPath));
  for (const mutate of [
    (body) => {
      contentPart(body.messages[2].content).is_error = true;
    },
    (body) => {
      contentPart(body.messages[2].content).content = "wrong output";
    },
    (body) => {
      [body.messages[1], body.messages[2]] = [
        body.messages[2],
        body.messages[1],
      ];
    },
    (body) => {
      contentPart(body.messages[4].content).is_error = true;
    },
    (body) => {
      contentPart(body.messages[4].content).content = [
        { ...image, source: { ...image.source, data: "AA==" } },
      ];
    },
    (body) => {
      body.messages[0].role = "assistant";
    },
  ] as ((body: ReturnType<typeof anthropic>) => void)[]) {
    const changed = anthropic();
    mutate(changed);
    assert.equal(
      observe({
        body: changed,
        providerDialectId: "anthropic.messages",
        fixture,
      }).historyRetained,
      false,
    );
  }
});

test("Responses requires a linked default custom exec result or exact observed previous id", () => {
  const body = {
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "COMPILED_REVIEW_TURN_1" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${bytes.toString("base64")}`,
          },
        ],
      },
      {
        type: "custom_tool_call",
        namespace: "functions",
        name: "exec",
        call_id: "exec-id",
        input: `text(await tools.exec_command({cmd:"cat ${fixture.diffPath}"}));`,
      },
      {
        type: "custom_tool_call_output",
        call_id: "exec-id",
        output: [{ type: "input_text", text: SYNTHETIC_REVIEW_DIFF }],
      },
    ],
  };
  const result = observe({
    body,
    providerDialectId: "openai.responses",
    fixture,
  });
  assert.equal(result.diffReadLinked, true);
  assert.equal(result.imagePresent, true);
  assert.equal(result.historyRetained, true);
  for (const previous of [undefined, "stale"])
    assert.equal(
      observe({
        body: { input: [], previous_response_id: previous },
        providerDialectId: "openai.responses",
        fixture,
        expectedPreviousResponseId: "latest",
      }).historyRetained,
      false,
    );
  assert.equal(
    observe({
      body: { input: [] },
      providerDialectId: "openai.responses",
      fixture,
    }).historyRetained,
    false,
  );
  assert.equal(
    observe({
      body: { previous_response_id: "latest", input: [] },
      providerDialectId: "openai.responses",
      fixture,
      expectedPreviousResponseId: "latest",
    }).historyRetained,
    true,
  );
  const duplicate = structuredClone(body);
  duplicate.input.push(structuredClone(duplicate.input[2]));
  assert.throws(
    () =>
      observe({
        body: duplicate,
        providerDialectId: "openai.responses",
        fixture,
      }),
    /result duplicated/,
  );
  [body.input[1], body.input[2]] = [body.input[2], body.input[1]];
  assert.equal(
    observe({ body, providerDialectId: "openai.responses", fixture })
      .diffReadLinked,
    false,
  );
});

test("Google uses native name association and linked image adjacency; Chat text cannot claim image proof", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "COMPILED_REVIEW_TURN_1" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "diff-id",
              name: "Read",
              args: { file_path: fixture.diffPath },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "Read",
              response: { result: SYNTHETIC_REVIEW_DIFF },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "image-id",
              name: "Read",
              args: { file_path: fixture.imagePath },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "Read", response: { result: "" } } },
          {
            inlineData: {
              mimeType: "image/png",
              data: bytes.toString("base64"),
            },
          },
        ],
      },
    ],
  };
  const google = observe({
    body,
    providerDialectId: "google.generate-content",
    fixture,
    model: "gemini-3.5-flash",
    stream: false,
  });
  assert.equal(google.diffReadLinked, true);
  assert.equal(google.imageReadLinked, true);
  assert.equal(google.historyRetained, true);
  const chat = observe({
    body: {
      model: "gpt-5.6-luna",
      messages: [
        { role: "user", content: "COMPILED_REVIEW_TURN_1" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "diff-id",
              type: "function",
              function: {
                name: "Read",
                arguments: JSON.stringify({ file_path: fixture.diffPath }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "diff-id",
          content: SYNTHETIC_REVIEW_DIFF,
        },
      ],
    },
    providerDialectId: "openai.chat-completions",
    fixture,
  });
  assert.equal(chat.diffReadLinked, true);
  assert.equal(chat.imageReadLinked, false);
  assert.equal(chat.historyRetained, false);
});

function contentPart(content: unknown): Record<string, unknown> {
  assert.ok(Array.isArray(content));
  const part = content[0];
  assert.ok(part !== null && typeof part === "object");
  return part;
}
