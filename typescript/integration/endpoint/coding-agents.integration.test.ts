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
import { join } from "node:path";

import { afterAll, test } from "vitest";

import { selectedSecrets } from "../../../scripts/sdk-runtime/live-support.mjs";
import { CATALOGUE_PATH, TYPESCRIPT_ROOT } from "./config/paths.ts";
import {
  codingAgentPairs,
  searchTargets,
  pairCost,
  selectPairs,
  type CodingAgentPair,
} from "./matrix/coding-agent-pairs.ts";
import {
  runCodingAgentPair,
  type AgentAttemptTrace,
  type AgentReceipt,
  type GatewayRequest,
  type PairOutcome,
  type SearchAssessment,
} from "./run/coding-agent-pair.ts";
import {
  codingAgentSetup,
  UnsupportedSetup,
} from "./run/coding-agent-setup.ts";
import { ProviderAwareScheduler } from "./run/scheduler.ts";
import type { AgentCharge } from "./run/agent-cost.ts";
import { finishAgentShard } from "./run/agent-shard.ts";
import { SpendLimit } from "./run/spend-limit.ts";
import { startCompiledGatewayTarget } from "./targets/gateway-compiled.ts";
import { AgentProviderWire } from "./run/agent-provider-wire.ts";
import type { Target } from "./targets/types.ts";

declare module "vitest" {
  interface TaskMeta {
    liveProof?: AgentReceipt;
    liveSearch?: SearchAssessment;
    liveDiagnostics?: AgentAttemptTrace[];
    liveOutcome?: string;
    liveReason?: string;
    liveProvider?: string;
    liveRetried?: string;
    liveCharges?: AgentCharge[];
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
const mode = env.CODING_AGENT_MODE ?? "smoke";
assert.ok(
  mode === "smoke" || mode === "uuid" || mode === "search",
  "Unknown coding-agent proof mode",
);
const every = codingAgentPairs(
  catalogue,
  json(join(TYPESCRIPT_ROOT, "catalogue/sdk-runtime/resolved-routers.v1.json")),
  { isolatedRouters: true, mixedModels: true },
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
const targetsByMode = searchTargets(catalogue);
const pairs = shard.pairs.map((id) => {
  const pair = byId.get(id);
  assert.ok(pair !== undefined, `no coding-agent pair ${id}`);
  return { pair, targetsByMode };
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
const estimate = pairCost(catalogue, mode);
const charges = new Map<string, AgentCharge[]>();
// A pin alone would still expose the combined providers' profile to Connect.
// Reuse one gateway per isolation scope in this shard.
const agentWire = new AgentProviderWire({ observeBilling: mode === "search" });
const targets = new Map<string | undefined, Promise<Target>>();
function gateway(provider: string | undefined): Promise<Target> {
  const existing = targets.get(provider);
  if (existing) return existing;
  const started = startCompiledGatewayTarget({
    ...(provider === undefined ? {} : { liveProvider: provider }),
    live: true,
    agentWire,
    environment,
    onRequest: ({ id, error }) => {
      if (error !== undefined) failures.set(id, error);
    },
    onCost: (charge) => {
      spend.record(charge);
      if (mode !== "search") return;
      const attempts = charges.get(charge.requestId) ?? [];
      attempts.push(charge);
      charges.set(charge.requestId, attempts);
    },
  });
  targets.set(provider, started);
  return started;
}
const DEFAULT_PER_PROVIDER = 4;
const scheduler = new ProviderAwareScheduler({
  maxConcurrent: shard.concurrency,
  maxPerProvider: DEFAULT_PER_PROVIDER,
});
const hostOf = (pair: CodingAgentPair) => pair.provider ?? "router";
/** The hosts whose account is closed, and the first refusal: the rest of their pairs would only wait for it again. */
const closedHosts = new Map<string, PairOutcome>();

afterAll(() =>
  finishAgentShard(targets.values(), spend, env.CODING_AGENT_SPEND_REPORT),
);

for (const { pair, targetsByMode: support } of pairs) {
  test.concurrent(pair.id, async ({ task, skip }) => {
    task.meta.liveProvider = hostOf(pair);
    if (pair.unsupported === "streaming") {
      task.meta.liveOutcome = "unsupported-streaming";
      task.meta.liveReason =
        "The host serves the model only buffered, and the agent streams every turn";
      skip(task.meta.liveReason);
    }
    const result = await scheduler.run(
      [hostOf(pair)],
      async () => {
        const closed = closedHosts.get(hostOf(pair));
        if (closed !== undefined) return closed;
        const outcome = await spend.run(estimate(pair), async () => {
          const started = performance.now();
          const target = await gateway(pair.provider);
          assert.ok(target.clientProfile);
          let setup;
          try {
            setup = codingAgentSetup(pair, target.clientProfile);
          } catch (error) {
            if (!(error instanceof UnsupportedSetup)) throw error;
            return {
              outcome: "provider-unavailable",
              reason: error.message,
            } as PairOutcome;
          }
          const ran = await runCodingAgentPair(pair, {
            setup,
            mode,
            assessSearch: (check) => {
              task.meta.liveSearch = check;
            },
            diagnose: (trace) => {
              (task.meta.liveDiagnostics ??= []).push(trace);
            },
            observe: (proof) => {
              task.meta.liveProof = proof;
              if (proof.searchRequestId)
                task.meta.liveCharges =
                  charges.get(proof.searchRequestId) ?? [];
            },
            context: {
              baseUrl: target.baseUrl,
              apiKey: target.bearer,
            },
            outgoingFor: agentWire.forRequest,
            searchUnitsFor: agentWire.searchUnitsFor,
            ...support,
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
