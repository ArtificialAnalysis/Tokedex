import assert from "node:assert/strict";
import { test } from "vitest";

import {
  closedAnthropicCache,
  closedAnthropicObservation,
  closedResponsesObservation,
} from "../targets/compiled-client.ts";

test("wire observations reject malformed present collections and blocks", () => {
  for (const messages of [null, 7, {}, [null], ["message"]]) {
    assert.throws(
      () => closedAnthropicObservation({ messages }),
      /expected a wire object/,
    );
  }
  for (const content of [null, 7, {}, [null]]) {
    assert.throws(
      () =>
        closedAnthropicObservation({ messages: [{ role: "user", content }] }),
      /expected a wire object/,
    );
    assert.throws(
      () => closedResponsesObservation({ input: [{ role: "user", content }] }),
      /expected a wire object/,
    );
  }
  for (const input of [null, 7, {}, [null], ["item"]]) {
    assert.throws(
      () => closedResponsesObservation({ input }),
      /expected a wire object/,
    );
  }
});

test("recognized tool, image and cache records reject malformed objects without echoing content", () => {
  const sentinel = "PRIVATE_MALFORMED_WIRE_SENTINEL";
  for (const block of [
    { type: "tool_use", id: "tool", input: sentinel },
    { type: "image", source: sentinel },
    {
      type: "tool_result",
      tool_use_id: "tool",
      content: [{ type: "image", source: sentinel }],
    },
  ]) {
    assert.throws(
      () =>
        closedAnthropicObservation({
          messages: [{ role: "user", content: [block] }],
        }),
      (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /expected a wire object/);
        assert.ok(!error.message.includes(sentinel));
        return true;
      },
    );
  }
  for (const cache_control of [null, sentinel, []]) {
    assert.throws(
      () =>
        closedAnthropicCache({
          system: [{ type: "text", text: "hello", cache_control }],
        }),
      /expected a wire object/,
    );
  }
});

test("tool results reject malformed present content and permit text or omission", () => {
  for (const content of [null, 7, {}, [null]]) {
    assert.throws(
      () =>
        closedAnthropicObservation({
          messages: [
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tool", content }],
            },
          ],
        }),
      /expected a wire object/,
    );
  }
  for (const content of [undefined, "plain result", []]) {
    const observation = closedAnthropicObservation({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool",
              ...(content === undefined ? {} : { content }),
            },
          ],
        },
      ],
    });
    assert.deepEqual(observation.toolResultIds, ["tool"]);
    assert.equal(observation.continuation, false);
  }
});
