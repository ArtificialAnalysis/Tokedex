import { compileFixtureProviderConfiguration as compileProviderConfiguration } from './compiled-validation.fixtures.js';
import { sealArtifact } from './artifact-digests.js';
import { testArtifact } from './catalogue-file.fixtures.js';
import type { DeploymentGroup, TenantConfiguration } from './schemas.js';

// The test catalogue's xAI model: a Chat Group on xAI's Chat route, which
// reads no files, and a Responses Deployment, which does.
export const XAI_CHAT_GROUP = 'xai-fixture-xai-chat-chat';
export const XAI_FILE_GROUP = 'xai-fixture-xai-chat-chat-file-input';
export const XAI_FILE_ROUTE = { capabilityId: 'input.file', groupId: XAI_FILE_GROUP } as const;

/**
 * The given Groups with production's xAI file route added: the Chat Group
 * routes a request carrying a file to an unaddressed Chat Group on the
 * model's Responses Deployment.
 */
export function withXaiFileRoute(groups: readonly DeploymentGroup[]): DeploymentGroup[] {
  const chat = groups.find((group) => group.groupId === XAI_CHAT_GROUP);
  if (chat === undefined) throw new Error(`${XAI_CHAT_GROUP} is not in the test catalogue`);
  const binding = (behaviorContractId: string) => ({ behaviorContractId, parameterBindings: [] });
  const files: DeploymentGroup = {
    ...chat,
    groupId: XAI_FILE_GROUP,
    addressable: false,
    discovery: { listed: false },
    deploymentIds: ['xai-responses--fixture-xai-chat--default'],
    targetOperationId: 'responses',
    behaviorSelections: [
      binding('behavior.responses.history.v1'),
      binding('behavior.openai.responses.streaming.v1'),
      binding('behavior.openai.responses.function-roundtrip.v1'),
      {
        behaviorContractId: 'behavior.openai.responses.reasoning.v1',
        parameterBindings: [{ parameterId: 'reasoning.effort', parameterDomainId: 'domain.xai.fixture-xai-chat.responses.reasoning-effort.v1' }],
      },
      binding('behavior.responses.image-input.v1'),
      binding('behavior.responses.file-input.v1'),
    ],
  };
  return [
    ...groups.map((group) => (group.groupId === XAI_CHAT_GROUP ? { ...group, routing: { ...group.routing, capabilityRoutes: [XAI_FILE_ROUTE] } } : group)),
    files,
  ];
}

/** The test catalogue's compiler inputs with its tenant Groups edited. */
export function testInputsWithGroups(edit: (groups: DeploymentGroup[]) => DeploymentGroup[]) {
  const { revision: _revision, contentDigest: _digest, ...tenant } = testArtifact('tenant.v1.json') as TenantConfiguration;
  return {
    catalogue: testArtifact('catalogue.v1.json') as never,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups: edit([...tenant.deploymentGroups]) }) as never,
    adapterRegistry: testArtifact('adapter-registry.v1.json'),
    behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'),
    projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'),
    routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'),
    modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'),
    modelMetadata: testArtifact('model-metadata.v1.json'),
  };
}

/** The test catalogue compiled with the given edit, by default the xAI file route. */
export function compileTestWithGroups(edit: (groups: DeploymentGroup[]) => DeploymentGroup[] = withXaiFileRoute) {
  return compileProviderConfiguration(testInputsWithGroups(edit));
}
