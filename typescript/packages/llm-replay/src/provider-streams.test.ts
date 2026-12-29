import assert from "node:assert/strict";
import { test } from "vitest";
import { synthesizeStream } from "./sse.js";
import { reassembleStream } from "./reassemble.js";
import { isRecord } from "./json.js";
import { FIXTURE_SCHEMA } from "./fixtures.js";
import { serveFixture } from "./template.js";
import { converseToAwsEventStream, awsEventStreamToConverse } from "./aws-event-stream.js";

const text = "response-873";
for (const call of [false, true]) {
  test(
    "Cohere Chat replay preserves " +
      (call ? "a tool plan and call" : "text") +
      " and usage",
    () => {
      const message = call
        ? {
            role: "assistant",
            tool_plan: "Look up the note.",
            tool_calls: [
              {
                type: "function",
                id: "tool_fixture",
                function: { name: "read_note", arguments: '{"note":"proof"}' },
              },
            ],
          }
        : { role: "assistant", content: [{ type: "text", text }] };
      const served = serveFixture({
        fixture: {
          schema: FIXTURE_SCHEMA,
          wire: "chat",
          provider: "cohere",
          key: "fixture",
          responses: {
            one: {
              status: 200,
              body: {
                id: "fixture",
                message,
                finish_reason: call ? "TOOL_CALL" : "COMPLETE",
              },
            },
          },
        },
        requestedModel: "one",
        requestChars: 24,
      })!;
      assert.ok(isRecord(served.body));
      const events = synthesizeStream("chat", served.body);
      assert.ok(events.startsWith("event: message-start\n"));
      assert.ok(events.includes(call ? "event: tool-call-delta" : "event: content-delta"));
      assert.deepEqual(reassembleStream("chat", events), served.body);
      const withoutEnd = events
        .split("\n\n")
        .filter(
          (block) =>
            !block.startsWith(call ? "event: tool-call-end" : "event: content-end"),
        )
        .join("\n\n");
      assert.throws(() => reassembleStream("chat", withoutEnd), /unfinished/u);
      assert.throws(
        () => reassembleStream("chat", events.split("event: message-end")[0]!),
        /message-end/u,
      );
    },
  );
  test(
    "Converse replay preserves " +
      (call ? "a tool call" : "text") +
      " and final metadata in AWS frames",
    () => {
      const content = call
        ? [
            {
              toolUse: {
                toolUseId: "tool_fixture",
                name: "read_note",
                input: { note: "proof" },
              },
            },
          ]
        : [{ text }];
      const served = serveFixture({
        fixture: {
          schema: FIXTURE_SCHEMA,
          wire: "converse",
          provider: "amazon-bedrock",
          key: "fixture",
          responses: {
            one: {
              status: 200,
              body: {
                output: { message: { role: "assistant", content } },
                stopReason: call ? "tool_use" : "end_turn",
                metrics: { latencyMs: 7 },
              },
            },
          },
        },
        requestedModel: "one",
        requestChars: 24,
      })!;
      assert.ok(isRecord(served.body));
      const events = synthesizeStream("converse", served.body);
      const stream = converseToAwsEventStream(events);
      assert.ok(events.includes("event: contentBlockDelta"));
      const secondStart = events.split("\n\n")[0] + "\n\n" + events;
      assert.throws(() => reassembleStream("converse", secondStart), /duplicate/u);
      assert.deepEqual(
        reassembleStream("converse", awsEventStreamToConverse(stream)),
        served.body,
      );
      assert.throws(
        () => reassembleStream("converse", events.split("event: metadata")[0]!),
        /metadata/u,
      );
      assert.throws(() => awsEventStreamToConverse(stream.subarray(0, stream.length - 2)));
    },
  );
}
