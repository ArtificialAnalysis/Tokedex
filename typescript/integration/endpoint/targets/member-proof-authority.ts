import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { sealArtifact } from "@tokedex/provider-configuration";
import { deriveGroupOperationFidelity } from "@tokedex/provider-configuration/compiler";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import type { createInstalledCompiledGatewayAuthority } from "./compiled-gateway-dist.ts";
import type * as compiledRuntimeAuthority from "../../../packages/provider-runtime-assets/dist/compiled-runtime-authority.js";

type Installed = ReturnType<typeof createInstalledCompiledGatewayAuthority>;

export async function assertProofRuntimeCurrent(expected: CatalogueRuntime) {
  const actual = (await import(
    pathToFileURL(
      new URL(
        "../../../packages/provider-runtime-assets/dist/compiled-runtime-authority.js",
        import.meta.url,
      ).pathname,
    ).href
  )) as typeof compiledRuntimeAuthority;
  const MODEL_METADATA_SNAPSHOT = actual.getModelMetadataSnapshot();
  const registries = {
    adapter: actual.getAdapterRegistrySnapshot(),
    behaviorContract: actual.getBehaviorContractRegistrySnapshot(),
    projectionContract: actual.getProjectionContractRegistrySnapshot(),
    routingStrategy: actual.getRoutingStrategyRegistrySnapshot(),
    modelGroupStrategy: actual.getModelGroupStrategyRegistrySnapshot(),
  };
  if (
    !isDeepStrictEqual(
      expected.compiled,
      actual.getCompiledProviderConfiguration(),
    ) ||
    !isDeepStrictEqual(expected.registries, registries) ||
    !isDeepStrictEqual(expected.modelMetadata, MODEL_METADATA_SNAPSHOT)
  ) {
    throw new Error(
      "Installed runtime differs from expected catalogue; run pnpm --filter @tokedex/provider-runtime-assets build and rebuild dependents before capture",
    );
  }
}

function withoutApprovals<
  T extends { reviewedDegradationApprovals?: unknown },
>({ reviewedDegradationApprovals: _approvals, ...rest }: T) {
  return rest;
}

/**
 * The one client dialect a member is proved through when its provider dialect
 * has no public client of its own. Bedrock Converse is served only on
 * Responses Groups (its signed reasoning has no carrier elsewhere), and
 * Cohere's chat is proved through its nearest lane, Chat Completions.
 */
export const CLIENTLESS_PROOF_LANES: Readonly<Record<string, string>> =
  Object.freeze({
    "bedrock.converse": "openai.responses",
    "cohere.chat": "openai.chat-completions",
  });

/** The client dialect a member on this provider dialect is proved through. */
export function proofClientDialect(dialect: string) {
  return Object.hasOwn(CLIENTLESS_PROOF_LANES, dialect)
    ? CLIENTLESS_PROOF_LANES[dialect]!
    : dialect;
}

/** Internal proof authority only: this does not demonstrate natural routing. */
export function memberProofGroup(
  compiled: CatalogueRuntime["compiled"],
  deploymentId: string,
  dialect: string,
  groupId?: string,
) {
  const deployment = compiled.deployments.find(
    (entry) => entry.deploymentId === deploymentId && entry.enabled,
  );
  if (!deployment) throw new Error("Disabled or unknown proof member");
  const clientDialect = proofClientDialect(dialect);
  return (
    compiled.deploymentGroups
      .filter(
        (group) =>
          (groupId === undefined || group.groupId === groupId) &&
          group.enabled &&
          group.addressable !== false &&
          group.discovery.listed === true &&
          group.publicModelId.length > 0 &&
          group.clientDialectId === clientDialect &&
          singleWireOperation(group).providerDialectId === dialect &&
          group.deploymentIds.includes(deploymentId) &&
          deployment.operations.some(
            (operation) =>
              operation.operationId ===
                singleWireOperation(group).operationId &&
              operation.nativeOperationId ===
                singleWireOperation(group).nativeOperationId &&
              operation.providerDialectId === dialect,
          ),
      )
      // Proof coordinates must not move when a sibling joins a singleton.
      // This is evidence selection, not the production routing strategy.
      .sort(
        (a, b) =>
          Number(a.publicModelId.startsWith("aa/")) -
            Number(b.publicModelId.startsWith("aa/")) ||
          a.publicModelId.localeCompare(b.publicModelId) ||
          a.groupId.localeCompare(b.groupId),
      )[0]
  );
}

export function memberProofAuthority(
  installed: Installed,
  expected: CatalogueRuntime,
  deploymentId: string,
  dialect: string,
  groupId?: string,
) {
  if (
    !isDeepStrictEqual(installed.authority.input, expected.compiled) ||
    !isDeepStrictEqual(
      installed.authoring.adapterRegistry,
      expected.registries.adapter,
    ) ||
    !isDeepStrictEqual(
      installed.authoring.behaviorContractRegistry,
      expected.registries.behaviorContract,
    ) ||
    !isDeepStrictEqual(
      installed.authoring.projectionContractRegistry,
      expected.registries.projectionContract,
    ) ||
    !isDeepStrictEqual(
      installed.authoring.routingStrategyRegistry,
      expected.registries.routingStrategy,
    ) ||
    !isDeepStrictEqual(
      installed.authoring.modelGroupStrategyRegistry,
      expected.registries.modelGroupStrategy,
    ) ||
    !isDeepStrictEqual(
      installed.authoring.modelMetadata,
      expected.modelMetadata,
    )
  )
    throw new Error(
      "Installed authority differs from expected catalogue; rebuild runtime assets before capture",
    );
  const { projected, identity } = memberProofProjection(
    expected,
    deploymentId,
    dialect,
    groupId,
  );
  return { authority: installed.admit(projected), identity };
}

/** One-member authority shared by execution, fidelity admission and cell keys. */
export function memberProofRoute(
  expected: Pick<CatalogueRuntime, "compiled" | "registries">,
  deploymentId: string,
  dialect: string,
  groupId?: string,
) {
  const group = memberProofGroup(
    expected.compiled,
    deploymentId,
    dialect,
    groupId,
  );
  if (!group)
    throw new Error("No qualifying public Group contains selected member");
  const member = expected.compiled.deployments.find(
    (entry) => entry.deploymentId === deploymentId,
  )!;
  const operation = member.operations.find(
    (entry) =>
      entry.operationId === singleWireOperation(group).operationId &&
      entry.nativeOperationId === singleWireOperation(group).nativeOperationId,
  )!;
  const bindings = operation.effectiveBehaviorBindings.filter((binding) =>
    singleWireOperation(group).effectiveBehaviorBindings.some(
      (entry) => entry.behaviorContractId === binding.behaviorContractId,
    ),
  );
  // The Group's fidelity and continuation domain follow its members, so a
  // Group narrowed to one member takes that member's own. A Gemini Group
  // spanning AI Studio and Vertex stores its first member's domain.
  const projection = expected.registries.projectionContract.contracts.find(
    (entry) =>
      entry.projectionContractId ===
        group.projectionContract.projectionContractId &&
      entry.projectionContractVersion ===
        group.projectionContract.projectionContractVersion,
  );
  if (!projection)
    throw new Error("Selected Group's projection contract is not installed");
  const { fidelityAdmission, reviewedDegradationApprovals = undefined } =
    deriveGroupOperationFidelity([operation], projection);
  const capabilities = [
    ...new Set(
      bindings.map(
        (binding) =>
          expected.registries.behaviorContract.behaviorContracts.find(
            (entry) => entry.behaviorContractId === binding.behaviorContractId,
          )!.capabilityId,
      ),
    ),
  ].sort();
  // An unavailable pinned member must fail its own proof.
  const { whenUnavailableGroupId: _alternate, ...routing } = group.routing;
  return {
    ...group,
    operations: [
      {
        ...withoutApprovals(singleWireOperation(group)),
        continuationDomainId: operation.continuationDomainId,
        effectiveBehaviorBindings: bindings,
        fidelityAdmission,
        ...(reviewedDegradationApprovals === undefined
          ? {}
          : { reviewedDegradationApprovals }),
      },
    ],
    capabilities,
    deploymentIds: [deploymentId],
    totalNativeAttemptCeiling: 1,
    routing: {
      ...routing,
      maxTotalNativeAttempts: 1,
      fallbackRules: [],
    },
  };
}

export function memberProofProjection(
  expected: Pick<CatalogueRuntime, "compiled" | "registries">,
  deploymentId: string,
  dialect: string,
  groupId?: string,
) {
  const group = memberProofRoute(expected, deploymentId, dialect, groupId);
  const {
    revision: _revision,
    contentDigest: _digest,
    ...source
  } = expected.compiled;
  const projected = sealArtifact("compiled-provider-configuration.v1", {
    ...source,
    deploymentGroups: source.deploymentGroups.map((entry) =>
      entry.groupId === group.groupId ? group : entry,
    ),
  });
  return {
    projected,
    identity: {
      kind: "internal-member-proof",
      originalDigest: expected.compiled.contentDigest,
      projectedDigest: projected.contentDigest,
      groupId: group.groupId,
      publicModelId: group.publicModelId,
      deploymentId,
      dialect,
    },
  };
}
