import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

/** Only AA releases in the reviewed catalogue have a public release slug. */
export function releaseSlug(canonicalModelId: string): string | undefined {
  return /^aa-release:([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(canonicalModelId)?.[1];
}

/** Readers without the address editor cannot otherwise tell an alias from a catalogue address. */
export function groupReleaseSlugs(input: unknown, editedAddresses?: ReadonlySet<string>): ReadonlyMap<string, string> {
  const groups = (input as Partial<Pick<CompiledProviderConfiguration, 'deploymentGroups'>> | null)?.deploymentGroups;
  if (!Array.isArray(groups)) return new Map();
  const releases = new Map<string, string>();
  for (const group of groups) {
    if (group.addressable === false || editedAddresses?.has(group.publicModelId)) continue;
    const slug = releaseSlug(group.canonicalModelId);
    if (slug !== undefined) releases.set(group.groupId, slug);
  }
  return releases;
}
