// The strict client replay and its fixture inventory need the same ranked
// Groups, including models available only at an explicit reasoning effort.
import assert from "node:assert/strict";
import { inspectAdmittedRouterRankings } from "../../../packages/engine/dist/catalogue/compiled-groups.js";
import { getCompiledProviderConfiguration } from "../../../packages/provider-runtime-assets/dist/compiled-runtime-authority.js";
import { getInstalledRouterPlan } from "../../../packages/provider-runtime-assets/dist/trusted-composition.js";

export function* rankedToolGroups(plan = getInstalledRouterPlan()) {
  const groups = new Map(
    getCompiledProviderConfiguration().deploymentGroups.map((group) => [
      group.groupId,
      group,
    ]),
  );
  const ranked = inspectAdmittedRouterRankings(plan);
  for (const router of plan.modelGroups) {
    if (!router.enabled) continue;
    for (const route of router.clientDialects) {
      const dialect = route.clientDialectId;
      const entry = ranked.find(
        (row) => row.modelGroupId === router.modelGroupId && row.id === dialect,
      );
      assert.ok(entry, router.modelGroupId);
      for (const { groupId, modelId } of route.candidates) {
        const group = groups.get(groupId);
        assert.ok(group, groupId);
        if (!group.capabilities.includes("tools.function-roundtrip")) continue;
        const levels: string[] = (entry.efforts?.byEffort ?? [])
          .filter((level) => level.ranking.order.includes(modelId))
          .map((level) => level.effort);
        if (entry.efforts?.disabled.order.includes(modelId))
          levels.push("none");
        if (entry.ranking.order.includes(modelId) || levels.length)
          yield { router, dialect, group, levels };
      }
    }
  }
}
