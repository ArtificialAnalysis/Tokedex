// The operator tenant's projection registry. It composes the pinned reviewed
// native implementations rather than registering anything new, so the Worker's
// trust boundary (provider-runtime-assets) gains no operator code.

import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { CompiledGroupError, type TrustedProjectionImplementation, type TrustedProjectionRegistry } from '@tokedex/engine';
import type { ProjectionContractRegistrySnapshot } from '@tokedex/provider-configuration';
import { createTrustedGatewayProjectionRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import type { DialectBinding } from '@tokedex/engine';
import { hasStoredResponsesControls } from '@tokedex/codecs/internal/compiled-request-guard';
import { OPERATOR_TENANT_ID, type OperatorAuthority } from './authority.js';

const REVIEWED_TENANT_ID = 'production';

/**
 * Pinned native projections under the operator tenant. A server-URL model's
 * Group is strict, on its own API, without degradations. A provider-hosted
 * model's Groups (named by `authority`) may translate from another API and
 * take the losses its compiled admission approves, through the same reviewed
 * projection a catalogue model's Group uses.
 */
export function createOperatorProjectionRegistry(
  snapshot: ProjectionContractRegistrySnapshot,
  bindingInput: DialectBinding | readonly DialectBinding[],
  authority?: Pick<OperatorAuthority, 'deployments'>,
): TrustedProjectionRegistry {
  const reviewed = createTrustedGatewayProjectionRegistry(snapshot);
  const hostedGroupIds = new Set([...(authority?.deployments.values() ?? [])].flatMap((entry) => entry.template === undefined ? [] : [...entry.groupIds.values()]));
  const bindings: readonly DialectBinding[] = Array.isArray(bindingInput) ? bindingInput : [bindingInput as DialectBinding];
  const implementations = bindings.flatMap((binding) => {
    const base = reviewed.get(binding.trustedProjectionImplementationId, binding.trustedProjectionImplementationVersion);
    if (base === undefined) throw new CompiledGroupError('the gateway binding has no reviewed projection implementation');
    const variants = (binding.projectionVariants ?? []).flatMap((variant) => {
      const installed = reviewed.get(variant.trustedProjectionImplementationId, variant.trustedProjectionImplementationVersion);
      return installed === undefined ? [] : [installed];
    });
    return [base, ...variants];
  }).map((base): TrustedProjectionImplementation => ({
    implementationId: base.implementationId,
    implementationVersion: base.implementationVersion,
    assertProjection: ({ tenantId, group, projection }) => {
      if (tenantId !== OPERATOR_TENANT_ID) throw new CompiledGroupError('operator projection serves the operator tenant only');
      // The pinned implementation holds the reviewed structural check and
      // accepts only the reviewed tenant; the operator tenant has passed its
      // own check above, so the structural check is reused under that name.
      base.assertProjection({ tenantId: REVIEWED_TENANT_ID, group, projection });
      if (hostedGroupIds.has(group.groupId)) {
        if (projection.nativeProtocolId !== projection.clientDialectId || !singleWireOperation(group).fidelityAdmission.requestModes.includes('strict')) {
          throw new CompiledGroupError('provider-hosted Groups admit strict and project their own client API');
        }
        return;
      }
      if (
        projection.nativeProtocolId !== projection.clientDialectId
        || singleWireOperation(group).providerDialectId !== group.clientDialectId
        || singleWireOperation(group).fidelityAdmission.requestModes.length !== 1
        || singleWireOperation(group).fidelityAdmission.requestModes[0] !== 'strict'
        || singleWireOperation(group).fidelityAdmission.degradationDecisions.length !== 0
      ) throw new CompiledGroupError('operator Groups are strict, same-dialect and without degradations');
    },
    prepareCanonicalRequest: (input) => {
      if (input.group.clientDialectId === 'openai.responses' && hasStoredResponsesControls(input.request)) {
        // A request this member cannot serve, so a router walk passes it over.
        throw new CompiledGroupError('operator Responses is stateless; send explicit history and omit stored-state controls', { kind: 'UnsupportedRequest' });
      }
      return base.prepareCanonicalRequest(input);
    },
    admitFidelity: (input) => base.admitFidelity(input),
    createStreamProjection: (input) => base.createStreamProjection(input),
  }));
  return {
    projectionRegistryContentDigest: reviewed.projectionRegistryContentDigest,
    get: (implementationId, implementationVersion) => implementations.find((operator) => implementationId === operator.implementationId && implementationVersion === operator.implementationVersion),
  };
}
