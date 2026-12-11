// The live coding-agent sweep: each coding agent's tool turn on every host of
// every model, through the self-host gateway with real provider keys, one
// test per pair. Its pass is the agent running its tool through the model and
// answering with the result. README.md, "Coding agents on every model".
//
// Run with vitest.coding-agents.config.ts, in a container or on a throwaway
// runner: it starts the real agents. The environment chooses what runs:
//   CODING_AGENT_PAIRS=<ids>        pairs to run, with * for anything
//   CODING_AGENT_SHARD=<file>       instead, a shard a planner wrote
//   TOKEDEX_LIVE_SECRETS_FILE=<file> NAME="value" keys the environment lacks
//   CODING_AGENT_BUDGET_USD=5       start no pair that could pass this spend
//   CODING_AGENT_CONCURRENCY=8      agents running at once
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, test } from "vitest";

import { selectedSecrets } from "../../../scripts/sdk-runtime/live-support.mjs";
import { clientBinaries } from "./clients/pins.ts";
import {
  CATALOGUE_PATH,
  EPHEMERAL_REMOVE_OPTIONS,
  RUNTIME_ROOT,
  TYPESCRIPT_ROOT,
} from "./config/paths.ts";
import {
  codingAgentPairs,
  pairCost,
  selectPairs,
  type CodingAgentPair,
} from "./matrix/coding-agent-pairs.ts";
import {
  runCodingAgentPair,
  type GatewayRequest,
  type PairOutcome,
} from "./run/coding-agent-pair.ts";
import { codingAgentSetup } from "./run/coding-agent-setup.ts";
import { ProviderAwareScheduler } from "./run/scheduler.ts";
import { SpendLimit } from "./run/spend-limit.ts";
import { startCompiledGatewayTarget } from "./targets/gateway-compiled.ts";
import type { Target } from "./targets/types.ts";

declare module "vitest" {
  interface TaskMeta {
    liveOutcome?: string;
    liveReason?: string;
    liveProvider?: string;
    liveRetried?: string;
    spentUsd?: number;
    ranSeconds?: number;
  }
}

type Shard = {
  pairs: readonly string[];
  budgetUsd: number;
  concurrency: number;
  /** Pairs at once on one host. */
  perProvider: Readonly<Record<string, number>>;
};

const env = process.env;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const catalogue = json(CATALOGUE_PATH);
const every = codingAgentPairs(
  catalogue,
  json(join(TYPESCRIPT_ROOT, "catalogue/sdk-runtime/resolved-routers.v1.json")),
);
const shard: Shard =
  env.CODING_AGENT_SHARD === undefined
    ? {
        pairs: selectPairs(every, env.CODING_AGENT_PAIRS ?? "").map(
          ({ id }) => id,
        ),
        budgetUsd: Number(env.CODING_AGENT_BUDGET_USD ?? 5),
        concurrency: Number(env.CODING_AGENT_CONCURRENCY ?? 8),
        perProvider: {},
      }
    : json(env.CODING_AGENT_SHARD);
const byId = new Map(every.map((pair) => [pair.id, pair]));
const pairs = shard.pairs.map((id) => {
  const pair = byId.get(id);
  assert.ok(pair !== undefined, `no coding-agent pair ${id}`);
  return pair;
});
assert.ok(
  pairs.length > 0,
  "no pairs selected: set CODING_AGENT_PAIRS or CODING_AGENT_SHARD",
);

const environment = { ...env };
if (env.TOKEDEX_LIVE_SECRETS_FILE !== undefined) {
  const text = readFileSync(env.TOKEDEX_LIVE_SECRETS_FILE, "utf8");
  const names = new Set(
    [...text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gmu)].map(([, name]) => name),
  );
  for (const [name, value] of Object.entries(selectedSecrets(text, names)))
    environment[name] ||= value as string;
}

const failures = new Map<string, GatewayRequest["error"]>();
const spend = new SpendLimit(shard.budgetUsd);
const estimate = pairCost(catalogue);
const target: Target = await startCompiledGatewayTarget({
  live: true,
  environment,
  onRequest: ({ id, error }) => {
    if (error !== undefined) failures.set(id, error);
  },
  onCost: (usd) => {
    spend.record(usd);
  },
});
const { clientProfile } = target;
assert.ok(clientProfile !== undefined);
await mkdir(RUNTIME_ROOT, { mode: 0o700, recursive: true });
const temporaryRoot = await mkdtemp(join(RUNTIME_ROOT, "coding-agents-"));
const context = {
  ...clientBinaries(env),
  apiKey: target.bearer,
  baseUrl: target.baseUrl,
  requestHeaders: {},
  routerTarget: true,
  stirrupPython: "",
  temporaryRoot,
};
const DEFAULT_PER_PROVIDER = 4;
const scheduler = new ProviderAwareScheduler({
  maxConcurrent: shard.concurrency,
  maxPerProvider: DEFAULT_PER_PROVIDER,
});
const hostOf = (pair: CodingAgentPair) => pair.provider ?? "router";
/** The hosts whose account is closed, and the first refusal: the rest of their pairs would only wait for it again. */
const closedHosts = new Map<string, PairOutcome>();

afterAll(async () => {
  await target.stop();
  await rm(temporaryRoot, EPHEMERAL_REMOVE_OPTIONS);
  console.log(`Spent about $${spend.spentUsd.toFixed(2)}.`);
});

for (const pair of pairs) {
  test.concurrent(pair.id, async ({ task }) => {
    task.meta.liveProvider = hostOf(pair);
    const result = await scheduler.run(
      [hostOf(pair)],
      async () => {
        const closed = closedHosts.get(hostOf(pair));
        if (closed !== undefined) return closed;
        const outcome = await spend.run(estimate(pair), async () => {
          const started = performance.now();
          const ran = await runCodingAgentPair(pair, {
            setup: codingAgentSetup(pair, clientProfile),
            context,
            failureOf: (requestId) => failures.get(requestId),
          });
          task.meta.ranSeconds = (performance.now() - started) / 1_000;
          return ran;
        });
        if (outcome.outcome !== "passed" && outcome.accountClosed === true)
          closedHosts.set(hostOf(pair), outcome);
        return outcome;
      },
      {
        maxPerProvider: shard.perProvider[hostOf(pair)] ?? DEFAULT_PER_PROVIDER,
      },
    );
    task.meta.spentUsd = spend.spentUsd;
    if (result.outcome === "passed") {
      if (result.missed !== undefined) task.meta.liveRetried = result.missed;
      return;
    }
    task.meta.liveOutcome = result.outcome;
    task.meta.liveReason = result.reason;
    if (result.outcome === "failed") assert.fail(result.reason);
    console.warn(`Warning: ${pair.id}: ${result.outcome}: ${result.reason}`);
  });
}
