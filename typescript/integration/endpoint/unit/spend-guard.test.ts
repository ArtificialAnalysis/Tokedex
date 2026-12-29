import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { createServer } from "node:http";
import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { closeServer, listenLoopback } from "../targets/http.ts";
import { startMockProxy } from "../mock/server.ts";
import {
  compilePriceCard,
  MAX_PRICED_TOKENS,
  type PriceCard,
  type PriceRates,
} from "@tokedex/provider-configuration/pricing";

import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { buildMatrix } from "../matrix/cells.ts";
import {
  compiledRoute,
  readCompiledAuthority,
} from "../targets/slug-bindings.ts";
import { compiledWire } from "../mock/providers.ts";
import {
  GUARD_OUTPUT_CAP,
  GUARD_OUTPUT_CAP_ENV,
  GUARD_OUTPUT_RESERVE_ENV,
  SPEND_LEDGER_ENV,
  SPEND_STOP_ENV,
  cappedCall,
  createSpendGuard,
  guardEndpoint,
  holdUsd,
  sealedPrices,
  spendGuardFromEnvironment,
  usageUsd,
  previewReservation,
} from "../mock/spend-guard.ts";

const PRICES = compilePriceCard({
  input: "2",
  output: "10",
  cachedInput: "0.2",
  cacheWrite: "2.5",
});

// A tiered Chat card shaped like an xAI one: $2/M input, $6/M output, $0.5/M
// cache hits, and the whole request repriced above 199,999 input tokens.
const TIERED_CHAT = "fixture-tiered-chat";
const TIERED_CHAT_PRICES = new Map([
  [
    `xai-chat-completions--${TIERED_CHAT}`,
    compilePriceCard({
      input: "2",
      output: "6",
      cachedInput: "0.5",
      tiers: [
        {
          aboveInputTokens: 199_999,
          input: "4",
          output: "12",
          cachedInput: "1",
        },
      ],
    }),
  ],
]);

const call = (
  body: Record<string, unknown> = {},
  bodyBytes = 1_000,
  wire = "messages",
) => ({
  provider: "anthropic",
  wire,
  model: "fixture-messages-model",
  body,
  bodyBytes,
});

const close = (actual: number | undefined, expected: number) =>
  assert.ok(
    actual !== undefined && Math.abs(actual - expected) < 1e-12,
    `${actual} vs ${expected}`,
  );

test("bounded recordings price and gate final UTF-8 JSON including injected cap and tool history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-bounded-size-"));
  const prices = new Map([
    ["anthropic-messages--fixture-messages-model", PRICES],
  ]);
  try {
    for (const cap of [undefined, 10]) {
      for (const excess of [0, 1]) {
        const body: Record<string, unknown> = {
          messages: [
            { role: "assistant", reasoning_content: "é🙂", content: "" },
          ],
        };
        if (cap !== undefined) body.max_tokens = cap;
        const overhead = previewReservation(call(body, 0), prices).bodyBytes;
        (body.messages as Record<string, unknown>[])[0]!.content = "x".repeat(
          32768 - overhead + excess,
        );
        const preview = previewReservation(call(body, 0), prices);
        assert.equal(preview.bodyBytes, 32768 + excess);
        assert.equal(Buffer.byteLength(preview.serializedBody), 32768 + excess);
        const guard = createSpendGuard({
          ledgerPath: join(directory, `${cap}-${excess}.json`),
          stopUsd: 1,
          prices,
          maxForwardCalls: 18,
          maxRequestBytes: 32768,
        });
        const ticket = await guard.reserve(call(body, 0));
        if (excess) {
          assert.ok("refused" in ticket);
          assert.equal(guard.ledger().calls[0]?.basis, "refused");
        } else {
          assert.ok("settle" in ticket);
          assert.equal(ticket.serializedBody, preview.serializedBody);
          assert.equal(
            JSON.parse(ticket.serializedBody).max_tokens,
            cap ?? 16000,
          );
          close(
            guard.ledger().calls[0]?.holdUsd,
            holdUsd(PRICES, call(body, 32768), cap ?? 16000),
          );
          await ticket.settle(200, undefined);
        }
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the recorder forwards the exact gated serialization at most eighteen times and preserves paired provenance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-forward-gate-"));
  const received: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const upstream = createServer(
    (request, response) =>
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received.push(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: "synthetic",
            choices: [{ message: { role: "assistant", content: "ok" } }],
          }),
        );
      })(),
  );
  const origin = await listenLoopback(upstream);
  const guard = createSpendGuard({
    ledgerPath: join(directory, "shared.json"),
    stopUsd: 1,
    maxForwardCalls: 18,
    maxRequestBytes: 32768,
    prices: new Map([["deepinfra-chat-completions--synthetic-chat", PRICES]]),
  });
  const proxy = await startMockProxy({
    mode: "record",
    recordingPath: join(directory, "unused.jsonl"),
    credentials: { DEEPINFRA_API_KEY: "synthetic-placeholder" },
    upstreamBases: { deepinfra: origin },
    spend: guard,
  });
  // The maintained endpoint sink writes the paired request/sent-request rows.
  try {
    const post = (body: Record<string, unknown>) =>
      fetch(
        `${proxy.origin}/_upstream/api.deepinfra.com/v1/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer local-provider-stub",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
    const body = {
      model: "synthetic-chat",
      messages: [{ role: "user", content: "hello" }],
      max_completion_tokens: 1,
    };
    for (let index = 0; index < 18; index++) {
      const response = await post(body);
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.equal((await post(body)).status, 503);
    assert.equal(received.length, 18);
    assert.ok(received.every((text) => text === JSON.stringify(body)));
    rows.push(
      ...(await readFile(join(directory, "unused.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
    assert.deepEqual(rows[0]?.request_body, body);
    assert.deepEqual(rows[0]?.sent_request_body, body);
    assert.equal(
      guard.ledger().calls.filter((entry) => entry.basis !== "refused").length,
      18,
    );
  } finally {
    await proxy.close();
    await closeServer(upstream);
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounded forwards serialize and the shared cumulative eighteenth-call limit cannot replenish failed or orphaned calls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-bounded-calls-"));
  const ledgerPath = join(directory, "shared.json");
  const options = {
    ledgerPath,
    stopUsd: 1,
    prices: new Map([["anthropic-messages--fixture-messages-model", PRICES]]),
    maxForwardCalls: 18,
    maxRequestBytes: 32768,
  };
  try {
    let guard = createSpendGuard(options);
    const first = await guard.reserve(call({ max_tokens: 1 }, 0));
    assert.ok("settle" in first);
    let secondAdmitted = false;
    const waiting = guard.reserve(call({ max_tokens: 1 }, 0)).then((ticket) => {
      secondAdmitted = true;
      return ticket;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(secondAdmitted, false);
    await first.settle(502, undefined);
    const second = await waiting;
    assert.ok("settle" in second);
    // Simulated process loss: held reservation persists and counts on reopen.
    guard = createSpendGuard(options);
    assert.equal(guard.ledger().calls[1]?.basis, "orphaned");
    for (let index = 2; index < 18; index++) {
      const ticket = await guard.reserve(call({ max_tokens: 1 }, 0));
      assert.ok("settle" in ticket);
      await ticket.settle(502, undefined);
    }
    assert.equal(guard.ledger().calls.length, 18);
    assert.ok("refused" in (await guard.reserve(call({ max_tokens: 1 }, 0))));
    assert.equal(guard.ledger().calls.at(-1)?.basis, "refused");
    assert.ok(
      "refused" in
        (await createSpendGuard(options).reserve(call({ max_tokens: 1 }, 0))),
    );
    for (const override of [
      { maxForwardCalls: 19 },
      { maxRequestBytes: 32769 },
      { maxForwardCalls: undefined },
      { stopUsd: 2 },
    ]) {
      assert.throws(
        () => createSpendGuard({ ...options, ...override }),
        /another/,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("chat totals include additive reasoning without double counting bundled reasoning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const ledgerPath = join(directory, "spend.json");
    const guard = createSpendGuard({
      ledgerPath,
      stopUsd: 10,
      prices: TIERED_CHAT_PRICES,
    });
    // Base rates: $2/M input, $6/M output; no cache writes or hits.
    // (796 * 2 + (1750 - 796) * 6) / 1e6 = $0.007316.
    for (const [completion, total, expected] of [
      [16, 1750, 0.007316],
      [954, 1750, 0.007316],
      [954, undefined, 0.007316],
      [16, undefined, 0.001688],
      [954, 812, 0.007316],
    ] as const) {
      const ticket = await guard.reserve({
        provider: "xai",
        wire: "chat-completions",
        model: TIERED_CHAT,
        body: { max_completion_tokens: 1000 },
        bodyBytes: 2000,
      });
      assert.ok("settle" in ticket);
      await ticket.settle(200, {
        usage: {
          prompt_tokens: 796,
          completion_tokens: completion,
          completion_tokens_details: { reasoning_tokens: 938 },
          ...(total === undefined ? {} : { total_tokens: total }),
        },
      });
      const persisted = JSON.parse(await readFile(ledgerPath, "utf8"));
      assert.equal(persisted.calls.at(-1).basis, "usage");
      close(persisted.calls.at(-1).usd, expected);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const [label, details] of [
  [
    "cache subset above gross input",
    { prompt_tokens_details: { cached_tokens: 797 } },
  ],
  ...[
    null,
    -1,
    1.5,
    "1750",
    MAX_PRICED_TOKENS + 1,
    Number.MAX_SAFE_INTEGER + 1,
  ].map(
    (total_tokens) =>
      [
        `malformed chat total ${JSON.stringify(total_tokens)}`,
        { total_tokens },
      ] as const,
  ),
] as const) {
  test(`${label} retains the persisted hold`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
    try {
      const ledgerPath = join(directory, "spend.json");
      const guard = createSpendGuard({
        ledgerPath,
        stopUsd: 10,
        prices: TIERED_CHAT_PRICES,
      });
      const ticket = await guard.reserve({
        provider: "xai",
        wire: "chat-completions",
        model: TIERED_CHAT,
        body: { max_completion_tokens: 1000 },
        bodyBytes: 1000,
      });
      assert.ok("settle" in ticket);
      await ticket.settle(200, {
        usage: { prompt_tokens: 796, completion_tokens: 16, ...details },
      });
      const persisted = JSON.parse(await readFile(ledgerPath, "utf8"));
      assert.equal(persisted.calls.at(-1).basis, "hold");
      close(persisted.calls.at(-1).usd, 0.008);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("unpriceable reported counts retain the persisted hold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: 100,
      prices: TIERED_CHAT_PRICES,
    });
    for (const invalid of [
      200_000.5,
      MAX_PRICED_TOKENS + 1,
      Number.MAX_SAFE_INTEGER + 1,
      -1,
      null,
    ]) {
      const ticket = await guard.reserve({
        provider: "xai",
        wire: "chat-completions",
        model: TIERED_CHAT,
        body: { max_completion_tokens: 100 },
        bodyBytes: 200_000,
      });
      assert.ok("settle" in ticket);
      await ticket.settle(200, {
        usage: { prompt_tokens: invalid, completion_tokens: 100 },
      });
      const entry = guard.ledger().calls.at(-1);
      assert.equal(entry?.basis, "hold");
      close(entry?.usd, 0.8012);
    }
    const persisted = JSON.parse(
      await readFile(join(directory, "spend.json"), "utf8"),
    );
    assert.ok(
      persisted.calls.every(
        (entry: { basis: string; usd: number }) =>
          entry.basis === "hold" && entry.usd === 0.8012,
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid optional counts and overflowing gross counts cannot settle as cheap usage", () => {
  for (const usage of [
    { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0.5 },
    {
      input_tokens: MAX_PRICED_TOKENS,
      output_tokens: 1,
      cache_read_input_tokens: 1,
    },
    {
      input_tokens: 10,
      output_tokens: 1,
      cache_creation_input_tokens: 2,
      cache_creation: { ephemeral_5m_input_tokens: -1 },
    },
  ])
    assert.equal(usageUsd("messages", PRICES, { usage }), undefined);
  assert.equal(
    usageUsd("generate-content", PRICES, {
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: MAX_PRICED_TOKENS,
        thoughtsTokenCount: 1,
      },
    }),
    undefined,
  );
  assert.equal(
    usageUsd("responses", PRICES, {
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: null },
      },
    }),
    undefined,
  );
});

test("Cohere Chat bounds output and settles only explicit billed token units", () => {
  const prices = new Map([["cohere-chat--fixture", PRICES]]);
  const call = {
    provider: "cohere",
    wire: "chat",
    model: "fixture",
    body: { max_tokens: 200 },
    bodyBytes: 100,
  };
  const held = previewReservation(call, prices, 100);
  assert.equal(held.endpoint, "cohere-chat--fixture");
  assert.deepEqual(held.body, { max_tokens: 100 });
  close(held.holdUsd, 0.00125);

  const tokens = { input_tokens: 70, output_tokens: 20 };
  const billed = { input_tokens: 9, output_tokens: 20 };
  close(
    usageUsd("chat", PRICES, { usage: { tokens, billed_units: billed } }),
    0.000218,
  );
  assert.equal(usageUsd("chat", PRICES, { usage: { tokens } }), undefined);
  for (const billed_units of [
    { ...billed, search_units: 1 },
    { ...billed, input_tokens: -1 },
  ]) {
    assert.equal(
      usageUsd("chat", PRICES, { usage: { tokens, billed_units } }),
      undefined,
    );
  }
});

test("unsupported caps and byte-derived holds refuse before forwarding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    for (const [index, request] of [
      call({ max_tokens: 1.5 }),
      call({ max_tokens: MAX_PRICED_TOKENS + 1 }),
      call({ max_tokens: null }),
      call({ max_tokens: 1 }, MAX_PRICED_TOKENS * 2 + 1),
      call({ max_tokens: 1 }, -1),
    ].entries()) {
      const guard = createSpendGuard({
        ledgerPath: join(directory, `${index}.json`),
        stopUsd: 100,
        prices,
      });
      assert.ok("refused" in (await guard.reserve(request)));
      assert.equal(guard.ledger().calls[0]?.basis, "refused");
    }
    assert.throws(() =>
      cappedCall(
        call(
          { max_completion_tokens: 10, max_tokens: 1.5 },
          10,
          "chat-completions",
        ),
      ),
    );
    assert.throws(() =>
      holdUsd(PRICES, call({}, 0, "generate-content"), MAX_PRICED_TOKENS),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// The tier rule stated apart from the guard: the whole request is priced at
// the highest tier whose threshold its input exceeds, input at the highest of
// the named rates.
function tierUsd(
  card: PriceCard,
  inputTokens: number,
  outputTokens: number,
  inputRates: readonly (keyof PriceRates)[],
) {
  const rates =
    [...card.tiers]
      .sort((a, b) => b.aboveInputTokens - a.aboveInputTokens)
      .find((tier) => inputTokens > tier.aboveInputTokens) ?? card.base;
  return ratesUsd(rates, inputTokens, outputTokens, inputRates);
}

function ratesUsd(
  rates: PriceRates,
  inputTokens: number,
  outputTokens: number,
  inputRates: readonly (keyof PriceRates)[],
) {
  const input = inputRates
    .map((key) => rates[key] as bigint | undefined)
    .filter((rate): rate is bigint => rate !== undefined)
    .reduce((max, rate) => (rate > max ? rate : max));
  return (
    Number(BigInt(inputTokens) * input + BigInt(outputTokens) * rates.output) /
    1e12
  );
}

const RESPONSES_INPUT_RATES = ["input", "cacheWrite"] as const;
const HOLD_INPUT_RATES = [
  "input",
  "cachedInput",
  "cacheWrite",
  "cacheWriteLong",
] as const;

// A tier that charges what the base or the tier below it charges would let a
// guard that ignores tiers pass, so each tier must change the charge just
// above its threshold under every input-rate set the tests use.
function tieredCard(prefix: string) {
  const found = [...sealedPrices(TEST_CATALOGUE_PATH)].find(
    ([endpoint, card]) => {
      if (!endpoint.startsWith(prefix) || card.tiers.length === 0) return false;
      const tiers = [...card.tiers].sort(
        (a, b) => a.aboveInputTokens - b.aboveInputTokens,
      );
      return tiers.every((tier, index) =>
        [RESPONSES_INPUT_RATES, HOLD_INPUT_RATES].every((inputRates) => {
          const at = (rates: PriceRates) =>
            ratesUsd(rates, tier.aboveInputTokens + 1, 100, inputRates);
          const charge = at(tier);
          return (
            charge > 0 &&
            charge !== at(card.base) &&
            charge !== at(index === 0 ? card.base : tiers[index - 1]!)
          );
        }),
      );
    },
  );
  assert.ok(
    found,
    `the test catalogue needs a ${prefix} price card whose every tier changes the charge from the base and the tier below`,
  );
  return found;
}

test("sealed context tiers reprice the whole responses request at their exact boundaries", () => {
  const [, card] = tieredCard("openai-responses--");
  for (const tier of card.tiers) {
    for (const input of [tier.aboveInputTokens, tier.aboveInputTokens + 1]) {
      close(
        usageUsd("responses", card, {
          usage: { input_tokens: input, output_tokens: 100 },
        }),
        tierUsd(card, input, 100, RESPONSES_INPUT_RATES),
      );
    }
  }
});

test("the sealed chat tier hold refuses a request above the stop", async () => {
  const [endpoint, card] = tieredCard("openai-chat-completions--");
  const model = endpoint.slice("openai-chat-completions--".length);
  const prices = sealedPrices(TEST_CATALOGUE_PATH);
  const inputTokens =
    Math.min(...card.tiers.map((tier) => tier.aboveInputTokens)) + 1;
  const hold = tierUsd(card, inputTokens, 100, HOLD_INPUT_RATES);
  assert.ok(hold > 0);
  const request = {
    provider: "openai",
    wire: "chat-completions",
    model,
    body: { max_completion_tokens: 100 },
    bodyBytes: inputTokens,
  };
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: hold * 0.75,
      prices,
    });
    const ticket = await guard.reserve(request);
    assert.ok("refused" in ticket);
    assert.ok(
      ticket.refused.includes(`worst case $${hold.toFixed(2)}`),
      ticket.refused,
    );
    assert.equal(guard.ledger().tripped, true);
    const funded = createSpendGuard({
      ledgerPath: join(directory, "funded.json"),
      stopUsd: hold * 2,
      prices,
    });
    const accepted = await funded.reserve(request);
    assert.ok("settle" in accepted);
    close(funded.ledger().heldUsd, hold);
    await accepted.settle(200, {
      usage: { prompt_tokens: inputTokens, completion_tokens: 100 },
    });
    close(
      funded.ledger().settledUsd,
      tierUsd(card, inputTokens, 100, ["input", "cacheWrite"]),
    );
    assert.equal(funded.ledger().calls[0]?.basis, "usage");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a call is charged its reported usage at the sealed rates, cache reads and writes included", () => {
  close(
    usageUsd("messages", PRICES, {
      usage: {
        input_tokens: 1_000,
        cache_read_input_tokens: 10_000,
        cache_creation_input_tokens: 2_000,
        output_tokens: 500,
      },
    }),
    (1_000 * 2 + 10_000 * 0.2 + 2_000 * 2.5 + 500 * 10) / 1e6,
  );
  // OpenAI-shaped usage cannot say what was written to cache, so uncached
  // input is charged at the write rate where that is higher.
  close(
    usageUsd("responses", PRICES, {
      usage: {
        input_tokens: 5_000,
        input_tokens_details: { cached_tokens: 4_000 },
        output_tokens: 100,
      },
    }),
    (1_000 * 2.5 + 4_000 * 0.2 + 100 * 10) / 1e6,
  );
  close(
    usageUsd("chat-completions", PRICES, {
      usage: {
        prompt_tokens: 300,
        prompt_tokens_details: { cached_tokens: 100 },
        completion_tokens: 50,
      },
    }),
    (200 * 2.5 + 100 * 0.2 + 50 * 10) / 1e6,
  );
  close(
    usageUsd(
      "chat-completions",
      compilePriceCard({ input: "2", output: "10" }),
      { usage: { prompt_tokens: 300, completion_tokens: 50 } },
    ),
    (300 * 2 + 50 * 10) / 1e6,
  );
  close(
    usageUsd("generate-content", PRICES, {
      usageMetadata: {
        promptTokenCount: 800,
        cachedContentTokenCount: 300,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 60,
      },
    }),
    (500 * 2 + 300 * 0.2 + 100 * 10) / 1e6,
  );
  assert.equal(
    usageUsd("messages", PRICES, { error: { type: "overloaded" } }),
    undefined,
  );
  // An empty Gemini answer leaves its zero candidate count out (a live
  // flash-lite turn did).
  close(
    usageUsd("generate-content", PRICES, {
      usageMetadata: { promptTokenCount: 126, totalTokenCount: 126 },
    }),
    (126 * 2) / 1e6,
  );
});

test("gross input selects tiers on every wire and complete TTL reports price long writes", () => {
  const rates = {
    input: "2",
    output: "10",
    cachedInput: "0.2",
    cacheWrite: "2.5",
    cacheWriteLong: "4",
  };
  const card = compilePriceCard({
    ...rates,
    tiers: [
      {
        aboveInputTokens: 100,
        input: "4",
        output: "20",
        cachedInput: "0.4",
        cacheWrite: "5",
        cacheWriteLong: "8",
      },
    ],
  });
  for (const [wire, body, expected] of [
    [
      "responses",
      {
        usage: {
          input_tokens: 101,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 20 },
        },
      },
      613 / 1e6,
    ],
    [
      "chat-completions",
      {
        usage: {
          prompt_tokens: 101,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 20 },
        },
      },
      613 / 1e6,
    ],
    [
      "generate-content",
      {
        usageMetadata: {
          promptTokenCount: 101,
          cachedContentTokenCount: 20,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
        },
      },
      532 / 1e6,
    ],
    [
      "messages",
      {
        usage: {
          input_tokens: 41,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 40,
          output_tokens: 10,
          cache_creation: {
            ephemeral_5m_input_tokens: 10,
            ephemeral_1h_input_tokens: 30,
          },
        },
      },
      662 / 1e6,
    ],
    // Incomplete breakdowns keep the shared pricer's default write rate.
    [
      "messages",
      {
        usage: {
          input_tokens: 41,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 40,
          output_tokens: 10,
          cache_creation: {
            ephemeral_5m_input_tokens: 10,
            ephemeral_1h_input_tokens: 20,
          },
        },
      },
      572 / 1e6,
    ],
  ] as const)
    close(usageUsd(wire, card, body), expected);
  for (const wire of [
    "responses",
    "chat-completions",
    "messages",
    "generate-content",
  ]) {
    close(
      holdUsd(card, call({}, 101, wire), 10),
      (808 + (wire === "generate-content" ? 400 : 200)) / 1e6,
    );
    close(
      holdUsd(card, call({}, 100, wire), 10),
      (400 + (wire === "generate-content" ? 200 : 100)) / 1e6,
    );
  }
});

test("a request with no output cap is forwarded with the guard's cap, which its hold assumes", () => {
  for (const [wire, body, forwarded] of [
    [
      "responses",
      { model: "m", input: "Hi" },
      { model: "m", input: "Hi", max_output_tokens: GUARD_OUTPUT_CAP },
    ],
    [
      "chat-completions",
      { model: "m" },
      { model: "m", max_completion_tokens: GUARD_OUTPUT_CAP },
    ],
    [
      "generate-content",
      { contents: [], generationConfig: { temperature: 1 } },
      {
        contents: [],
        generationConfig: { temperature: 1, maxOutputTokens: GUARD_OUTPUT_CAP },
      },
    ],
  ] as const) {
    const capped = cappedCall(call(body, 1_000, wire));
    assert.equal(capped.cap, GUARD_OUTPUT_CAP, wire);
    assert.deepEqual(capped.forward, forwarded, wire);
    assert.deepEqual(
      body,
      wire === "generate-content"
        ? { contents: [], generationConfig: { temperature: 1 } }
        : body,
      "the caller's body is left alone",
    );
  }
  // A stated cap is kept, and is what the call is held at.
  assert.deepEqual(cappedCall(call({ max_tokens: 1_000 })), { cap: 1_000 });
  assert.deepEqual(
    cappedCall(call({ max_tokens: 900 }, 1_000, "chat-completions")),
    { cap: 900 },
  );
  assert.equal(
    holdUsd(PRICES, call({ max_tokens: 1_000 }, 4_000), 1_000),
    (4_000 * 2.5 + 1_000 * 10) / 1e6,
  );
  // Gemini's thoughts are held for as well.
  assert.equal(
    holdUsd(PRICES, call({}, 0, "generate-content"), 1_000),
    (2_000 * 10) / 1e6,
  );
});

test("on a Chat host that reads only max_tokens, the guard caps and holds the call by max_tokens", () => {
  const deepseek = (body: Record<string, unknown>) => ({
    provider: "deepseek",
    wire: "chat-completions",
    model: "host-model",
    body,
    bodyBytes: 1_000,
  });
  const body = { messages: [] };
  assert.deepEqual(cappedCall(deepseek(body)), {
    cap: GUARD_OUTPUT_CAP,
    forward: { messages: [], max_tokens: GUARD_OUTPUT_CAP },
  });
  assert.deepEqual(body, { messages: [] }, "the caller's body is left alone");
  assert.deepEqual(cappedCall(deepseek({ max_tokens: 700 })), { cap: 700 });
  // The host ignores max_completion_tokens, so it neither caps nor sizes the hold.
  assert.deepEqual(cappedCall(deepseek({ max_completion_tokens: 700 })), {
    cap: GUARD_OUTPUT_CAP,
    forward: { max_completion_tokens: 700, max_tokens: GUARD_OUTPUT_CAP },
  });
});

test("a call that fits only once calls in flight settle waits for them, and one that cannot fit is refused with everything after it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const ledgerPath = join(directory, "spend.json");
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    // Each hold is 1,000 input tokens at $2.5 plus 10,000 output tokens at $10: $0.1025.
    const guard = createSpendGuard({ ledgerPath, stopUsd: 0.25, prices });
    const body = { max_tokens: 10_000 };
    const first = await guard.reserve(call(body));
    const second = await guard.reserve(call(body));
    assert.ok("settle" in first && "settle" in second);
    // Both holds are on disk before anything is forwarded.
    assert.deepEqual(
      JSON.parse(await readFile(ledgerPath, "utf8")).calls.map(
        (entry: { basis: string }) => entry.basis,
      ),
      ["held", "held"],
    );
    // A third would pass the stop only with both in flight: it waits.
    const waiting: { ticket?: Awaited<ReturnType<typeof guard.reserve>> } = {};
    const pending = guard.reserve(call(body)).then((ticket) => {
      waiting.ticket = ticket;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      waiting.ticket,
      undefined,
      "it waits while both are in flight",
    );
    await first.settle(200, { usage: { input_tokens: 10, output_tokens: 10 } });
    await pending;
    const third = waiting.ticket as
      Awaited<ReturnType<typeof guard.reserve>> | undefined;
    if (third === undefined || !("settle" in third)) {
      throw new Error("it goes once the first settles");
    }
    // No usage: charged its whole hold.
    await second.settle(529, undefined);
    await third.settle(200, { usage: { input_tokens: 10, output_tokens: 10 } });
    // Settled spend is now $0.1027; a $0.20 hold cannot fit whatever settles.
    const refused = await guard.reserve(call({ max_tokens: 20_000 }, 0));
    assert.ok("refused" in refused);
    assert.match(
      refused.refused,
      /\$0\.10 settled \+ this call's worst case \$0\.20 would pass the \$0\.25 stop; no further provider calls/u,
    );
    // Tripped: even a call that would fit is refused.
    const after = await guard.reserve(call({ max_tokens: 1 }, 2));
    assert.ok("refused" in after);
    assert.match(after.refused, /the \$0\.25 stop was reached/u);
    const ledger = guard.ledger();
    assert.equal(ledger.tripped, true);
    assert.deepEqual(
      ledger.calls.map((entry) => entry.basis),
      ["usage", "hold", "usage", "refused", "refused"],
    );
    close(
      ledger.settledUsd,
      (3 * (10 * 2 + 10 * 10)) / 1e6 + 0.1025 - (10 * 2 + 10 * 10) / 1e6,
    );
    assert.equal(ledger.heldUsd, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a hold an earlier command never settled counts as spent, and the ledger is the run's", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const ledgerPath = join(directory, "spend.json");
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    await writeFile(
      ledgerPath,
      JSON.stringify({
        schema: "aa-router.live-spend-ledger/v1",
        stopUsd: 0.25,
        tripped: false,
        calls: [
          {
            id: 1,
            at: "t",
            provider: "anthropic",
            model: "fixture-messages-model",
            status: null,
            usd: 0.2,
            basis: "held",
          },
        ],
      }),
    );
    const next = createSpendGuard({ ledgerPath, stopUsd: 0.25, prices });
    assert.equal(next.ledger().settledUsd, 0.2);
    assert.equal(next.ledger().calls[0]?.basis, "orphaned");
    // $0.20 orphaned + a $0.1025 hold cannot fit.
    assert.ok("refused" in (await next.reserve(call({ max_tokens: 10_000 }))));
    assert.throws(
      () => createSpendGuard({ ledgerPath, stopUsd: 5, prices }),
      /belongs to another stop/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a call with no guard price is refused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: 10,
      prices: sealedPrices(TEST_CATALOGUE_PATH),
    });
    const refused = await guard.reserve({ ...call(), model: "no-such-model" });
    assert.ok("refused" in refused);
    assert.match(
      refused.refused,
      /no guard price for anthropic-messages--no-such-model/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Azure Messages reserves and settles using its reviewed ProviderAPI pricing identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  const request = {
    ...call({ max_tokens: 100 }),
    provider: "azure",
    model: "fixture-foundry-model",
  };
  const endpoint = "azure-foundry-messages--fixture-foundry-model";
  try {
    assert.equal(guardEndpoint(request), endpoint);
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: 1,
      prices: new Map([[endpoint, PRICES]]),
    });
    const ticket = await guard.reserve(request);
    assert.ok("settle" in ticket);
    close(guard.ledger().heldUsd, (1000 * 2.5 + 100 * 10) / 1e6);
    assert.equal(guard.ledger().calls[0]?.basis, "held");
    await ticket.settle(200, {
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 2,
      },
    });
    const ledger = guard.ledger();
    assert.equal(ledger.heldUsd, 0);
    close(ledger.settledUsd, (10 * 2 + 3 * 10 + 4 * 0.2 + 2 * 2.5) / 1e6);
    assert.equal(ledger.calls[0]?.basis, "usage");
    assert.equal(ledger.calls[0]?.provider, "azure");
    assert.equal(ledger.calls[0]?.model, request.model);
    assert.equal(ledger.calls[0]?.status, 200);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Azure guard refuses absent, inferred or foreign pricing identities", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  const endpoint = "azure-foundry-messages--fixture-foundry-model";
  try {
    for (const [name, provider, wire, priceEndpoint] of [
      ["missing", "azure", "messages", undefined],
      [
        "inferred",
        "azure",
        "messages",
        "azure-messages--fixture-foundry-model",
      ],
      [
        "foreign-price",
        "azure",
        "messages",
        "anthropic-messages--fixture-foundry-model",
      ],
      ["foreign-provider", "fixture-foreign-provider", "messages", endpoint],
      ["foreign-wire", "azure", "responses", endpoint],
    ] as const) {
      const guard = createSpendGuard({
        ledgerPath: join(directory, `${name}.json`),
        stopUsd: 1,
        prices: new Map(
          priceEndpoint === undefined ? [] : [[priceEndpoint, PRICES]],
        ),
      });
      const ticket = await guard.reserve({
        ...call({ max_tokens: 100 }),
        provider,
        wire,
        model: "fixture-foundry-model",
      });
      assert.ok("refused" in ticket, name);
      assert.match(ticket.refused, /no guard price/u);
      const ledger = guard.ledger();
      assert.equal(ledger.tripped, true);
      assert.equal(ledger.heldUsd, 0);
      assert.equal(ledger.settledUsd, 0);
      assert.deepEqual(
        ledger.calls.map((entry) => entry.basis),
        ["refused"],
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a run's injected output cap replaces the guard's, on the forwarded body and in its hold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    const reserveUncapped = async (cap: string | undefined, ledger: string) => {
      const guard = spendGuardFromEnvironment(
        {
          [SPEND_LEDGER_ENV]: join(directory, ledger),
          [SPEND_STOP_ENV]: "5",
          ...(cap === undefined ? {} : { [GUARD_OUTPUT_CAP_ENV]: cap }),
        },
        {},
        prices,
      );
      const reserved = await guard.reserve(call({}, 500));
      assert.ok("settle" in reserved);
      return {
        forwarded: (reserved.forward as { max_tokens?: number }).max_tokens,
        hold: guard.ledger().calls[0]?.holdUsd,
      };
    };
    const fallback = await reserveUncapped(undefined, "default.json");
    assert.equal(fallback.forwarded, GUARD_OUTPUT_CAP);
    close(fallback.hold, (500 * 2.5 + GUARD_OUTPUT_CAP * 10) / 1e6);
    const raised = await reserveUncapped("40000", "raised.json");
    assert.equal(raised.forwarded, 40_000);
    close(raised.hold, (500 * 2.5 + 40_000 * 10) / 1e6);
    for (const refused of ["0", "-1", "1.5", "many"]) {
      await assert.rejects(
        async () => reserveUncapped(refused, `${refused}.json`),
        /must be a positive whole number of tokens/u,
        refused,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("each ledger entry keeps its hold and whether the guard set the output cap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const ledgerPath = join(directory, "spend.json");
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    const guard = createSpendGuard({ ledgerPath, stopUsd: 5, prices });
    const stated = await guard.reserve(call({ max_tokens: 10_000 }));
    const uncapped = await guard.reserve(call({}));
    assert.ok("settle" in stated && "settle" in uncapped);
    await stated.settle(200, {
      usage: { input_tokens: 10, output_tokens: 10 },
    });
    await uncapped.settle(200, undefined);
    const [first, second] = guard.ledger().calls;
    assert.equal(first?.injectedCap, false);
    close(first?.holdUsd, 0.1025);
    assert.ok((first?.usd ?? 1) < (first?.holdUsd ?? 0));
    assert.equal(second?.injectedCap, true);
    close(second?.usd, second?.holdUsd ?? Number.NaN);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every recorder wire is priced under a ProviderAPI's Endpoint", () => {
  // A wire with no ProviderAPI prefix finds no price, so the guard refuses
  // every call it records; the matrix check sees only wires the matrix routes.
  const unpriced = PROVIDER_WIRES.filter((entry) =>
    guardEndpoint({
      provider: entry.provider,
      wire: entry.wire,
      model: "m",
    }).startsWith("?--"),
  ).map((entry) => `${entry.provider}/${entry.wire}`);
  assert.deepEqual(unpriced, []);
});

test("Bedrock Chat reservations use the model's Runtime or Mantle price", () => {
  const prices = new Map([
    ["amazon-bedrock-runtime-chat-completions--fixture-runtime", PRICES],
    [
      "amazon-bedrock-chat-completions--fixture-mantle",
      compilePriceCard({ input: "1", output: "3" }),
    ],
  ]);
  const preview = (model: string) =>
    previewReservation(
      {
        ...call({ max_completion_tokens: 100 }, 1_000, "chat-completions"),
        provider: "amazon-bedrock",
        model,
      },
      prices,
    );
  close(preview("fixture-runtime").holdUsd, (1_000 * 2.5 + 100 * 10) / 1e6);
  close(preview("fixture-mantle").holdUsd, (1_000 * 1 + 100 * 3) / 1e6);
  assert.throws(() => preview("fixture-unknown"), /no guard price/u);
});

test("every compiled matrix route has a sealed spend guard price", async () => {
  const authority = await readCompiledAuthority();
  const deployments = readCatalogue().compiled.deployments;
  const prices = sealedPrices();
  // Every route a matrix cell sends; a direct id has cells only on the
  // dialects its Groups serve.
  const routes = new Set(
    (await buildMatrix()).map((cell) => `${cell.slug}\u0000${cell.protocol}`),
  );
  for (const key of routes) {
    const [slug, protocol] = key.split("\u0000") as [string, string];
    const route = compiledRoute(authority, slug, protocol);
    assert.ok(route, `${slug} ${protocol}`);
    for (const deployment of route.deployments) {
      const { provider, wire } = compiledWire(deployment);
      const member = deployments.find(
        (entry) => entry.deploymentId === deployment.deploymentId,
      );
      assert.ok(member, deployment.deploymentId);
      const endpoint = member.endpointId;
      assert.ok(prices.has(endpoint), endpoint);
      // The guard prices the call under that same Endpoint.
      assert.equal(
        guardEndpoint(
          { provider, wire, model: deployment.upstreamModelId },
          prices,
        ),
        endpoint,
      );
    }
  }
});

test("a run's output cap lowers every cap field the host reads, sets a missing one, and holds at it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-cap-"));
  // Invented rates: the hold prices input at the highest input rate, 2.5.
  const prices = new Map([
    ["anthropic-messages--fixture-messages-model", PRICES],
    ["openai-chat-completions--fixture-chat-model", PRICES],
    ["deepseek-chat-completions--fixture-chat-model", PRICES],
    ["openai-responses--fixture-responses-model", PRICES],
    ["google-generate-content--fixture-gemini-model", PRICES],
  ]);
  const ceiling = 300;
  const chat = (provider: string, body: Record<string, unknown>) => ({
    provider,
    wire: "chat-completions",
    model: "fixture-chat-model",
    body,
    bodyBytes: 0,
  });
  // A token per forwarded byte, and Gemini's output twice over.
  const expectedHold = (wire: string, body: unknown, outputTokens: number) =>
    (Buffer.byteLength(JSON.stringify(body)) * 2.5 +
      outputTokens * (wire === "generate-content" ? 2 : 1) * 10) /
    1e6;
  try {
    for (const [index, [request, forwarded, held, stated, injected]] of (
      [
        // A stated cap above the run's cap is lowered and held at the run's cap.
        [
          call({ max_tokens: 5_000 }, 0),
          { max_tokens: 300 },
          300,
          5_000,
          false,
        ],
        // A Chat host reading both fields has both lowered.
        [
          chat("openai", { max_completion_tokens: 5_000, max_tokens: 4_000 }),
          { max_completion_tokens: 300, max_tokens: 300 },
          300,
          5_000,
          false,
        ],
        // A host reading only max_tokens has it lowered, and the other field too.
        [
          chat("deepseek", { max_completion_tokens: 9_000, max_tokens: 4_000 }),
          { max_completion_tokens: 300, max_tokens: 300 },
          300,
          4_000,
          false,
        ],
        // A missing cap is set to the run's cap, not GUARD_OUTPUT_CAP.
        [
          {
            provider: "openai",
            wire: "responses",
            model: "fixture-responses-model",
            body: { input: "Hi" },
            bodyBytes: 0,
          },
          { input: "Hi", max_output_tokens: 300 },
          300,
          undefined,
          true,
        ],
        // A stated Responses cap above the run's cap is lowered.
        [
          {
            provider: "openai",
            wire: "responses",
            model: "fixture-responses-model",
            body: { input: "Hi", max_output_tokens: 7_000 },
            bodyBytes: 0,
          },
          { input: "Hi", max_output_tokens: 300 },
          300,
          7_000,
          false,
        ],
        // Gemini's nested cap is lowered in place.
        [
          {
            provider: "google",
            wire: "generate-content",
            model: "fixture-gemini-model",
            body: {
              contents: [],
              generationConfig: { temperature: 1, maxOutputTokens: 8_000 },
            },
            bodyBytes: 0,
          },
          {
            contents: [],
            generationConfig: { temperature: 1, maxOutputTokens: 300 },
          },
          300,
          8_000,
          false,
        ],
        // A cap at or below the run's cap is forwarded and held as stated.
        [call({ max_tokens: 120 }, 0), undefined, 120, undefined, false],
      ] as const
    ).entries()) {
      const guard = createSpendGuard({
        ledgerPath: join(directory, `${index}.json`),
        stopUsd: 1,
        prices,
        maxOutputTokens: ceiling,
      });
      const ticket = await guard.reserve(request);
      assert.ok("settle" in ticket, String(index));
      assert.deepEqual(ticket.forward, forwarded, String(index));
      const sent = forwarded ?? request.body;
      assert.deepEqual(JSON.parse(ticket.serializedBody!), sent);
      const [entry] = guard.ledger().calls;
      close(entry?.holdUsd, expectedHold(request.wire, sent, held));
      assert.deepEqual(
        entry?.clampedCap,
        stated === undefined ? undefined : { held, stated },
        String(index),
      );
      assert.equal(entry?.injectedCap, injected, String(index));
      assert.equal(guard.ledger().maxOutputTokens, ceiling);
      await ticket.settle(200, undefined);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("under a run's output cap, an unparseable cap, an oversized final body or an unpriced call is refused with every call after it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-cap-refuse-"));
  const prices = new Map([
    ["anthropic-messages--fixture-messages-model", PRICES],
  ]);
  try {
    const oversized = { messages: [{ role: "user", content: "x".repeat(60) }] };
    // Within the byte bound as received; over it once the cap is set.
    const bytes = Buffer.byteLength(JSON.stringify(oversized)) + 5;
    for (const [index, request] of [
      call({ max_tokens: "lots" }, 0),
      call({ max_tokens: 1.5 }, 0),
      call(oversized, 0),
      { ...call({ max_tokens: 10 }, 0), model: "fixture-unpriced-model" },
    ].entries()) {
      const guard = createSpendGuard({
        ledgerPath: join(directory, `${index}.json`),
        stopUsd: 100,
        prices,
        maxOutputTokens: 300,
        maxRequestBytes: bytes,
      });
      assert.ok("refused" in (await guard.reserve(request)), String(index));
      assert.ok(
        "refused" in (await guard.reserve(call({ max_tokens: 10 }, 0))),
        "later calls are refused too",
      );
      assert.equal(guard.ledger().tripped, true);
      assert.ok(
        guard.ledger().calls.every((entry) => entry.basis === "refused"),
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a hold prices output at a reasoning rate above the output rate", () => {
  const reasoning = compilePriceCard({
    input: "2",
    output: "10",
    reasoningOutput: "15",
  });
  close(
    holdUsd(reasoning, call({}, 4_000), 1_000),
    (4_000 * 2 + 1_000 * 15) / 1e6,
  );
});

test("a guard's extra hold raises a call's hold to it, never lowers it, and a throw refuses the call and every one after", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-extra-"));
  const prices = new Map([
    ["anthropic-messages--fixture-messages-model", PRICES],
  ]);
  // A token per final byte at the highest input rate, 2.5, and 50 output at 10.
  const byteHold = (body: unknown) =>
    (Buffer.byteLength(JSON.stringify(body)) * 2.5 + 50 * 10) / 1e6;
  try {
    for (const [index, extra, expected] of [
      [0, 0.5, () => 0.5],
      [1, 1e-9, byteHold],
      [2, undefined, byteHold],
    ] as const) {
      const guard = createSpendGuard({
        ledgerPath: join(directory, `${index}.json`),
        stopUsd: 1,
        prices,
        maxOutputTokens: 50,
        extraHold: () => extra,
      });
      const body = { max_tokens: 50 };
      const ticket = await guard.reserve(call(body, 0));
      assert.ok("settle" in ticket);
      close(guard.ledger().calls[0]?.holdUsd, expected(body));
    }
    const guard = createSpendGuard({
      ledgerPath: join(directory, "refused.json"),
      stopUsd: 1,
      prices,
      maxOutputTokens: 50,
      extraHold: () => {
        throw new Error("synthetic missing fact");
      },
    });
    const refused = await guard.reserve(call({ max_tokens: 50 }, 0));
    assert.ok("refused" in refused);
    assert.match(refused.refused, /synthetic missing fact/);
    assert.equal(guard.ledger().tripped, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Responses answer's hosted call items are charged their card fee, and a malformed output keeps the hold", () => {
  // Invented card: $2/M input, $10/M output, $0.03 a search.
  const card = compilePriceCard({
    input: "2",
    output: "10",
    toolCalls: { web_search: "0.03" },
  });
  const usage = { input_tokens: 1_000, output_tokens: 100 };
  const tokens = (1_000 * 2 + 100 * 10) / 1e6;
  const search = { type: "web_search_call", id: "ws", status: "completed" };
  const message = { type: "message", content: [] };
  close(usageUsd("responses", card, { usage }), tokens);
  close(usageUsd("responses", card, { usage, output: [message] }), tokens);
  close(
    usageUsd("responses", card, { usage, output: [search, search, message] }),
    tokens + 2 * 0.03,
  );
  assert.equal(
    usageUsd("responses", card, { usage, output: { search } }),
    undefined,
  );
});

test("usage of a token per request byte, or none at all, never settles a run past its stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-byte-"));
  const endpoint = "xai-chat-completions--fixture-byte-model";
  const prices = new Map([
    [endpoint, compilePriceCard({ input: "0.08", output: "0.2" })],
  ]);
  const bodyBytes = 20_000;
  try {
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: 0.01,
      prices,
    });
    for (let index = 0; ; index++) {
      const ticket = await guard.reserve({
        provider: "xai",
        wire: "chat-completions",
        model: "fixture-byte-model",
        body: { max_completion_tokens: 1_000 },
        bodyBytes,
      });
      if ("refused" in ticket) break;
      // Every other call reports no usage and is charged its hold.
      await ticket.settle(
        200,
        index % 2
          ? undefined
          : {
              usage: {
                prompt_tokens: bodyBytes,
                completion_tokens: 1_000,
                total_tokens: bodyBytes + 1_000,
              },
            },
      );
      assert.ok(guard.ledger().settledUsd <= 0.01, `call ${index + 1}`);
    }
    const calls = guard.ledger().calls.filter((e) => e.basis !== "refused");
    assert.ok(calls.length > 1);
    for (const entry of calls)
      close(entry.usd, (bodyBytes * 0.08 + 1_000 * 0.2) / 1e6);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Converse call is capped in inferenceConfig.maxTokens and priced from its usage, cache reads and writes included", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-converse-"));
  const request = {
    provider: "amazon-bedrock",
    wire: "converse",
    model: "fixture.converse-model",
    body: { messages: [], inferenceConfig: { temperature: 0 } },
    bodyBytes: 1_000,
  };
  assert.equal(
    guardEndpoint(request),
    "amazon-bedrock-converse--fixture.converse-model",
  );
  try {
    const guard = createSpendGuard({
      ledgerPath: join(directory, "spend.json"),
      stopUsd: 1,
      prices: new Map([[guardEndpoint(request), PRICES]]),
    });
    const ticket = await guard.reserve(request);
    assert.ok("settle" in ticket);
    assert.deepEqual(ticket.forward, {
      messages: [],
      inferenceConfig: { temperature: 0, maxTokens: GUARD_OUTPUT_CAP },
    });
    await ticket.settle(200, {
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadInputTokens: 50,
        cacheWriteInputTokens: 20,
      },
    });
    const entry = guard.ledger().calls[0];
    assert.equal(entry?.basis, "usage");
    close(entry?.usd, (100 * 2 + 50 * 0.2 + 20 * 2.5 + 10 * 10) / 1e6);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Converse call's one-hour cache writes settle at the long-write rate, and an unknown TTL or a breakdown that misses the reported writes keeps the hold", () => {
  const card = compilePriceCard({
    input: "2",
    output: "10",
    cachedInput: "0.2",
    cacheWrite: "2.5",
    cacheWriteLong: "4",
  });
  const usage = (cacheDetails: unknown) => ({
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 20,
      cacheDetails,
    },
  });
  close(
    usageUsd("converse", card, usage([{ ttl: "1h", inputTokens: 20 }])),
    (100 * 2 + 20 * 4 + 10 * 10) / 1e6,
  );
  close(
    usageUsd(
      "converse",
      card,
      usage([
        { ttl: "5m", inputTokens: 5 },
        { ttl: "1h", inputTokens: 15 },
      ]),
    ),
    (100 * 2 + 5 * 2.5 + 15 * 4 + 10 * 10) / 1e6,
  );
  // Each keeps the whole hold.
  for (const details of [
    [{ ttl: "1d", inputTokens: 20 }],
    { ttl: "1h" },
    [{ ttl: "constructor", inputTokens: 20 }],
    [{ ttl: ["1h"], inputTokens: 20 }],
    [{ ttl: "1h", inputTokens: 10 }],
    [
      { ttl: "1h", inputTokens: 20 },
      { ttl: "5m", inputTokens: 5 },
    ],
  ])
    assert.equal(
      usageUsd("converse", card, usage(details)),
      undefined,
      JSON.stringify(details),
    );
});

test("a run's output reservation holds every call at that output without changing its body, so worst-case calls cannot pass the stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-spend-"));
  try {
    const prices = new Map([
      ["anthropic-messages--fixture-messages-model", PRICES],
    ]);
    const guardWith = (
      reserve: string | undefined,
      ledger: string,
      stop = "3",
    ) =>
      spendGuardFromEnvironment(
        {
          [SPEND_LEDGER_ENV]: join(directory, ledger),
          [SPEND_STOP_ENV]: stop,
          ...(reserve === undefined
            ? {}
            : { [GUARD_OUTPUT_RESERVE_ENV]: reserve }),
        },
        {},
        prices,
      );
    // Each call states a 64-token cap but settles at the whole 130,000-token reservation.
    const worst = { usage: { input_tokens: 500, output_tokens: 130_000 } };
    const guard = guardWith("130000", "reserved.json");
    for (let index = 0; index < 2; index++) {
      const ticket = await guard.reserve(call({ max_tokens: 64 }, 500));
      assert.ok("settle" in ticket);
      assert.equal(
        ticket.forward,
        undefined,
        "the forwarded body keeps its own cap",
      );
      close(
        guard.ledger().calls[index]?.holdUsd,
        (500 * 2.5 + 130_000 * 10) / 1e6,
      );
      await ticket.settle(200, worst);
    }
    // $2.60 settled + a $1.30 hold would pass the $3 stop.
    const refused = await guard.reserve(call({ max_tokens: 64 }, 500));
    assert.ok("refused" in refused);
    assert.match(refused.refused, /would pass the \$3\.00 stop/u);
    assert.ok(guard.ledger().settledUsd <= 3);
    // Without it, the same calls are each held at their 64-token cap and all three are admitted.
    const unreserved = guardWith(undefined, "unreserved.json");
    for (let index = 0; index < 3; index++) {
      const ticket = await unreserved.reserve(call({ max_tokens: 64 }, 500));
      assert.ok("settle" in ticket);
      await ticket.settle(200, worst);
    }
    assert.ok(unreserved.ledger().settledUsd > 3);
    for (const invalid of ["0", "-1", "1.5", "many"]) {
      assert.throws(
        () => guardWith(invalid, `${invalid}.json`),
        /must be a positive whole number of tokens/u,
        invalid,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
