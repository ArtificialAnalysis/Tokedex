// A compiled source closure as an older build sealed it: before the Google
// replay-retention fact, and before cross-dialect Claude Code support.
//
// Derived from the installed closure rather than checked in: inverting a
// reviewed addition and rewinding the reviewed source revision reproduces that
// build's exact sealed bytes, so a test store is the real historical document
// and cannot drift away from one.

import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import type { CompiledGatewayAuthoring } from './authoring.js';

/** The reviewed source snapshot digest the retention fact replaced. */
const PRE_RETENTION_AUTHORITY_REVISION = 'sha256:74beb845bd6fd890acf0f46418782e7c21227ceff3bb4e9c06f3a85563744e74';

export type AuthoringDocument = Record<string, unknown>;

function rewind(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rewind);
  if (value === null || typeof value !== 'object') return value;
  const result: AuthoringDocument = {};
  for (const [key, nested] of Object.entries(value as AuthoringDocument)) {
    if (key === 'replayRetentionMs') continue;
    result[key] = key === 'authorityRevision' || key === 'sourceSnapshotDigest'
      ? PRE_RETENTION_AUTHORITY_REVISION
      : rewind(nested);
  }
  return result;
}

function reseal(domain: string, artifact: unknown, edit: (body: AuthoringDocument) => AuthoringDocument): unknown {
  const { revision: _revision, contentDigest: _digest, ...body } = rewind(artifact) as AuthoringDocument;
  return sealArtifact(domain, edit(body) as never);
}

/**
 * What the compiled Group control plane leaves behind: one Group disabled and
 * unlisted, one appended, and the remainder in an order an append already
 * diverged from the installed default.
 */
export function customiseTenant(tenant: AuthoringDocument): AuthoringDocument {
  const groups = tenant['deploymentGroups'] as AuthoringDocument[];
  return {
    ...tenant,
    deploymentGroups: [
      { ...groups[0]!, enabled: false, discovery: { listed: false } },
      ...groups.slice(1).reverse(),
      { ...groups[1]!, groupId: 'operator-added-group', publicModelId: 'operator-added-model' },
    ],
  };
}

export function preRetentionAuthoring(
  installed: CompiledGatewayAuthoring,
  editTenant: (tenant: AuthoringDocument) => AuthoringDocument = (tenant) => tenant,
): CompiledGatewayAuthoring {
  const keep = (body: AuthoringDocument) => body;
  return {
    schemaVersion: 'compiled-gateway-authoring.v1',
    catalogue: reseal('catalogue.v1', installed.catalogue, keep),
    tenantConfiguration: reseal('tenant-configuration.v1', installed.tenantConfiguration, editTenant),
    adapterRegistry: reseal('adapter-registry-snapshot.v1', installed.adapterRegistry, keep),
    behaviorContractRegistry: reseal('behavior-contract-registry-snapshot.v1', installed.behaviorContractRegistry, keep),
    projectionContractRegistry: reseal('projection-contract-registry-snapshot.v1', installed.projectionContractRegistry, keep),
    routingStrategyRegistry: reseal('routing-strategy-registry-snapshot.v1', installed.routingStrategyRegistry, keep),
  };
}

// The reviewed tenant additions that cross-dialect Claude Code support brought
// in, as their exact inverse: strict fidelity everywhere, the Anthropic-dialect
// OpenAI Groups back on the Chat deployment, and no reasoning-domain bindings.
// Applied to the installed tenant it reproduces that document's body byte for
// byte, so a test store carries the real historical reviewed authoring.
const RETARGETED_TO_RESPONSES = [
  'anthropic-gpt-5-6-luna-messages',
  'anthropic-gpt-5-6-sol-messages',
  'anthropic-gpt-5-6-terra-messages',
];

const REASONING_BOUND = [
  'anthropic-gpt-5-3-codex-messages',
  'anthropic-gemini-3-1-pro-preview-messages',
  'anthropic-gemini-3-5-flash-messages',
  'anthropic-gemini-3-5-flash-lite-messages',
  'anthropic-gemini-3-6-flash-messages',
  'anthropic-gemma-4-26b-a4b-it-messages',
  'anthropic-gemma-4-31b-it-messages',
];

const FUNCTION_ROUNDTRIP_WITHDRAWN = ['openai-gpt-5-6-sol-chat', 'openai-gpt-5-6-terra-chat'];

const CHAT_FUNCTION_ROUNDTRIP = { behaviorContractId: 'behavior.openai.chat-completions.function-roundtrip.v1', parameterBindings: [] };

const CHAT_SELECTIONS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
  CHAT_FUNCTION_ROUNDTRIP,
];

const STRICT_POLICY_ID = 'strict-reviewed';

function selections(group: AuthoringDocument): AuthoringDocument[] {
  return group['behaviorSelections'] as AuthoringDocument[];
}

function rewindGroup(group: AuthoringDocument): AuthoringDocument {
  const groupId = group['groupId'] as string;
  if (RETARGETED_TO_RESPONSES.includes(groupId)) {
    const { targetOperationId: _target, ...rest } = group;
    return {
      ...rest,
      deploymentIds: (group['deploymentIds'] as string[]).map((id) => id.replace('openai-responses--', 'openai-chat-completions--')),
      behaviorSelections: CHAT_SELECTIONS,
    };
  }
  if (REASONING_BOUND.includes(groupId)) {
    return {
      ...group,
      behaviorSelections: selections(group).filter((selection) => !/\.reasoning\.v\d+$/.test(selection['behaviorContractId'] as string)),
    };
  }
  if (FUNCTION_ROUNDTRIP_WITHDRAWN.includes(groupId)) {
    return { ...group, behaviorSelections: [...selections(group), CHAT_FUNCTION_ROUNDTRIP] };
  }
  return group;
}

/** The reviewed tenant as the build before cross-dialect Claude Code support sealed it. */
export function rewindCrossDialectCompatibility(tenant: AuthoringDocument): AuthoringDocument {
  return {
    ...tenant,
    fidelityPolicies: (tenant['fidelityPolicies'] as AuthoringDocument[]).filter((policy) => policy['policyId'] === STRICT_POLICY_ID),
    deployments: (tenant['deployments'] as AuthoringDocument[]).map((deployment) => ({ ...deployment, fidelityPolicyId: STRICT_POLICY_ID })),
    deploymentGroups: (tenant['deploymentGroups'] as AuthoringDocument[]).map(rewindGroup),
  };
}
