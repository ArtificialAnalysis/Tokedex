import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

type Group = CompiledProviderConfiguration['deploymentGroups'][number];

/** A Group the gateway routes to at all: enabled and addressable. */
export function servesCalls(group: Group): boolean {
  return group.enabled !== false && group.addressable !== false;
}

/**
 * A direct model address, outside the curated aa/* aliases, served on
 * `clientDialectId` when one is given. Every trait selector that picks a model to call starts from this.
 */
export function servesOwnId(group: Group, clientDialectId?: string): boolean {
  return servesCalls(group) && !group.publicModelId.startsWith('aa/')
    && (clientDialectId === undefined || group.clientDialectId === clientDialectId);
}
