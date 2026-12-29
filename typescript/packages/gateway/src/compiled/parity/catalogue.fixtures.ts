// The catalogue-wide family: every enabled installed deployment, addressed
// through a single-attempt qualification Group of its own native projection
// and, where the deployment's reviewed wire allows it, a Responses control
// Group, each buffered and streamed. Converted from the base workflow of
// scripts/sdk-runtime/parity.mjs and the qualification authority of
// scripts/sdk-runtime/authority.mjs; the other languages replay these cases
// from conformance/parity and never derive them from the catalogue.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { compileProviderConfiguration, deriveGroupOperationFidelity, sealArtifact } from '@tokedex/provider-configuration';
import { assertWireApprovals } from '@tokedex/provider-configuration/endpoint-native';
import { MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';
import { responsesHost } from '@tokedex/provider-configuration/responses-hosts';
import { validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';

import type { ParityCase } from '../../../../sdk/src/parity.fixtures.js';
import { seededData } from '../../config/seeded-store.fixtures.js';
import { fixtureCredentials, installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import { FIXTURE_PROVIDER_KEY, fromLegacy, slug, type Family } from './corpus.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

export interface QualificationCell {
  readonly deploymentId: string;
  readonly providerId: string;
  readonly dialect: string;
  readonly operationId: string;
  readonly upstreamModelId: string;
  readonly alias: string;
  readonly responsesAlias?: string;
  readonly referenceUnavailable?: string;
  readonly streamsTextWithoutLogprobs?: true;
  /** The host's Messages stream sends `message_start` without its stop fields. */
  readonly streamsMessageStartWithoutStopFields?: true;
}

/** A deployment operation the family leaves out, and why. */
export interface SkippedQualification {
  readonly deploymentId: string;
  readonly operationId: string;
  readonly reason: 'no-public-client-dialect' | 'token-exchange-unrecorded';
}

/**
 * The widest public projection of an operation's own protocol, or why there is
 * none: a provider dialect no client speaks (Cohere's) has no native public
 * projection to qualify through.
 */
export function nativePublicProjection(contracts: readonly any[], operation: any): any | 'no-public-client-dialect' {
  if (!contracts.some((row: any) => row.clientDialectId === operation.providerDialectId)) return 'no-public-client-dialect';
  // A native public projection preserves the deployment's protocol and
  // prevents the facade's dialect preference from selecting another API.
  const projections = contracts.filter((row: any) =>
    row.nativeProtocolId === operation.providerDialectId
    && row.nativeOperationId === operation.nativeOperationId
    && row.clientDialectId === operation.providerDialectId);
  projections.sort((a: any, b: any) => b.behaviorCeiling.length - a.behaviorCeiling.length || a.projectionContractId.localeCompare(b.projectionContractId));
  return projections[0];
}

type Qualification = { readonly authority: any; readonly cells: readonly QualificationCell[]; readonly skipped: readonly SkippedQualification[] };

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

let qualification: Qualification | undefined;

export async function prepareQualification(): Promise<void> {
  qualification = deepFreeze(await seededData('qualification', buildQualificationAuthority));
}

/**
 * Expose each reviewed deployment operation through Groups of its own, without changing its native authority.
 * Every family reads the same result, so it is built once and frozen: a caller that changed it would
 * change every family's cases.
 */
export function qualificationAuthority(): Qualification {
  qualification ??= deepFreeze(buildQualificationAuthority());
  return qualification;
}

function buildQualificationAuthority(): Qualification {
  const contents = installedCatalogue();
  const registries = contents.registries;
  const groups: any[] = [];
  const cells: QualificationCell[] = [];
  const skipped: SkippedQualification[] = [];
  const strategy = registries.routingStrategy.strategies.find((row: any) => row.routingStrategyId === 'routing.single.v1');
  assert.ok(strategy, 'installed authority must include its single-attempt strategy');
  for (const deployment of contents.compiled.deployments) {
    if (!deployment.enabled) continue;
    for (const operation of deployment.operations) {
      // A host that exchanges its credential for an access token first (Vertex's
      // service account) has no case yet: the corpus records no token exchange,
      // and its replayed upstream serves none.
      if (operation.authProfile?.type === 'oauth2-jwt-bearer') {
        skipped.push({ deploymentId: deployment.deploymentId, operationId: operation.operationId, reason: 'token-exchange-unrecorded' });
        continue;
      }
      const projection = nativePublicProjection(registries.projectionContract.contracts, operation);
      if (projection === 'no-public-client-dialect') {
        skipped.push({ deploymentId: deployment.deploymentId, operationId: operation.operationId, reason: projection });
        continue;
      }
      assert.ok(projection, `no native public projection for ${deployment.deploymentId}/${operation.operationId}`);
      const ceiling = new Set(projection.behaviorCeiling.map((binding: any) => binding.behaviorContractId));
      const behaviorSelections = operation.effectiveBehaviorBindings.filter((binding: any) => ceiling.has(binding.behaviorContractId));
      const groupId = `sdk-qualification-${createHash('sha256').update(`${deployment.deploymentId}/${operation.operationId}`).digest('hex').slice(0, 32)}`;
      const alias = groupId;
      groups.push({
        groupId,
        clientDialectId: projection.clientDialectId,
        publicModelId: alias,
        projectionContractRef: { projectionContractId: projection.projectionContractId, projectionContractVersion: projection.projectionContractVersion },
        enabled: true,
        discovery: { listed: false },
        deploymentIds: [deployment.deploymentId],
        operationId: projection.semanticOperationId,
        ...(projection.semanticOperationId === operation.operationId ? {} : { targetOperationId: operation.operationId }),
        behaviorSelections,
        routing: {
          routingStrategyRef: { routingStrategyId: strategy.routingStrategyId, routingStrategyVersion: strategy.routingStrategyVersion },
          maxTotalNativeAttempts: 1,
          withinGroupRetryableFailureClasses: [],
          fallbackRules: [],
        },
      });
      let responsesAlias: string | undefined;
      let referenceUnavailable: string | undefined;
      if (operation.providerDialectId !== 'openai.responses') {
        // A Responses control exercises the same deployment through a separate
        // public projection, including its stored-response contract.
        const responseProjection = registries.projectionContract.contracts.find((row: any) => row.clientDialectId === 'openai.responses');
        assert.ok(responseProjection);
        const responseCeiling = new Set(responseProjection.behaviorCeiling.map((binding: any) => binding.behaviorContractId));
        const responseGroup = {
          ...groups.at(-1),
          groupId: `${alias}-responses-control`,
          publicModelId: `${alias}-responses-control`,
          clientDialectId: responseProjection.clientDialectId,
          projectionContractRef: { projectionContractId: responseProjection.projectionContractId, projectionContractVersion: responseProjection.projectionContractVersion },
          operationId: responseProjection.semanticOperationId,
          targetOperationId: operation.operationId,
          behaviorSelections: operation.effectiveBehaviorBindings.filter((binding: any) => responseCeiling.has(binding.behaviorContractId)),
        };
        // The installed projection can be narrower than the deployment's
        // reviewed approvals. A control must not expand it.
        try {
          assertWireApprovals([{ ...responseGroup, operations: [{ providerDialectId: operation.providerDialectId, ...deriveGroupOperationFidelity([operation], responseProjection) }] }] as never, [deployment]);
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith(`Deployment Group ${responseGroup.groupId} serves ${deployment.deploymentId}, whose wire lacks `)) throw error;
          referenceUnavailable = 'unapproved-responses-projection';
        }
        if (referenceUnavailable === undefined) {
          responsesAlias = responseGroup.publicModelId;
          groups.push(responseGroup);
        }
      }
      cells.push({
        deploymentId: deployment.deploymentId, providerId: deployment.providerId, dialect: operation.providerDialectId, operationId: operation.operationId,
        upstreamModelId: deployment.wireModelId ?? deployment.upstreamModelId, alias,
        ...(responsesAlias === undefined ? {} : { responsesAlias }),
        ...(referenceUnavailable === undefined ? {} : { referenceUnavailable }),
        ...(responsesHost(deployment.trustedImplementationId)?.streamsTextWithoutLogprobs === true ? { streamsTextWithoutLogprobs: true } : {}),
        ...(MESSAGES_HOSTS.find((host) => host.implementationId === deployment.trustedImplementationId)?.streamsMessageStartWithoutStopFields === true
          ? { streamsMessageStartWithoutStopFields: true } : {}),
      });
    }
  }
  const { revision: _revision, contentDigest: _contentDigest, ...tenant } = contents.tenantConfiguration;
  const authority = compileProviderConfiguration({
    catalogue: contents.catalogue,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups: [...tenant.deploymentGroups, ...groups] } as never),
    adapterRegistry: registries.adapter,
    behaviorContractRegistry: registries.behaviorContract,
    projectionContractRegistry: registries.projectionContract,
    routingStrategyRegistry: registries.routingStrategy,
    modelGroupStrategyRegistry: registries.modelGroupStrategy,
    modelMetadata: contents.modelMetadata,
  }) as any;
  validateCompiledAuthority(authority);
  assert.deepEqual(authority.deployments, contents.compiled.deployments, 'qualification must not modify deployment definitions');
  assert.equal(new Set(cells.map((cell) => `${cell.deploymentId}/${cell.operationId}`)).size, cells.length);
  return { authority, cells, skipped };
}

const NATIVE_OPERATIONS: Record<string, string> = {
  'openai.responses': 'responses', 'openai.chat-completions': 'chat.completions', 'anthropic.messages': 'messages', 'google.generate-content': 'generate_content',
};

/** The smallest native request of `dialect` addressed to `model`. */
function plainRequest(dialect: string, model: string): any {
  if (dialect === 'openai.responses') return { model, input: 'Reply ready.', store: false };
  if (dialect === 'google.generate-content') return { model, contents: [{ role: 'user', parts: [{ text: 'Reply ready.' }] }] };
  return { model, messages: [{ role: 'user', content: 'Reply ready.' }] };
}

const FAMILY: Family = {
  family: 'catalogue', modes: ['embedded', 'gateway-client'], cases: () => [],
  test: 'every installed deployment serves its native projection and Responses control, buffered and streamed',
};

/**
 * Whether the gateway serves a catalogue case's plain request on the Group
 * `model` names in `closure`. A Group whose reviewed projection does not admit
 * conversation history refuses any message list before dispatch, and one whose
 * deployment does not bind streaming refuses a streamed request before dispatch.
 */
export function catalogueDeliveryAccepted(closure: Pick<any, 'behaviorContractDefinitions' | 'deploymentGroups'>, model: string, client: string, streamed: boolean): boolean {
  const capabilities = new Map<string, string>((closure.behaviorContractDefinitions as any[]).map((row: any) => [row.behaviorContractId, row.capabilityId]));
  const group: any = (closure.deploymentGroups as any[]).find((row: any) => row.publicModelId === model);
  assert.ok(group, `no Group ${model}`);
  const admits = (capabilityId: string): boolean => singleWireOperation<any>(group).effectiveBehaviorBindings
    .some((binding: any) => capabilities.get(binding.behaviorContractId) === capabilityId);
  if (streamed && !admits('streaming.lifecycle')) return false;
  return client === 'openai.responses' || client === 'google.generate-content' || admits('conversation.history');
}

/** One authority per provider (its deployments' qualification Groups) and every deployment's cases. */
export function catalogueCases(): { readonly authorities: ReadonlyMap<string, any>; readonly cases: readonly ParityCase[] } {
  const { authority, cells } = qualificationAuthority();
  const authorities = new Map<string, any>();
  const cases: ParityCase[] = [];
  for (const providerId of [...new Set(cells.map((cell) => cell.providerId))].sort()) {
    const provided = cells.filter((cell) => cell.providerId === providerId);
    const aliases = new Set(provided.flatMap((cell) => [cell.alias, cell.responsesAlias].filter((alias) => alias !== undefined)));
    const name = `catalogue-${slug(providerId)}`;
    const closure = retainAuthorityClosure(authority, authority.deploymentGroups.filter((group: any) => aliases.has(group.publicModelId)).map((group: any) => group.groupId));
    authorities.set(name, closure);
    const credentials = fixtureCredentials(closure, FIXTURE_PROVIDER_KEY);
    for (const cell of provided) {
      const envelope = closure.deployments.find((deployment: any) => deployment.deploymentId === cell.deploymentId)?.nativeTransport?.messagesEnvelope;
      const native = NATIVE_OPERATIONS[cell.dialect];
      assert.ok(native, `no native client route for ${cell.dialect}`);
      const addresses: [string, string, string][] = [[cell.alias, native, cell.dialect]];
      if (cell.responsesAlias !== undefined) addresses.push([cell.responsesAlias, 'responses', 'openai.responses']);
      // The corpus carries text fixtures only, so a binary AWS event-stream upstream (Bedrock InvokeModel) has no streamed case yet.
      const deliveries = envelope?.streamFraming === 'aws-event-stream' ? [false] : [false, true];
      for (const [model, resource, client] of addresses) for (const streamed of deliveries) {
        const delivery = streamed ? 'stream' : 'create';
        const control = model === cell.responsesAlias ? 'responses-control-' : '';
        const accepted = catalogueDeliveryAccepted(closure, model, client, streamed);
        const entry = {
          name: `${cell.deploymentId} ${control}${resource}.${delivery}`,
          cell: { dialect: cell.dialect }, operation: `${resource}.${delivery}`, input: plainRequest(client, model),
          accepted, calls: accepted ? 1 : 0, fixtures: accepted ? [nativeFixture(cell, streamed)] : [],
          // The single attempt reaches the selected deployment's own model.
          ...(!accepted ? { errorStatus: 422 } : cell.dialect === 'google.generate-content' ? {}
            // A host that carries the model in the path sends its envelope version in the body instead.
            : envelope?.model === 'path' ? { upstreamBody: { anthropic_version: envelope.anthropicVersion } } : { upstreamBody: { model: cell.upstreamModelId } }),
        };
        cases.push(fromLegacy(entry, FAMILY, `catalogue/${slug(providerId)}/${slug(cell.deploymentId)}/${control}${slug(resource)}-${delivery}`, name, closure, credentials));
      }
      // A beta value the host answers with a 400 never reaches it: the request is refused before dispatch.
      const refused: readonly string[] = native === 'messages' ? envelope?.refusedBetas ?? [] : [];
      for (const beta of refused) {
        cases.push(fromLegacy({
          name: `${cell.deploymentId} messages.create with the refused beta ${beta}`, cell: { dialect: cell.dialect }, operation: 'messages.create',
          input: plainRequest(cell.dialect, cell.alias), nativeHeaders: { 'anthropic-beta': beta }, accepted: false, calls: 0, fixtures: [],
        }, FAMILY, `catalogue/${slug(providerId)}/${slug(cell.deploymentId)}/messages-create-refused-beta-${slug(beta)}`, name, closure, credentials));
      }
    }
  }
  return { authorities, cases };
}
