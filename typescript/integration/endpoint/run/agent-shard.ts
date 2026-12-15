import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Target } from "../targets/types.ts";
import type { SpendLimit } from "./spend-limit.ts";

export async function finishAgentShard(
  targets: Iterable<Promise<Pick<Target, "stop">>>,
  spend: SpendLimit,
  reportPath: string | undefined,
) {
  // Other gateways can still report charges after a startup or shutdown failure.
  const stopped = await Promise.allSettled(
    [...targets].map(async (pending) => (await pending).stop()),
  );
  const failures: unknown[] = [];
  for (const result of stopped) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  const summary = spend.summary;
  console.log("Gateway spend for this shard", summary);
  if (reportPath) {
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify(summary));
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Coding-agent shard cleanup failed");
}
