import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";

import {
  createToolCustodyWitnessLedger,
  custodyDigest,
} from "../mock/tool-custody-witness.ts";
import { assertCompactedToolCustody } from "../scenarios/tool-custody.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";

const SIGNATURE = "synthetic-private-signature";
const MODEL = "gemini-3.5-flash-lite";
const FIXTURES = {
  "google/generate-content/agent-tool": {
    responses: {
      [MODEL]: {
        body: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: "bash", args: {} },
                    thoughtSignature: SIGNATURE,
                  },
                ],
              },
            },
          ],
        },
      },
    },
  },
};
const MARKER = "AA_CUSTODY_WITNESS_12345678-1234-1234-1234-123456789abc";

test("custody ledger correlates concurrent markers and retains only signature digests", () => {
  const ledger = createToolCustodyWitnessLedger(FIXTURES);
  ledger.record({
    provider: "google",
    wire: "generate-content",
    model: MODEL,
    key: "agent-post-tool",
    body: {
      contents: [
        { parts: [{ text: `${MARKER} ${MARKER}` }] },
        {
          parts: [
            {
              functionCall: {
                name: "bash",
                args: { command: "printf marker" },
              },
              thoughtSignature: SIGNATURE,
            },
          ],
        },
      ],
    },
  });
  const otherMarker = "AA_CUSTODY_WITNESS_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  ledger.record({
    provider: "google",
    wire: "generate-content",
    model: MODEL,
    key: "agent-tool",
    body: { contents: [{ parts: [{ text: otherMarker }] }] },
  });
  ledger.record({
    provider: "google",
    wire: "generate-content",
    model: MODEL,
    key: "agent-tool",
    body: { contents: [{ parts: [{ text: "unrelated concurrent cell" }] }] },
  });
  const entries = ledger.ledger(`tool-custody:${MARKER}`);
  assert.equal(entries?.length, 1);
  assert.equal(entries?.[0]?.expectedSignatureDigest, custodyDigest(SIGNATURE));
  assert.equal(
    entries?.[0]?.calls[0]?.signatureDigest,
    custodyDigest(SIGNATURE),
  );
  assert.equal(JSON.stringify(entries).includes(SIGNATURE), false);
  assert.equal(ledger.ledger(`tool-custody:${otherMarker}`)?.length, 1);
  assert.equal(
    ledger.ledger(`tool-custody:${otherMarker}`)?.[0]?.key,
    "agent-tool",
  );
  assert.equal(ledger.ledger("exchanges"), undefined);
  assert.equal(ledger.ledger("tool-custody:malformed"), undefined);
});

test("custody ledger never invents a signature expectation for a missing model recording", () => {
  const ledger = createToolCustodyWitnessLedger(FIXTURES);
  ledger.record({
    provider: "google",
    wire: "generate-content",
    model: "unknown",
    key: "agent-tool",
    body: { contents: [{ parts: [{ text: MARKER }] }] },
  });
  assert.equal(
    ledger.ledger(`tool-custody:${MARKER}`)?.[0]?.expectedSignatureDigest,
    undefined,
  );
});

type Failure =
  | "wrong-signature"
  | "missing-signature"
  | "wrong-arguments"
  | "changed-dispatched"
  | "wrong-refusal"
  | "missing-ledger"
  | "wrong-policy";

async function gateway(failure?: Failure) {
  const ledger = createToolCustodyWitnessLedger(FIXTURES);
  let posts = 0;
  const server = createServer(
    (request, response) =>
      void (async () => {
        if (request.method === "GET") {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify(
              failure === "missing-ledger"
                ? null
                : ledger.ledger(request.url!.slice("/_ledger/".length)),
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(request.headers["x-tokedex-fidelity-policy"], "strict");
        assert.equal(request.headers.authorization, "Bearer synthetic-bearer");
        assert.equal(body.stream, false);
        posts += 1;
        const assistant = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "tokedex_public_tool_12345678-1234-1234-1234-123456789abc_0",
              type: "function",
              function: {
                name: "bash",
                arguments:
                  '{"command":"printf AA_MATRIX_TOOL_731","description":"Print the matrix marker"}',
              },
            },
          ],
        };
        if (posts < 3 || failure === "changed-dispatched") {
          ledger.record({
            provider: "google",
            wire: "generate-content",
            model: MODEL,
            key: posts === 1 ? "agent-tool" : "agent-post-tool",
            body: {
              contents: [
                { parts: [{ text: JSON.stringify(body.messages) }] },
                ...(posts === 1
                  ? []
                  : [
                      {
                        parts: [
                          {
                            functionCall: {
                              name: "bash",
                              args:
                                failure === "wrong-arguments"
                                  ? {}
                                  : JSON.parse(
                                      assistant.tool_calls[0].function
                                        .arguments,
                                    ),
                            },
                            ...(failure === "missing-signature"
                              ? {}
                              : {
                                  thoughtSignature:
                                    failure === "wrong-signature"
                                      ? btoa("skip_thought_signature_validator")
                                      : SIGNATURE,
                                }),
                          },
                        ],
                      },
                    ]),
              ],
            },
          });
        }
        response.setHeader("content-type", "application/json");
        response.setHeader(
          "x-tokedex-fidelity-policy",
          failure === "wrong-policy" ? "best_effort" : "strict",
        );
        if (posts === 3) {
          response.statusCode = 422;
          response.end(
            JSON.stringify({
              error: {
                code: "unsupported",
                message:
                  failure === "wrong-refusal"
                    ? "unrelated refusal"
                    : "$.input[1].providerState: a signature cannot be restored; send best_effort",
              },
            }),
          );
        } else
          response.end(JSON.stringify({ choices: [{ message: assistant }] }));
      })(),
  );
  const origin = await listenLoopback(server);
  return { server, origin, posts: () => posts };
}

test("gateway custody probe requires exact signed replay and refusal before provider dispatch", async () => {
  const target = await gateway();
  try {
    assert.deepEqual(
      await assertCompactedToolCustody({
        baseUrl: target.origin,
        toolCustodyWitnessOrigin: target.origin,
        apiKey: "synthetic-bearer",
        requestHeaders: { "x-tokedex-fidelity-policy": "best_effort" },
        allowLocalProvider: true,
        mockReplayDiagnostics: true,
      }),
      {
        custody_exact_prefix_restored_signature: true,
        custody_compacted_prefix_refused_before_dispatch: true,
      },
    );
    assert.equal(target.posts(), 3);
  } finally {
    await closeServer(target.server);
  }
});

for (const failure of [
  "wrong-signature",
  "missing-signature",
  "wrong-arguments",
  "changed-dispatched",
  "wrong-refusal",
  "missing-ledger",
  "wrong-policy",
] as const) {
  test(`gateway custody probe fails closed for ${failure}`, async () => {
    const target = await gateway(failure);
    try {
      await assert.rejects(
        assertCompactedToolCustody({
          baseUrl: target.origin,
          toolCustodyWitnessOrigin: target.origin,
          apiKey: "synthetic-bearer",
          requestHeaders: {},
          allowLocalProvider: true,
          mockReplayDiagnostics: true,
        }),
        (error: Error) => {
          assert.match(error.message, /^tool custody witness:/u);
          assert.doesNotMatch(
            error.message,
            /signature cannot be restored|best_effort/u,
          );
          return true;
        },
      );
    } finally {
      await closeServer(target.server);
    }
  });
}

test("custody probe refuses live or non-loopback contexts before issuing requests", async () => {
  const context = {
    baseUrl: "https://provider.example",
    apiKey: "synthetic",
    requestHeaders: {},
    toolCustodyWitnessOrigin: "http://127.0.0.1:1",
  };
  await assert.rejects(assertCompactedToolCustody(context), /zero-egress/u);
  await assert.rejects(
    assertCompactedToolCustody({
      ...context,
      allowLocalProvider: true,
      mockReplayDiagnostics: true,
    }),
    /loopback/u,
  );
});
