/**
 * The one wire slice of a Group that has only one. A Group with more is refused
 * here rather than read as its first slice: use `memberSlice` once a member is known.
 */
export function singleWireOperation<T>(group: { readonly groupId: string; readonly operations: readonly T[] }): T {
  const [operation, ...others] = group.operations;
  if (operation === undefined || others.length > 0) {
    throw new Error(`Deployment Group ${group.groupId} has ${group.operations.length} wire slices; it is served from exactly one`);
  }
  if (typeof operation !== 'object' || operation === null || Array.isArray(operation) || 'deploymentIds' in operation) {
    throw new Error('expected a wire slice without deploymentIds');
  }
  return operation;
}

/**
 * The wire slice that serves one of the Group's members. A Group has at most
 * one slice per provider dialect, so the member's own dialect names it.
 */
export function memberSlice<T extends { readonly providerDialectId: string }>(
  group: { readonly groupId: string; readonly deploymentIds: readonly string[]; readonly operations: readonly T[] },
  deployment: { readonly deploymentId: string; readonly operations: readonly { readonly providerDialectId: string }[] },
): T {
  if (!group.deploymentIds.includes(deployment.deploymentId)) {
    throw new Error(`Deployment ${deployment.deploymentId} is not a member of Deployment Group ${group.groupId}`);
  }
  const { providerDialectId } = deploymentOperation(deployment);
  const slices = group.operations.filter((slice) => slice.providerDialectId === providerDialectId);
  if (slices.length !== 1) {
    throw new Error(`Deployment Group ${group.groupId} has ${slices.length} wire slices for ${providerDialectId}; each member is served from exactly one`);
  }
  return slices[0]!;
}

/** A deployment's one operation. The compiler refuses a deployment with more. */
export function deploymentOperation<T>(deployment: { readonly deploymentId: string; readonly operations: readonly T[] }): T {
  const [operation, ...others] = deployment.operations;
  if (operation === undefined || others.length > 0) {
    throw new Error(`Deployment ${deployment.deploymentId} has ${deployment.operations.length} operations; it serves exactly one`);
  }
  if (typeof operation !== 'object' || operation === null || Array.isArray(operation)) throw new Error('expected a deployment operation');
  return operation;
}

const STRING_FUNCTION_CUSTOM_TOOL_WIRES = new Set(['anthropic.messages', 'google.generate-content', 'cohere.chat', 'bedrock.converse']);

/** A Responses lane bound to both representations sends a custom tool natively unless its member is approved to translate it. */
export function sendsCustomToolAsStringFunction(operation: {
  readonly providerDialectId: string;
  readonly continuationDomainId: string;
  readonly effectiveBehaviorBindings: readonly { readonly behaviorContractId: string }[];
}): boolean {
  const bound = (behaviorContractId: string) => operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === behaviorContractId);
  return STRING_FUNCTION_CUSTOM_TOOL_WIRES.has(operation.providerDialectId)
    || operation.continuationDomainId === 'xai.responses.conversation'
    || (bound('behavior.openai.responses.translated.custom-roundtrip.v1') && !bound('behavior.openai.responses.custom-roundtrip.v1'));
}

/** Stable within both sets, including when every member is retiring. */
export function retiringLast<T>(members: readonly T[], now: number, dayOf: (member: T) => string | undefined): readonly T[] {
  if (members.length < 2) return members;
  const cutoff = now + 14 * 86_400_000;
  const current: T[] = [], retiring: T[] = [];
  for (const member of members) {
    const day = dayOf(member);
    if (day !== undefined && Date.parse(day) <= cutoff) retiring.push(member);
    else current.push(member);
  }
  return retiring.length === 0 || current.length === 0 ? members : [...current, ...retiring];
}
