import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
// The two predicates that pick a parity fixture's representative from the
// installed catalogue. They live here, not inline in the fixture builders, so a
// focused test can hold them against a synthetic catalogue: both exist to keep
// a representative from being chosen that cannot carry the case, and both are
// invisible in the corpus until some model happens to break them.

/** The client dialects a native differential is generated on. */
export const GENERATION_DIALECTS: readonly string[] = ['openai.chat-completions', 'openai.responses', 'anthropic.messages'];

/**
 * Whether a deployment has a Group on every generation dialect, whatever other
 * hosts those Groups span. A deployment served on fewer dialects cannot be a
 * differential template: the generator needs the same deployment on each.
 */
export function servedOnEveryDialect(compiled: any, deployment: any, dialects: readonly string[] = GENERATION_DIALECTS): boolean {
  return dialects.every((dialect) => compiled.deploymentGroups
    .some((group: any) => group.clientDialectId === dialect && group.deploymentIds.includes(deployment.deploymentId)));
}

/**
 * Whether a Group's member takes Responses reasoning on the Group's operation.
 * The spanning-domain replay carries an encrypted reasoning item, so a member
 * that binds no Responses reasoning contract cannot be part of that Group.
 */
export function takesResponsesReasoning(group: any, deployment: any): boolean {
  return bindsOnGroupOperation(group, deployment, 'behavior.openai.responses.reasoning.v1');
}

/**
 * Whether a Group's member takes client-held encrypted reasoning back on the
 * Group's operation. Only such a member is retried on the other continuation
 * domain after a refused encrypted item; a member that keeps canonical history
 * alone answers the replay with the refusal.
 */
export function takesProviderStateContinuation(group: any, deployment: any): boolean {
  return bindsOnGroupOperation(group, deployment, 'behavior.openai.responses.provider-state-continuation.v1');
}

function bindsOnGroupOperation(group: any, deployment: any, behaviorContractId: string): boolean {
  const operation = deployment.operations.find((candidate: any) => candidate.operationId === singleWireOperation<any>(group).operationId);
  return operation !== undefined && operation.effectiveBehaviorBindings
    .some((binding: any) => binding.behaviorContractId === behaviorContractId);
}

/** Whether a deployment is enabled and serves one provider dialect. */
export function servesProtocol(deployment: any, providerDialectId: string): boolean {
  return deployment.enabled && deployment.operations.some((operation: any) => operation.providerDialectId === providerDialectId);
}

/**
 * The OpenAI deployment a native differential templates on for one protocol:
 * the first that serves the protocol AND has a Group on every generation
 * dialect. Without the second half, a model OpenAI serves on fewer dialects
 * becomes the template and the differential cannot be generated on each.
 */
export function pickOpenAiTemplate(compiled: any, providerDialectId: string, dialects: readonly string[] = GENERATION_DIALECTS): any {
  return compiled.deployments.find((deployment: any) => deployment.providerId === 'openai'
    && servesProtocol(deployment, providerDialectId) && servedOnEveryDialect(compiled, deployment, dialects));
}

/**
 * The Chat Completions deployment a native differential templates on: of those
 * with a Group on every generation dialect, the one binding the most behaviours,
 * then the first by deployment id. OpenAI serves no model on Chat Completions,
 * so any host's may be the template.
 */
export function pickChatTemplate(compiled: any, dialects: readonly string[] = GENERATION_DIALECTS): any {
  const chat = 'openai.chat-completions';
  const bound = (deployment: any) => deployment.operations.find((operation: any) => operation.providerDialectId === chat).effectiveBehaviorBindings.length;
  return compiled.deployments.filter((deployment: any) => servesProtocol(deployment, chat) && servedOnEveryDialect(compiled, deployment, dialects))
    .sort((a: any, b: any) => bound(b) - bound(a) || (a.deploymentId < b.deploymentId ? -1 : a.deploymentId > b.deploymentId ? 1 : 0))[0];
}

/**
 * The installed Responses Group whose two enabled members sit in different
 * continuation domains and both take Responses reasoning and provider-state
 * continuation. Without either half, a Group whose member refuses a replayed
 * encrypted item can be picked, and the spanning-domain replay stops exercising
 * the retry it is there for.
 */
export function pickSpanningResponsesGroup(compiled: any, responsesDialectId = 'openai.responses'): any {
  const deployments = new Map<string, any>(compiled.deployments.map((row: any) => [row.deploymentId, row]));
  const members = (group: any): any[] => group.deploymentIds.map((id: string) => deployments.get(id)).filter(Boolean);
  const domainOf = (group: any, deployment: any): string | undefined =>
    deployment.operations.find((operation: any) => operation.operationId === singleWireOperation<any>(group).operationId)?.continuationDomainId;
  return compiled.deploymentGroups.find((group: any) => group.enabled
    && group.clientDialectId === responsesDialectId && singleWireOperation<any>(group).providerDialectId === responsesDialectId
    && members(group).every((deployment: any) => deployment.enabled && takesResponsesReasoning(group, deployment)
      && takesProviderStateContinuation(group, deployment))
    && new Set(members(group).map((deployment: any) => domainOf(group, deployment))).size === members(group).length
    && members(group).length === 2);
}
