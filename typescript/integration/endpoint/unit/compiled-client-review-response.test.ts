import assert from "node:assert/strict";
import { test } from "vitest";
import { createClientReviewResponseObserver } from "../clients/compiled-client-review-response.ts";

const created = {
  type: "response.created",
  response: { id: "resp-one", object: "response", status: "in_progress" },
};
const completed = {
  type: "response.completed",
  response: { id: "resp-one", object: "response", status: "completed" },
};
const wire = (frames: unknown[]) =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
const response = (text: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const bytes = Buffer.from(text);
        for (let offset = 0; offset < bytes.length; offset += 7)
          controller.enqueue(bytes.subarray(offset, offset + 7));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

test("response metadata tap forwards exact streamed bytes and retains only completed identity", async () => {
  const observer = createClientReviewResponseObserver("openai.responses");
  const source =
    wire([
      created,
      { type: "response.output_text.delta", delta: "évidence" },
      completed,
    ]) + "data: [DONE]\n\n";
  const observed = observer.wrap(response(source));
  assert.equal(observer.lastResponseId, undefined);
  assert.equal(await observed.text(), source);
  assert.equal(observer.lastResponseId, "resp-one");
  const buffered = JSON.stringify({
    id: "resp-two",
    object: "response",
    status: "completed",
    output: [],
  });
  assert.equal(await observer.wrap(new Response(buffered)).text(), buffered);
  assert.equal(observer.lastResponseId, "resp-two");
});

test("missing, conflicting, repeated and failed response terminals do not become history authority", async () => {
  for (const frames of [
    [completed],
    [completed, created],
    [created, created, completed],
    [created, completed, completed],
    [
      created,
      { ...completed, response: { ...completed.response, id: "wrong" } },
    ],
    [
      created,
      { ...completed, response: { ...completed.response, status: "failed" } },
    ],
    [created, { type: "response.failed" }, completed],
    [created, { type: "response.incomplete" }, completed],
    [created, { type: "error" }, completed],
    [created],
  ]) {
    const observer = createClientReviewResponseObserver("openai.responses");
    await assert.rejects(observer.wrap(response(wire(frames))).text());
    assert.equal(observer.lastResponseId, undefined);
  }
});
