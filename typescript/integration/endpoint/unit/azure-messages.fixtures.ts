import { sealArtifact } from "@tokedex/provider-configuration/artifact-digests";
import { AZURE_MESSAGES_HOST as host } from "@tokedex/provider-configuration/messages-hosts";
import { createUpstreamCapabilityAuthority } from "@tokedex/provider-configuration";
import { testCatalogue } from "../../../packages/provider-configuration/src/catalogue-file.fixtures.js";
import {
  compileFixtureProviderConfiguration,
  declareFixtureUpstreams,
  validateFixtureCompiled,
} from "../../../packages/provider-configuration/src/compiled-validation.fixtures.js";
import { installTrustedAdapters } from "../../../packages/provider-runtime-assets/src/trusted-adapters.js";
import {
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
} from "../../../packages/provider-runtime-assets/src/trusted-registries.js";
import assert from "node:assert/strict";
import { createEngine } from "@tokedex/engine";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import { testStaticAuthentication } from "../../../packages/engine/src/catalogue/compiled-authentication.fixtures.js";
import type { Fixture } from "@tokedex/llm-replay";

export const syntheticAzureMessagesResponse = {
  schema: "aa-router.endpoint-mock/v2",
  provider: "azure",
  wire: "messages",
  key: "one-shot",
  matched_by:
    "Synthetic offline fixture, not a provider recording or live proof",
  responses: {
    "fixture-foundry-model": {
      status: 200,
      body: {
        id: "msg_synthetic_foundry",
        type: "message",
        role: "assistant",
        model: "fixture-foundry-model",
        content: [{ type: "text", text: "AA_MATRIX_ONE_SHOT_419" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      },
    },
  },
} satisfies Fixture;

function reseal<
  T extends Parameters<typeof sealArtifact>[1] & {
    revision: string;
    contentDigest: string;
  },
>(domain: string, value: T) {
  const { revision: _revision, contentDigest: _digest, ...body } = value;
  return sealArtifact(domain, body);
}

/** Invented fixture models only; no production rows or live capability claims. */
export function azureMessagesFixture(
  fetchImpl: typeof fetch,
  resource: string | null = "synthetic-resource",
) {
  const source = structuredClone(testCatalogue());
  source.registries.adapter.manifests =
    source.registries.adapter.manifests.filter(
      (entry) => entry.adapterId !== host.implementationId,
    );
  const api = source.catalogue.providerApis.find(
    (entry) => entry.providerApiId === "anthropic-messages",
  )!;
  const endpoint = source.catalogue.endpoints.find(
    (entry) => entry.providerApiId === api.providerApiId,
  )!;
  const oldAdapter = api.adapterManifestRef.adapterId;
  const manifest = source.registries.adapter.manifests.find(
    (entry) => entry.adapterId === oldAdapter,
  )!;
  const tenant = source.tenantConfiguration.providerTenants.find(
    (entry) => entry.providerId === api.providerId,
  )!;
  source.catalogue.providers.find(
    (entry) => entry.providerId === api.providerId,
  )!.providerId = host.providerId;
  api.providerId = host.providerId;
  api.origin = host.origin;
  api.slots = structuredClone(host.slots);
  api.authProfiles = structuredClone(host.authProfiles);
  api.adapterManifestRef.adapterId = host.implementationId;
  manifest.adapterId = host.implementationId;
  manifest.trustedImplementationId = host.implementationId;
  manifest.operations.forEach((operation) => {
    operation.authProfileId = "azure.messages.key";
  });
  source.catalogue.endpoints
    .filter((entry) => entry.providerApiId === api.providerApiId)
    .forEach((entry) => {
      if (entry.native) entry.native.adapterId = host.implementationId;
    });
  tenant.providerId = host.providerId;
  tenant.credentialResolverRef = {
    kind: "environment",
    reference: host.credential,
  };
  tenant.slotResolverRefs = structuredClone(host.slotResolverRefs);
  tenant.modelOverrides = { [endpoint.modelId]: "fixture-foundry-model" };
  const azureDeployments = source.tenantConfiguration.deployments.filter(
    (entry) => entry.providerTenantId === tenant.providerTenantId,
  );
  const azureIds = new Set(azureDeployments.map((entry) => entry.deploymentId));
  const fixtureIds = new Set(
    azureDeployments
      .filter((entry) => entry.endpointId === endpoint.endpointId)
      .map((entry) => entry.deploymentId),
  );
  source.tenantConfiguration.fidelityPolicies.push({
    policyVersion: "fidelity-admission-policy.v1",
    policyId: "fixture.azure.strict",
    mode: "strict",
  });
  azureDeployments.forEach((entry) => {
    entry.fidelityPolicyId = "fixture.azure.strict";
  });
  source.tenantConfiguration.deploymentGroups =
    source.tenantConfiguration.deploymentGroups.filter(
      (group) =>
        !group.deploymentIds.some((id) => azureIds.has(id)) ||
        (group.clientDialectId === "anthropic.messages" &&
          group.deploymentIds.every((id) => fixtureIds.has(id))),
    );
  delete source.tenantConfiguration.modelGroups;
  const catalogue = reseal("catalogue.v1", source.catalogue);
  const tenantConfiguration = reseal(
    "tenant-configuration.v1",
    source.tenantConfiguration,
  );
  const adapterRegistry = reseal(
    "adapter-registry-snapshot.v1",
    source.registries.adapter,
  );
  const behaviorContractRegistry = declareFixtureUpstreams(
    catalogue,
    source.registries.behaviorContract,
    true,
  );
  const projectionContractRegistry = source.registries.projectionContract;
  const routingStrategyRegistry = source.registries.routingStrategy;
  const compiled = compileFixtureProviderConfiguration({
    catalogue,
    tenantConfiguration,
    adapterRegistry,
    behaviorContractRegistry,
    projectionContractRegistry,
    routingStrategyRegistry,
  });
  let credentialReads = 0;
  const engine = createEngine({
    mode: "compiled",
    compiled: {
      input: compiled,
      composition: {
        adapters: installTrustedAdapters(adapterRegistry, compiled.deployments),
        behaviors: createUpstreamCapabilityAuthority(behaviorContractRegistry, {
          adapterRegistry,
        }),
        projections: buildProjectionRegistry(
          projectionContractRegistry,
          (digest) =>
            assert.equal(digest, projectionContractRegistry.contentDigest),
        ),
        routingStrategies: buildRoutingStrategyRegistry(
          routingStrategyRegistry,
          (digest) =>
            assert.equal(digest, routingStrategyRegistry.contentDigest),
        ),
        validator: { validate: (value) => validateFixtureCompiled(value) },
      },
      ports: {
        fetchImpl,
        continuationStore: createInMemoryContinuationLeaseStore(),
        authentication: testStaticAuthentication(() => () => {
          credentialReads += 1;
          return "synthetic-key-not-a-credential";
        }),
        slotResolver: { resolve: () => resource ?? undefined },
      },
    },
  });
  const groups = compiled.deploymentGroups.filter((group) =>
    group.deploymentIds.some((id) =>
      compiled.deployments.some(
        (entry) =>
          entry.deploymentId === id && entry.endpointId === endpoint.endpointId,
      ),
    ),
  );
  return { engine, groups, credentialReads: () => credentialReads, compiled };
}
