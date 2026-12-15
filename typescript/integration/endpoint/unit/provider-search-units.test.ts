import assert from "node:assert/strict";
import { test } from "vitest";

import { AgentProviderWire } from "../run/agent-provider-wire.ts";
import {
  observeProviderSearch,
  type SearchObservation,
} from "../run/provider-search-units.ts";
import { verifySearchBilling } from "../run/search-billing.ts";
import type { AgentReceipt } from "../run/coding-agent-pair.ts";

async function providerSearchUnits(response: Response) {
  const observation: SearchObservation = {};
  await observeProviderSearch(response, observation).arrayBuffer();
  return observation.units;
}

const stream = (...frames: unknown[]) =>
  new Response(
    frames
      .map(
        (frame) =>
          "data: " +
          (frame === "[DONE]" ? frame : JSON.stringify(frame)) +
          "\n\n",
      )
      .join(""),
  );

const message = (...ids: string[]) => ({
  type: "message",
  role: "assistant",
  content: ids.flatMap((id) => [
    { type: "server_tool_use", id, name: "web_search", input: { query: id } },
    {
      type: "web_search_tool_result",
      tool_use_id: id,
      content:
        id === "error"
          ? { type: "web_search_tool_result_error" }
          : [{ type: "web_search_result" }],
    },
  ]),
});

test("two successful server searches cannot verify a one-unit settlement even with balanced totals", async () => {
  const raw = message("first", "error", "next");
  const observedSearchUnits = await providerSearchUnits(Response.json(raw));
  assert.equal(observedSearchUnits, 2);
  assert.equal(
    await providerSearchUnits(Response.json(message("same", "same"))),
    undefined,
  );
  const usage = (requests: number) =>
    providerSearchUnits(
      Response.json({
        ...raw,
        usage: { server_tool_use: { web_search_requests: requests } },
      }),
    );
  assert.equal(await usage(1), undefined);
  assert.equal(await usage(3), 2);
  const frames = raw.content.flatMap((content_block, index) => [
    { type: "content_block_start", index, content_block },
    { type: "content_block_stop", index },
  ]);
  assert.equal(
    await providerSearchUnits(stream(...frames, { type: "message_stop" })),
    2,
  );
  assert.equal(await providerSearchUnits(stream(...frames)), undefined);
  const requestId = "turn",
    deployment = "serving";
  const proof: AgentReceipt = {
    api: "messages",
    mode: "search",
    attempt: 1,
    requestIds: [requestId],
    deployments: [deployment],
    searchRequestId: requestId,
    requests: [
      {
        requestId,
        deployment,
        api: "messages",
        tools: 1,
        automatic: true,
        search: "declared",
        observedSearchUnits,
      },
    ],
  };
  const bill = (searchUnits: number) => {
    const searchFeeUsd = searchUnits * 0.01;
    const costUsd = searchFeeUsd + 0.000002;
    return verifySearchBilling(proof, [
      {
        requestId,
        deploymentId: deployment,
        failed: false,
        hasUsage: true,
        searchUnits,
        searchFeeUsd,
        costUsd,
        expectedCostUsd: costUsd,
      },
    ]);
  };
  assert.equal(bill(1).status, "mismatch");
  assert.equal(bill(2).status, "verified");
  assert.equal(bill(3).status, "mismatch");
});

test("Google counts the union of Search queries and grounding without guessing about other tools", async () => {
  const units = (toolType: string, queries: string[]) =>
    providerSearchUnits(
      stream(
        {
          candidates: [
            {
              content: {
                parts: [{ toolCall: { toolType, args: { queries } } }],
              },
            },
          ],
        },
        {
          candidates: [
            {
              groundingMetadata: { webSearchQueries: ["b", "c", "c", ""] },
              finishReason: "STOP",
            },
          ],
        },
      ),
    );
  assert.equal(await units("GOOGLE_SEARCH_WEB", ["a", "b"]), 3);
  assert.equal(await units("GOOGLE_SEARCH_WEB", []), undefined);
  assert.equal(await units("GOOGLE_MAPS", ["a"]), undefined);
});

test("Responses counts distinguish batched calls, repeated events and missing terminal evidence", async () => {
  const item = {
    type: "web_search_call",
    id: "s",
    status: "completed",
    action: { type: "search" },
  };
  const response = { status: "completed", output: [item] };
  const terminal = { type: "response.completed", response };
  assert.equal(
    await providerSearchUnits(
      stream(
        { type: "response.web_search_call.completed", item_id: "other" },
        { type: "response.output_item.done", item: { ...item, id: "other" } },
        terminal,
      ),
    ),
    2,
  );
  assert.equal(
    await providerSearchUnits(
      stream({ type: "response.output_item.done", item }, terminal),
    ),
    1,
  );
  assert.equal(
    await providerSearchUnits(stream(terminal, { type: "error" })),
    undefined,
  );
  assert.equal(
    await providerSearchUnits(
      Response.json({
        ...response,
        tool_usage: { web_search: { num_requests: 2 } },
      }),
    ),
    2,
  );
  assert.equal(
    await providerSearchUnits(
      Response.json({
        ...response,
        usage: { server_side_tool_usage_details: { web_search_calls: 3 } },
      }),
    ),
    3,
  );
  assert.equal(
    await providerSearchUnits(
      Response.json({
        ...response,
        tool_usage: { web_search: { num_requests: 0 } },
      }),
    ),
    undefined,
  );
});

test("Chat counts hosted completions and provider usage but excludes client functions", async () => {
  const call = {
    type: "deepseek_web_search",
    id: "s",
    status: "completed",
    action: { type: "search" },
  };
  const chat = {
    choices: [{ delta: { server_tool_calls: [{ calls: [call] }] } }],
  };
  assert.equal(await providerSearchUnits(stream(chat, chat, "[DONE]")), 1);
  assert.equal(await providerSearchUnits(stream(chat)), undefined);
  assert.equal(
    await providerSearchUnits(
      Response.json({
        choices: [
          {
            message: {
              annotations: [
                {
                  type: "tool_use",
                  tool_use: {
                    name: "web_search",
                    call_id: "id",
                    status: "completed",
                  },
                },
              ],
            },
          },
        ],
      }),
    ),
    1,
  );
  assert.equal(
    await providerSearchUnits(
      Response.json({
        choices: [],
        usage: { web_search_usage: { tool_usage: 2 } },
      }),
    ),
    2,
  );
  assert.equal(
    await providerSearchUnits(
      Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                { type: "function", function: { name: "web_search" } },
              ],
            },
          },
        ],
      }),
    ),
    undefined,
  );
});

test("only the serving provider supplies units, without changing the gateway response", async () => {
  const wire = new AgentProviderWire({ observeBilling: true });
  const send = wire.instrument(async (input) => new Response(String(input)));
  async function turn(id: string, ...bodies: string[]) {
    await wire.observe(async () => {
      for (const body of bodies) {
        const response = await send(body, {
          method: "POST",
          body: JSON.stringify({ tools: [{ type: "web_search" }] }),
        });
        assert.equal(await response.text(), body);
      }
      return new Response(null, { headers: { "x-tokedex-request-id": id } });
    });
    return wire.searchUnitsFor(id);
  }
  const one = JSON.stringify(message("a")),
    two = JSON.stringify(message("a", "b"));
  assert.deepEqual(
    await Promise.all([
      turn("one", two, one),
      turn("two", one, two),
      turn("lost", one, "broken"),
    ]),
    [1, 2, undefined],
  );
});

test("a consumer can stop at the terminal event without waiting for the provider to close", async () => {
  const last = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [{ type: "web_search_call", id: "search", status: "completed" }],
    },
  };
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          Buffer.from("data: " + JSON.stringify(last) + "\n\n"),
        );
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  const observed: SearchObservation = {};
  const reader = observeProviderSearch(response, observed).body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(cancelled, true);
  assert.equal(observed.units, 1);
});

test("a verified terminal can precede transport teardown but an interrupted frame cannot prove billing", async () => {
  const terminal = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [{ type: "web_search_call", id: "search", status: "completed" }],
    },
  };
  const data = "data: " + JSON.stringify(terminal);
  async function observe(text: string, race = false) {
    const wire = new AgentProviderWire({ observeBilling: true });
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const send = wire.instrument(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
              controller.enqueue(Buffer.from(text));
            },
          }),
        ),
    );
    const reply = await wire.observe(async () => {
      const response = await send("https://provider.invalid", {
        method: "POST",
        body: JSON.stringify({ tools: [{ type: "web_search" }] }),
      });
      return new Response(response.body, {
        headers: { "x-tokedex-request-id": "turn" },
      });
    });
    const reader = reply.body!.getReader();
    await reader.read();
    const early = race ? wire.searchUnitsFor("turn") : undefined;
    const aborted = reader.read();
    source.error(new DOMException("client left", "AbortError"));
    await assert.rejects(aborted, { name: "AbortError" });
    if (race) assert.equal(early, wire.searchUnitsFor("turn"));
    return wire.searchUnitsFor("turn");
  }
  assert.equal(await observe(data + "\n\n"), 1);
  assert.equal(await observe(data + "\r\n\r\n", true), 1);
  assert.equal(await observe(data), undefined);
  assert.equal(await observe(data.slice(0, -4)), undefined);
  assert.equal(
    await observe('data: {"type":"response.in_progress"}\n\n'),
    undefined,
  );
  assert.equal(
    await observe(data + '\n\ndata: {"type":"error"}\n\n'),
    undefined,
  );
  assert.equal(
    await observe(
      "data: " +
        JSON.stringify({ ...terminal, padding: "x\u2028y\u2029z" }) +
        "\n\n",
    ),
    1,
  );
});

test("Chat can end cleanly after stop without a DONE marker", async () => {
  const usage = { web_search_usage: { tool_usage: 3 } };
  const choice = (finish_reason: string | null, index = 0) => ({
    choices: [{ index, delta: { content: "answer" }, finish_reason }],
  });
  const stop = choice("stop");
  const stats = { choices: [], usage };

  assert.equal(await providerSearchUnits(stream({ ...stop, usage })), 3);
  assert.equal(await providerSearchUnits(stream(stop, stats)), 3);
  assert.equal(await providerSearchUnits(stream(stop, stats, "[DONE]")), 3);
  assert.equal(await providerSearchUnits(stream(stats)), undefined);
  // Cancellation after a stop can still lose the final usage chunk.
  const observed: SearchObservation = {};
  const reader = observeProviderSearch(
    stream({ ...stop, usage }),
    observed,
  ).body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(observed.units, undefined);
  for (const end of [
    choice(null),
    choice("length"),
    choice("tool_calls"),
    choice("stop", 1),
  ])
    assert.equal(await providerSearchUnits(stream(end, stats)), undefined);
  assert.equal(
    await providerSearchUnits(stream(stop, stats, { type: "error" })),
    undefined,
  );
  assert.equal(
    await providerSearchUnits(stream(stop, choice(null), stats)),
    undefined,
  );
  assert.equal(
    await providerSearchUnits(stream(stop, choice(null, 1), stats)),
    undefined,
  );
});

test("cancelling at any byte of the optional DONE marker retains a completed Responses count", async () => {
  const terminal = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [{ type: "web_search_call", id: "s", status: "completed" }],
    },
  };
  async function cancel(part: string, remainder: string) {
    const observed: SearchObservation = {};
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from(part));
          if (remainder) controller.enqueue(Buffer.from(remainder));
          controller.close();
        },
      }),
    );
    const reader = observeProviderSearch(response, observed).body!.getReader();
    await reader.read();
    await reader.cancel();
    return observed.units;
  }
  for (const newline of ["\n", "\r\n"]) {
    const end = "data: " + JSON.stringify(terminal) + newline.repeat(2);
    for (const prefix of ["data: ", "data:"]) {
      const marker = prefix + "[DONE]" + newline.repeat(2);
      for (let i = 0; i <= marker.length; i++)
        assert.equal(
          await cancel(end + marker.slice(0, i), marker.slice(i)),
          1,
          JSON.stringify(marker.slice(0, i)),
        );
    }
    for (const tail of [
      'data: {"type":"error"',
      "data: [DONX",
      "event: error",
      "data: [DONE]" + newline.repeat(2) + "data: [D",
    ])
      assert.equal(await cancel(end + tail, ""), undefined);
    assert.equal(
      await cancel(
        "data: " + JSON.stringify(terminal) + newline + "data: [D",
        "",
      ),
      undefined,
    );
  }
});
