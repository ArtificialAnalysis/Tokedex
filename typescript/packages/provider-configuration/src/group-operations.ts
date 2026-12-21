/**
 * The Group's one wire slice. Every compiled Group is served from exactly one
 * until members on different native wires are, so a Group with more is
 * refused here rather than read as its first slice.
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
 * The wire slice that serves one of the Group's members. Code that runs once
 * a member is chosen reads its slice here, so serving members on several
 * wires changes this lookup rather than its callers.
 */
export function memberSlice<T>(
  group: { readonly groupId: string; readonly deploymentIds: readonly string[]; readonly operations: readonly T[] },
  deploymentId: string,
): T {
  if (!group.deploymentIds.includes(deploymentId)) {
    throw new Error(`Deployment ${deploymentId} is not a member of Deployment Group ${group.groupId}`);
  }
  return singleWireOperation(group);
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
