import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import {
  contentDigest,
  type CompiledProviderConfiguration,
} from "@tokedex/provider-configuration";
import type { PostSdkCaseBindingV2 } from "./binding-v2.js";
import { admitCompiledAuthorityV2 } from "./compiled-authority-v2.js";
import type { PortBindingV2 } from "./ports-v2.js";

/**
 * The Deployment, operation and Group a sealed case names, after checking the
 * port binding and the case's route against the compiled configuration.
 * Throws `refusal` when anything does not match.
 */
export function resolveSealedCaseAuthorityV2(
  input: {
    readonly compiled: CompiledProviderConfiguration;
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly binding: PortBindingV2;
  },
  refusal: string,
  authority?: UpstreamCapabilityAuthority,
) {
  const compiled = admitCompiledAuthorityV2(input.compiled, authority);
  const route = input.caseBinding.authority.scenario.route;
  const deployment = compiled.deployments.find(
    (item) => item.deploymentId === input.caseBinding.deploymentId,
  );
  const operation = deployment?.operations.find(
    (item) => item.operationId === input.caseBinding.operationId,
  );
  const group = compiled.deploymentGroups.find(
    (item) => item.groupId === input.caseBinding.groupId,
  );
  const groupAuthorityDigest =
    group === undefined
      ? undefined
      : contentDigest("live-conformance-v2-selected-group.v1", group as never);
  if (
    deployment === undefined ||
    operation === undefined ||
    group === undefined ||
    input.binding.compiledConfigurationRevision !== compiled.revision ||
    input.binding.compiledConfigurationDigest !== compiled.contentDigest ||
    input.binding.implementationId !== deployment.trustedImplementationId ||
    input.binding.revision !==
      input.caseBinding.authority.executorContractRevision ||
    input.binding.implementationClosureDigest !==
      input.caseBinding.authority.implementationClosureDigest ||
    deployment.deploymentId !== route.deploymentId ||
    operation.operationId !== route.operationId ||
    operation.providerDialectId !== route.providerDialectId ||
    operation.authProfileId !== route.authProfileId ||
    !group.deploymentIds.includes(deployment.deploymentId) ||
    singleWireOperation(group).operationId !== operation.operationId ||
    input.binding.groupId !== input.caseBinding.groupId ||
    input.binding.groupAuthorityDigest !== groupAuthorityDigest ||
    input.caseBinding.groupAuthorityDigest !== groupAuthorityDigest
  )
    throw new Error(refusal);
  return { deployment, operation, group };
}
