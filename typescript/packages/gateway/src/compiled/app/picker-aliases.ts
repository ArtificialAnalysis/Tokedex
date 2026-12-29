import type { DialectRoutePlan } from '@tokedex/engine';
import type { ServingDisclosure } from './serving-disclosure.js';
import type { CompiledGatewaySnapshot } from './snapshot.js';
import { publicModelIdKey } from '../operator/declarations.js';

/** Client pickers can send the maker's model ID instead of the gateway address. */
export function modelPickerAliases(
  plan: DialectRoutePlan, deployments: ServingDisclosure['deployments'], claimed: readonly string[],
): CompiledGatewaySnapshot['pickerAliases'] {
  const reserved = new Set([
    ...claimed, ...plan.admittedGroups.filter((group) => group.addressable).map((group) => group.publicModelId),
    ...plan.admittedModelGroups.map((group) => group.publicModelId),
  ].map(publicModelIdKey));
  const aliases = new Map<string, Map<string, string | null>>();
  for (const group of plan.admittedGroups) {
    if (!group.addressable || group.gatewayStatus !== 'routeable') continue;
    const [maker, slug, extra] = group.publicModelId.split('/');
    if (!maker || !slug || extra !== undefined) continue;
    const names = new Set<string>();
    // A native API's own picker knows its maker's slugs even on a different host.
    if (maker === group.clientDialectId.split('.')[0]) names.add(slug);
    // Accept the maker's actual spelling, including hyphens for dots. A deployment-specific
    // suffix can be a retired public ID and never becomes an alternate way to name this model.
    const hyphenated = slug.replaceAll('.', '-');
    for (const id of group.deploymentIds) {
      const deployment = deployments.get(id);
      if (deployment?.provider === maker && (deployment.model === slug || deployment.model === hyphenated)) names.add(deployment.model);
    }
    for (const name of names) {
      if (name.includes('/') || reserved.has(publicModelIdKey(name)) || plan.unavailableRouter({ ...group, publicModelId: name }) !== undefined) continue;
      const dialect = aliases.get(group.clientDialectId) ?? new Map<string, string | null>();
      const previous = dialect.get(name);
      // Ambiguity stays unresolved whatever order the catalogue lists the Groups in.
      dialect.set(name, previous === undefined || previous === group.publicModelId ? group.publicModelId : null);
      aliases.set(group.clientDialectId, dialect);
    }
  }
  return aliases;
}
