// A router serves whatever one of its models would serve alone, whichever
// comes first. A model that cannot take a request, a tool or a token count is
// passed over, never the end of the walk.
import { compileProviderConfiguration, sealArtifact } from '@tokedex/provider-configuration';
import { describe, expect, test } from 'vitest';

import { installedCatalogue, prepareAuthorities, retainAuthorityClosure } from './parity/authority.fixtures.js';
import { isCounted, rowName } from './parity/request-fields.fixtures.js';
import { CLIENTS, openCell, POLICIES, type Outcome } from './parity/request-matrix.fixtures.js';
import { onOneWire } from './parity/selection.js';

await prepareAuthorities();
const source = installedCatalogue();
const compiled = onOneWire(source.compiled);
const { revision: _revision, contentDigest: _digest, ...tenant } = source.tenantConfiguration;
const deployments = new Map<string, any>(compiled.deployments.map((row: any) => [row.deploymentId, row]));

/** For each client API, a model on every provider protocol: the first Group on each that shares the client API's usual projection. */
const candidates = Object.fromEntries(Object.keys(CLIENTS).map((dialect) => {
  const projection = new Map<string, string>(tenant.deploymentGroups.map((group: any) => [group.groupId, JSON.stringify(group.projectionContractRef)]));
  const groups = compiled.deploymentGroups.filter((group: any) => group.enabled && group.addressable !== false && group.clientDialectId === dialect
    && group.deploymentIds.every((id: string) => deployments.get(id).enabled && deployments.get(id).operations.every((operation: any) => operation.authProfile?.type !== 'oauth2-jwt-bearer')));
  const wire = (group: any): string => deployments.get(group.deploymentIds[0]).operations[0].providerDialectId;
  const usual = projection.get(groups[0].groupId);
  return [dialect, [...new Map(groups.filter((group: any) => projection.get(group.groupId) === usual).toReversed().map((group: any) => [wire(group), group])).values()]] as const;
}).filter(([, groups]) => groups.length > 1)) as Readonly<Record<string, readonly any[]>>;

const routers = Object.entries(candidates).flatMap(([dialect, groups]) => [{ dialect, groups, order: 'one way' }, { dialect, groups: groups.toReversed(), order: 'the other way' }]
  .map((router) => ({ ...router, title: `${dialect}, ${router.order}`, model: `fixture/router-${dialect}-${router.order.replaceAll(' ', '-')}` })));
const idOf = (model: string): string => model.replaceAll(/[/.]/gu, '-');
// The trimmed catalogue keeps one router for each strategy, so each has its own.
const strategy = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: [] };
const authority = retainAuthorityClosure(compileProviderConfiguration({
  catalogue: source.catalogue, modelMetadata: source.modelMetadata,
  tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant,
    modelGroupStrategies: Object.fromEntries(routers.map(({ model }) => [idOf(model), strategy])),
    modelGroups: routers.map(({ dialect, groups, model }) => ({ modelGroupId: idOf(model), publicModelId: model, enabled: true, discovery: { listed: true }, strategyRef: { operator: idOf(model) },
      maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], models: groups.map((group) => ({ modelId: group.canonicalModelId, deploymentGroups: [{ groupId: group.groupId, clientDialectId: dialect }] })) })),
  }),
  adapterRegistry: source.registries.adapter, behaviorContractRegistry: source.registries.behaviorContract, projectionContractRegistry: source.registries.projectionContract,
  routingStrategyRegistry: source.registries.routingStrategy, modelGroupStrategyRegistry: source.registries.modelGroupStrategy,
}) as any, [...new Set(routers.flatMap(({ groups }) => groups.map((group) => group.groupId as string)))]);

const served = ({ status }: Outcome): boolean => status < 400;
const found = new Map<string, Set<string>>();

describe.each(routers)('$title', ({ dialect, groups, model, order }) => {
  test('serves what any of its models serves alone', async () => {
    const [router, ...alone] = [model, ...groups.map((group) => group.publicModelId as string)].map((name) => openCell({ authority },
      { name, model: name, clientDialect: dialect, dialect: 'openai.chat-completions', upstreamModelId: 'fixture-upstream', deploymentId: name, refusedControls: [] }));
    try {
      const ask = async (fields: Readonly<Record<string, unknown>>, what: string, counted: boolean): Promise<void> => {
        for (const policy of POLICIES) {
          const [routed, ...each] = await Promise.all([router!, ...alone].map((opened) => (counted ? opened.count(fields, policy) : opened.send(fields, policy))));
          if (each.some(served) && !served(routed!)) found.set(what, (found.get(what) ?? new Set()).add(`${order} under ${policy}: ${routed!.status}`));
        }
      };
      for (const { field, value, fields } of CLIENTS[dialect]!.rows) {
        await ask(fields, `${dialect} ${rowName(field, value)}`, false);
        if (dialect === 'anthropic.messages' && isCounted(field)) await ask(fields, `${dialect} count of ${rowName(field, value)}`, true);
      }
    } finally {
      await Promise.all([router!, ...alone].map((opened) => opened.close()));
    }
  });
});

test('refuses nothing that a model takes', () => {
  expect(Object.fromEntries([...found].sort(([left], [right]) => (left < right ? -1 : 1)).map(([what, where]) => [what, [...where].join(', ')]))).toEqual({});
});
