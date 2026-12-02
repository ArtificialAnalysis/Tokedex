import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import {
  evaluateEffortRankings,
  rankEffortTable,
} from '../../typescript/packages/provider-configuration/dist/effort-ranking.js';
import {
  evaluateStrategyTree,
  strategyTreeMemberFacts,
} from '../../typescript/packages/provider-configuration/dist/strategy-evaluation.js';

const contract = JSON.parse(await readFile(new URL('../../conformance/sdk-runtime/effort-ranking.v1.json', import.meta.url), 'utf8'));
// A case without a pipeline ranks by Intelligence Index alone. A case with one reads
// exactly the facts it names, each measured at the same variant.
const reads = (pipeline, fact) => JSON.stringify(pipeline ?? [{ sort: [{ intelligence: 'desc' }] }]).includes(`"${fact}"`);
const treeFor = (pipeline) => ({
  language: 'strategy-tree.v1',
  facts: Object.fromEntries(['intelligence', 'cost-per-task', 'time-per-task'].filter((fact) => reads(pipeline, fact)).map((fact) => [fact, { metric: 'fixture-metric' }])),
  strategy: { pipeline: pipeline ?? [{ sort: [{ intelligence: 'desc' }] }] },
  maximumNativeAttempts: 1,
  fallbackEligibleFailureClasses: [],
});

for (const scenario of contract.cases) {
  test(`shared effort ranking: ${scenario.id}`, () => {
    const { member } = scenario;
    const tree = treeFor(scenario.pipeline);
    const variant = (modelId, variantId) => modelId === member.modelId ? scenario.variants.find((entry) => entry.variantId === variantId) : undefined;
    const metadata = {
      modelMetadataContentDigest: 'fixture',
      publishedMetrics: ['fixture-metric'],
      price: () => undefined,
      intelligence: (modelId, variantId) => modelId === member.modelId
        ? scenario.variants.find((variant) => variant.variantId === variantId)?.intelligenceIndex
        : undefined,
      costPerTask: (modelId, variantId) => { const found = variant(modelId, variantId); return found === undefined ? undefined : found.costPerTask ?? null; },
      timePerTask: (modelId, variantId) => { const found = variant(modelId, variantId); return found === undefined ? undefined : found.timePerTask ?? null; },
      variants: (modelId) => modelId === member.modelId ? scenario.variants : undefined,
    };
    const sources = Object.fromEntries(['intelligence', 'cost-per-task', 'time-per-task'].map((fact) => [fact, new Map([['fixture-metric', metadata]])]));
    // Only reviewed strategies opt in to measured effort slots. Pinned members
    // and operator strategies keep the ordinary single-variant evaluator.
    const rankings = scenario.reviewed ? evaluateEffortRankings(tree, [member], {
      sources,
      endpointIds: () => [],
      acceptedEfforts: () => scenario.acceptedEfforts,
    }) : undefined;
    const ranked = rankings === undefined ? {
      selection: evaluateStrategyTree(tree, [member], {
        members: new Map([[member.modelId, strategyTreeMemberFacts(tree, member, [], sources)]]),
      }),
      sends: [],
      notes: [],
    } : rankEffortTable(tree, [member], rankings.table, () => scenario.basis);
    const selected = ranked.selection.explanation.members.find((entry) => entry.outcome === 'ranked');
    assert.deepEqual({
      ...(scenario.pipeline === undefined ? { score: selected?.metrics.intelligence ?? null }
        : reads(scenario.pipeline, 'time-per-task') ? { timePerTask: selected?.metrics['time-per-task'] ?? null }
        : { costPerTask: selected?.metrics['cost-per-task'] ?? null }),
      send: ranked.sends.find((entry) => entry.modelId === member.modelId)?.effort ?? null,
      note: ranked.notes.includes(member.modelId),
    }, scenario.expected);
  });
}
