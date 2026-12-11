import assert from "node:assert/strict";

/** The preload answers a Chat smoke routed through Responses, buffered and streamed. */
export async function main(): Promise<void> {
  const url = "https://replacement.invalid/v1/responses";
  const request = (body: Record<string, unknown>): RequestInit => ({
    method: "POST",
    headers: { authorization: "Bearer synthetic-openai-key" },
    body: JSON.stringify(body),
  });
  await assert.rejects(
    fetch(url, request({ model: "public-alias", input: "hello" })),
    /unsealed provider request/,
  );
  const buffered = (await (
    await fetch(url, request({ model: "chat-through-responses", input: "hello" }))
  ).json()) as {
    object: string;
    status: string;
    output: { content: { text: string }[] }[];
  };
  assert.equal(buffered.object, "response");
  assert.equal(buffered.status, "completed");
  assert.equal(buffered.output[0]?.content[0]?.text, "entrypoint responses");
  const streamed = await fetch(
    url,
    request({ model: "chat-through-responses", input: "hello", stream: true }),
  );
  assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/);
  const frames = (await streamed.text()).split("\n\n").filter((frame) => frame.length > 0);
  const events = frames.map((frame) => {
    const [name, data] = frame.split("\n");
    const event = JSON.parse(data!.slice("data: ".length)) as {
      type: string;
      sequence_number: number;
      response_id: string;
      response?: { status: string };
    };
    assert.equal(name, `event: ${event.type}`);
    return event;
  });
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "response.created",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
  assert.deepEqual(
    events.map((event) => event.sequence_number),
    events.map((_event, index) => index),
  );
  assert.ok(events.every((event) => event.response_id === "resp_entrypoint"));
  assert.equal(events.at(-1)?.response?.status, "completed");
}
