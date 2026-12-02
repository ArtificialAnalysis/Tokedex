import type { TrustedModelMetadata } from '@tokedex/provider-configuration';
import { evaluateStrategyTree, strategyTreeFactSources, strategyTreeMemberFacts, type StrategyTree, type StrategyTreeMember, type StrategyTreeEvaluationFacts } from '@tokedex/provider-configuration/strategy';

/** Static serving order, using only endpoints permitted by the authored provider limits. */
export function evaluateModelGroupSelection<Member extends StrategyTreeMember>(
  tree: StrategyTree,
  members: readonly Member[],
  endpointIds: (member: Member) => readonly string[],
  metadata?: TrustedModelMetadata,
  strategy?: StrategyTreeEvaluationFacts['strategy'],
) {
  const endpoints = new Map(members.map((member) => [member, endpointIds(member)]));
  const eligible = members.filter((member) => endpoints.get(member)!.length > 0);
  const sources = strategyTreeFactSources(metadata);
  const facts = new Map(eligible.map((member) => [member.modelId, strategyTreeMemberFacts(tree, member, endpoints.get(member)!, sources)]));
  return evaluateStrategyTree(tree, eligible, { members: facts, ...(strategy === undefined ? {} : { strategy }) });
}

export function strategyDecisionEvidence(inputs: { readonly staticFacts: boolean }, metadataDigest: string | undefined): string | undefined {
  return inputs.staticFacts && metadataDigest !== undefined ? `metadata@${metadataDigest}` : undefined;
}
