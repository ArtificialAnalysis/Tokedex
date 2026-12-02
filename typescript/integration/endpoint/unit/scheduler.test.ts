import assert from "node:assert/strict";
import { test } from "vitest";
import { ProviderAwareScheduler } from "../run/scheduler.ts";

test("provider-aware scheduling overlaps providers without exceeding either bound", async () => {
  const scheduler = new ProviderAwareScheduler({
    maxConcurrent: 3,
    maxPerProvider: 1,
  });
  let active = 0;
  let maximumActive = 0;
  const activeByProvider: Map<string, number> = new Map();
  const maximumByProvider: Map<string, number> = new Map();
  const operation = (providers: readonly string[]) =>
    scheduler.run(providers, async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      for (const provider of providers) {
        const count = (activeByProvider.get(provider) ?? 0) + 1;
        activeByProvider.set(provider, count);
        maximumByProvider.set(
          provider,
          Math.max(maximumByProvider.get(provider) ?? 0, count),
        );
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      active -= 1;
      for (const provider of providers) {
        activeByProvider.set(
          provider,
          (activeByProvider.get(provider) ?? 0) - 1,
        );
      }
    });
  await Promise.all([
    operation(["openai"]),
    operation(["openai"]),
    operation(["anthropic"]),
    operation(["google"]),
    operation(["anthropic", "google", "openai"]),
  ]);
  assert.equal(maximumActive, 3);
  assert.deepEqual(Object.fromEntries(maximumByProvider), {
    anthropic: 1,
    google: 1,
    openai: 1,
  });
});

test("provider-aware scheduling supports stricter multi-turn operations", async () => {
  const scheduler = new ProviderAwareScheduler({
    maxConcurrent: 3,
    maxPerProvider: 3,
  });
  let active = 0;
  let maximumActive = 0;
  const operation = () =>
    scheduler.run(
      ["openai"],
      async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        active -= 1;
      },
      { maxPerProvider: 2 },
    );
  await Promise.all([operation(), operation(), operation(), operation()]);
  assert.equal(maximumActive, 2);
});

test("an exclusive model hold runs alone on its models; shared holds overlap one another", async () => {
  const scheduler = new ProviderAwareScheduler({
    maxConcurrent: 6,
    maxPerProvider: 6,
  });
  const log: string[] = [];
  const operation = (
    name: string,
    models: readonly string[],
    exclusive: boolean,
  ) =>
    scheduler.run(
      [],
      async () => {
        log.push(`${name}+`);
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        log.push(`${name}-`);
      },
      { modelHold: { models, exclusive } },
    );
  await Promise.all([
    operation("shared-a", ["luna"], false),
    operation("shared-b", ["luna", "sol"], false),
    operation("group", ["luna", "haiku"], true),
    operation("after-group", ["luna"], false),
    operation("elsewhere", ["grok"], true),
  ]);
  const at = (event: string) => log.indexOf(event);
  // The two shared holds and the unrelated exclusive one start together.
  assert.ok(at("shared-b+") < at("shared-a-"));
  assert.ok(at("elsewhere+") < at("shared-a-"));
  // The group waits for both shared holders, and a shared hold queued after
  // it waits for the group rather than overtaking it.
  assert.ok(at("group+") > at("shared-a-") && at("group+") > at("shared-b-"));
  assert.ok(at("after-group+") > at("group-"));
  assert.equal(scheduler.heldModels.size, 0);
});
