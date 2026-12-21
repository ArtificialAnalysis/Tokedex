// The gateway built with user management on and the limits gate wired as the
// standalone runtime wires it: the workspaces access service, a ledger
// over an in-memory spend store, and one test clock for the service, the
// ledger and the gateway. Upstream calls are answered in process; a test swaps
// the answer (a failure, a stream that holds) through `upstream`.

import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import type { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { createInMemoryAccessStore, createInMemorySpendStore, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createCompiledGatewayApp, type CompiledGatewayDeps, type CompiledGatewayRuntime } from '../compiled/app.js';
import { createCompiledGatewayDepsFromStore } from '../compiled/from-store.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { OperatorModelDeclaration } from '../compiled/operator/declarations.js';
import { qualifiedOperatorFixtureState } from '../compiled/operator/qualification.fixtures.js';
import type { OperatorAdapterOptions } from '../compiled/operator/composition.js';
import { BehaviorContractRegistrySnapshotSchema, sealArtifact, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import type { AccessAuthority } from '../auth/access-types.js';
import type { GatewayObservability } from '../observability/observability-recorder.js';
import type { GatewayLogger } from '../logging/logger.js';
import type { ModelMetadataIndex, ModelMetadataPrices } from '@tokedex/provider-configuration/model-metadata';
import { testEnv } from '../test-env.fixtures.js';
import { MASTER, mintInferenceKey, workspacesService, type ServiceHarness } from '../access/access.fixtures.js';
import { accessModels, workspaceEntity } from '../access/control-plane.fixtures.js';
import type { BudgetDraft, ControlPrincipal, EntityId, KeyDraft, KeyOwner } from '../access/contract/index.js';
import { PLAYGROUND_TAG, playgroundSessionTag } from '../access/playground-keys.js';
import { userGrants } from '../access/principal-grants.js';
import { generateKeyId } from '../auth/key-id.js';
import { createLimitsGate, type LimitsGateOptions, type LimitsGateRuntime } from './gate.js';
import type { DeploymentPriceInputs } from '../pricing/pricer.js';
import { openSpendLedger, type SpendLedger } from './ledger.js';
import { cardInputOf, compilePriceCard, isFreeCard } from '@tokedex/provider-configuration/pricing';
import type { GatewayUserManagement } from './port.js';
import { defaultTestAuthority, resealedTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { servesOwnId } from '../compiled/served-groups.fixtures.js';
import { testProviderEnv } from '../compiled/test-gateway.fixtures.js';

export const ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test', ANTHROPIC_API_KEY: 'sk-ant-test', XAI_API_KEY: 'xai-test' });
export const MASTER_KEY = 'limits-master';
export const T0 = Date.UTC(2026, 8, 29, 12);
/** The workspace the harness's keys live in. */
export const OWNER = 'ws_01J9ZX0000000000000000CAB7';
export const MEMBER = 'usr_01J9ZX0000000000000000MEM7';

export type Wire = 'chat' | 'responses' | 'messages' | 'google';

/** Every wire the gateway serves the harness model on. */
export const WIRES: readonly Wire[] = ['chat', 'responses', 'messages', 'google'];

/** The model the harness requests, how its upstream bills it, and the price key an override names. */
export interface LimitsModel {
  readonly model: string;
  readonly provider: string;
  readonly upstream: string;
}

/** `accessModels(installed).model`, with the provider and upstream model every deployment of it bills under. */
export function limitsModel(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): LimitsModel {
  const { model } = accessModels(installed);
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deploymentIds = new Set(compiled.deploymentGroups.filter((group) => group.publicModelId === model).flatMap((group) => group.deploymentIds));
  const keys = new Set(compiled.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId))
    .map((deployment) => JSON.stringify([deployment.providerId, deployment.upstreamModelId])));
  if (keys.size !== 1) throw new Error(`${model} bills under ${keys.size} provider and upstream model pairs; the limits harness prices one`);
  const [provider, upstream] = JSON.parse([...keys][0]!) as [string, string];
  return { model, provider, upstream };
}

/** The provider wire each client wire's Group must be wholly on, for a model the tier tests reach over all three. */
const SPLIT_WIRES = { 'openai.chat-completions': 'openai.chat-completions', 'openai.responses': 'openai.responses', 'anthropic.messages': 'openai.responses' } as const;

/**
 * Models served under their own id on Chat over the Chat wire, and on Responses and Messages over the Responses
 * wire, whose deployments all bill under one provider and upstream model at one token price card (rates and tiers;
 * hosted-tool fees may differ) with a long-context tier. Sorted by id; refuses when there are none. `origins` holds, per client dialect, the provider API origins of
 * the deployments that serve it.
 */
export function tieredPriceModels(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): readonly (LimitsModel & {
  readonly prices: Omit<ModelMetadataPrices, 'toolCalls'>;
  readonly origins: Readonly<Record<keyof typeof SPLIT_WIRES, readonly string[]>>;
})[] {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const selected = [...new Set(compiled.deploymentGroups.map((group) => group.publicModelId))].sort().flatMap((model) => {
    const served = Object.entries(SPLIT_WIRES).map(([clientDialectId, wire]) => compiled.deploymentGroups.filter((group) => group.publicModelId === model
      && servesOwnId(group, clientDialectId))
      .map((group) => group.deploymentIds.map((id) => deployments.get(id)))
      .find((members) => members.length > 0 && members.every((deployment) => deployment?.operations.every((operation) => operation.providerDialectId === wire) === true)));
    if (served.some((members) => members === undefined)) return [];
    const members = served.flat() as CompiledProviderConfiguration['deployments'];
    const keys = new Set(members.map((deployment) => JSON.stringify([deployment.providerId, deployment.upstreamModelId])));
    // Hosted-tool fees may differ by wire (only Responses offers the hosted tools); token pricing must not.
    const cards = new Set(members.map((deployment) => {
      const card = installed.authority.modelMetadata?.price(deployment.endpointId);
      if (card === undefined) return 'null';
      const { toolCalls: _toolCalls, ...tokens } = card;
      return JSON.stringify(tokens);
    }));
    if (keys.size !== 1 || cards.size !== 1) return [];
    const prices = JSON.parse([...cards][0]!) as Omit<ModelMetadataPrices, 'toolCalls'> | null;
    if (prices === null || prices.tiers.length === 0) return [];
    const [provider, upstream] = JSON.parse([...keys][0]!) as [string, string];
    const originsAt = (index: number) => [...new Set((served[index] as CompiledProviderConfiguration['deployments']).map((deployment) => deployment.providerApiOrigin))];
    const origins = { 'openai.chat-completions': originsAt(0), 'openai.responses': originsAt(1), 'anthropic.messages': originsAt(2) };
    return [{ model, provider, upstream, prices, origins }];
  });
  if (selected.length === 0) throw new Error('the catalogue has no model served on the Chat and Responses wires at one tiered price card');
  return selected;
}

/** The first provider and upstream model (sorted) every deployment of which `installed`'s catalogue prices above zero. */
export function paidPriceKey(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): { readonly provider: string; readonly model: string } {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const metadata = installed.authority.modelMetadata;
  const priced = new Map<string, boolean>();
  for (const deployment of compiled.deployments) {
    const key = JSON.stringify([deployment.providerId, deployment.upstreamModelId]);
    const prices = metadata?.price(deployment.endpointId);
    priced.set(key, (priced.get(key) ?? true) && prices !== undefined && !isFreeCard(compilePriceCard(cardInputOf(prices))));
  }
  const [key] = [...priced].filter(([, paid]) => paid).map(([key]) => key).sort();
  if (key === undefined) throw new Error('the catalogue prices no provider and upstream model above zero');
  const [provider, model] = JSON.parse(key) as [string, string];
  return { provider, model };
}

/**
 * A model a Messages client addresses by its own id, on the Anthropic wire, whose deployments share one price
 * card with distinct five-minute and one-hour cache write rates and no tier at or below `inputTokens`.
 */
export function cacheTtlModel(inputTokens: number, installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): { readonly model: string; readonly prices: ModelMetadataPrices } {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const candidates = new Map<string, CompiledGroup[]>();
  for (const group of compiled.deploymentGroups) {
    if (!servesOwnId(group, 'anthropic.messages')) continue;
    candidates.set(group.publicModelId, [...(candidates.get(group.publicModelId) ?? []), group]);
  }
  for (const [model, groups] of [...candidates].sort(([left], [right]) => left.localeCompare(right))) {
    const served = groups.flatMap((group) => group.deploymentIds.map((id) => deployments.get(id)));
    if (served.length === 0 || served.some((deployment) => deployment === undefined || !deployment.operations.every((operation) => operation.providerDialectId === 'anthropic.messages'))) continue;
    const cards = new Set(served.map((deployment) => JSON.stringify(installed.authority.modelMetadata?.price(deployment!.endpointId) ?? null)));
    if (cards.size !== 1) continue;
    const prices = JSON.parse([...cards][0]!) as ModelMetadataPrices | null;
    if (prices === null || prices.cacheWrite === null || prices.cacheWriteLong === null || prices.cacheWrite === prices.cacheWriteLong) continue;
    if (prices.tiers.some((tier) => tier.aboveInputTokens < inputTokens)) continue;
    return { model, prices };
  }
  throw new Error('the catalogue has no Messages model on the Anthropic wire with one price card that tells a five-minute cache write from an hour\'s');
}

type CompiledGroup = CompiledProviderConfiguration['deploymentGroups'][number];

/** A model, the provider and upstream model it bills under, its endpoints and the one price card they share. */
export interface PricedLimitsModel extends LimitsModel {
  readonly endpointIds: readonly string[];
  readonly prices: ModelMetadataPrices;
}

function pricedGroup(installed: InstalledCompiledGatewayAuthority, group: CompiledGroup, providerDialectId: string): PricedLimitsModel | undefined {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const served = group.deploymentIds.map((id) => compiled.deployments.find((deployment) => deployment.deploymentId === id));
  if (served.length === 0 || served.some((deployment) => deployment === undefined || !deployment.operations.every((operation) => operation.providerDialectId === providerDialectId))) return undefined;
  const members = served as CompiledProviderConfiguration['deployments'];
  const keys = new Set(members.map((deployment) => JSON.stringify([deployment.providerId, deployment.upstreamModelId])));
  const cards = new Set(members.map((deployment) => JSON.stringify(installed.authority.modelMetadata?.price(deployment.endpointId) ?? null)));
  if (keys.size !== 1 || cards.size !== 1) return undefined;
  const prices = JSON.parse([...cards][0]!) as ModelMetadataPrices | null;
  if (prices === null) return undefined;
  const [provider, upstream] = JSON.parse([...keys][0]!) as [string, string];
  return { model: group.publicModelId, provider, upstream, endpointIds: [...new Set(members.map((deployment) => deployment.endpointId))], prices };
}

/**
 * The first model (by id) a `clientDialectId` client addresses by its own id, whose Group's deployments all speak
 * `providerDialectId` and bill under one provider and upstream model at one price card that `fits`; refuses naming `fits`.
 */
export function pricedModelOn(clientDialectId: string, providerDialectId: string,
  fits: { readonly label: string; readonly test: (prices: ModelMetadataPrices) => boolean } = { label: 'any price', test: () => true },
  installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): PricedLimitsModel {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const [found] = compiled.deploymentGroups.filter((group) => servesOwnId(group, clientDialectId))
    .flatMap((group) => pricedGroup(installed, group, providerDialectId) ?? [])
    .filter((candidate) => fits.test(candidate.prices))
    .sort((left, right) => left.model.localeCompare(right.model));
  if (found === undefined) throw new Error(`the catalogue has no ${clientDialectId} model on the ${providerDialectId} wire at one price card with ${fits.label}`);
  return found;
}

/**
 * A Messages model on the Anthropic wire whose Group binds named and default fallback, and the first target its fallback-target
 * domain names, with the endpoints that serve that target on the primary's provider API. Both priced, each at one card,
 * the primary's charging input or output above zero so its billed attempt is told from a free one.
 */
export function namedFallbackModels(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): {
  readonly primary: PricedLimitsModel;
  readonly target: { readonly model: string; readonly upstream: string; readonly endpointIds: readonly string[] };
} {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  for (const group of compiled.deploymentGroups.filter((candidate) => servesOwnId(candidate, 'anthropic.messages')).sort((left, right) => left.publicModelId.localeCompare(right.publicModelId))) {
    const binding = singleWireOperation(group).effectiveBehaviorBindings.find((entry) => entry.behaviorContractId === NAMED_FALLBACK);
    const defaults = singleWireOperation(group).effectiveBehaviorBindings.some((entry) => entry.behaviorContractId === DEFAULT_FALLBACK);
    const primary = binding === undefined || !defaults ? undefined : pricedGroup(installed, group, 'anthropic.messages');
    if (binding === undefined || primary === undefined || !(Number(primary.prices.input) > 0 || Number(primary.prices.output) > 0)) continue;
    const domain = compiled.parameterDomainDefinitions.find((definition) => definition.parameterDomainId === binding.parameterBindings[0]?.parameterDomainId)?.domain;
    if (domain?.kind !== 'enum' || domain.values.length === 0) continue;
    const canonicalModelId = String(domain.values[0]);
    const targetGroup = compiled.deploymentGroups.find((candidate) => candidate.canonicalModelId === canonicalModelId && servesOwnId(candidate, 'anthropic.messages'));
    if (targetGroup === undefined) continue;
    const model = targetGroup.publicModelId;
    const providerApiIds = new Set(group.deploymentIds.map((id) => compiled.deployments.find((deployment) => deployment.deploymentId === id)?.providerApiId));
    const targetDeployments = compiled.deployments.filter((deployment) => deployment.modelId === canonicalModelId && providerApiIds.has(deployment.providerApiId));
    const upstreamIds = new Set(targetDeployments.map((deployment) => deployment.upstreamModelId));
    const endpointIds = [...new Set(targetDeployments.map((deployment) => deployment.endpointId))];
    if (endpointIds.length === 0 || endpointIds.some((id) => installed.authority.modelMetadata?.price(id) === undefined)) continue;
    if (upstreamIds.size !== 1) continue;
    return { primary, target: { model, upstream: targetDeployments[0]!.upstreamModelId, endpointIds } };
  }
  throw new Error('the catalogue has no priced Messages model binding named and default fallback with a priced target');
}

const NAMED_FALLBACK = 'behavior.anthropic.messages.named-fallback.v1';
const DEFAULT_FALLBACK = 'behavior.anthropic.messages.default-fallback.v1';

/**
 * The test authority with the fallback-target domain of `namedFallbackModels().primary` widened to every model its
 * provider's fallback ceiling admits, resealed and compiled as the test authority itself is, so the compiler refuses
 * what it would refuse of an installed one. `targets` is every target of the widened domain served on the primary's
 * provider API and priced, in the domain's order.
 */
export function widenedFallbackTargets(): {
  readonly installed: InstalledCompiledGatewayAuthority;
  readonly targets: readonly { readonly model: string; readonly upstream: string; readonly endpointIds: readonly string[] }[];
} {
  const base = defaultTestAuthority();
  const { primary } = namedFallbackModels(base);
  const domainId = (base.authority.input as CompiledProviderConfiguration).deploymentGroups
    .filter((group) => group.publicModelId === primary.model && servesOwnId(group, 'anthropic.messages'))
    .flatMap((group) => singleWireOperation(group).effectiveBehaviorBindings).find((entry) => entry.behaviorContractId === NAMED_FALLBACK)?.parameterBindings[0]?.parameterDomainId;
  const { revision: _revision, contentDigest: _digest, ...registry } = BehaviorContractRegistrySnapshotSchema.parse(structuredClone(base.authoring.behaviorContractRegistry));
  const own = registry.parameterDomains.find((entry) => entry.parameterDomainId === domainId);
  const ceilings = registry.parameterDomains.filter((entry) => entry.parameterId === own?.parameterId && entry.bindingScope.kind === 'ceiling-only');
  const [ceiling] = ceilings;
  if (own?.domain.kind !== 'enum' || ceilings.length !== 1 || ceiling?.domain.kind !== 'enum') {
    throw new Error('the catalogue has no enumerated fallback-target domain under exactly one enumerated ceiling for the named-fallback model');
  }
  own.domain = { kind: 'enum', values: [...new Set([...own.domain.values, ...ceiling.domain.values])] };
  const installed = testAuthorityOver({ ...base.authoring, behaviorContractRegistry: sealArtifact('behavior-contract-registry-snapshot.v1', registry) });
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const widened = compiled.parameterDomainDefinitions.find((definition) => definition.parameterDomainId === domainId)?.domain;
  const providerApiIds = new Set(compiled.deployments.filter((deployment) => primary.endpointIds.includes(deployment.endpointId)).map((deployment) => deployment.providerApiId));
  const targets = (widened?.kind === 'enum' ? widened.values : []).flatMap((value) => {
    const group = compiled.deploymentGroups.find((candidate) => candidate.canonicalModelId === value && servesOwnId(candidate, 'anthropic.messages'));
    const targetDeployments = compiled.deployments.filter((deployment) => deployment.modelId === value && providerApiIds.has(deployment.providerApiId));
    const upstreamIds = new Set(targetDeployments.map((deployment) => deployment.upstreamModelId));
    const endpointIds = [...new Set(targetDeployments.map((deployment) => deployment.endpointId))];
    return group === undefined || upstreamIds.size !== 1 || endpointIds.some((id) => installed.authority.modelMetadata?.price(id) === undefined)
      ? [] : [{ model: group.publicModelId, upstream: targetDeployments[0]!.upstreamModelId, endpointIds }];
  });
  return { installed, targets };
}

/** The largest output ceiling any deployment of `installed` declares; refuses when none declares one. */
export function largestOutputCeiling(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): number {
  const ceilings = (installed.authority.input as CompiledProviderConfiguration).deployments.flatMap((deployment) => deployment.limits.maxOutputTokens ?? []);
  if (ceilings.length === 0) throw new Error('no deployment of the catalogue declares an output ceiling');
  return Math.max(...ceilings);
}

/** The test catalogue with its largest output ceiling raised by 1,000 on the deployment that declares it. */
export function raisedOutputCeilingAuthority(): { readonly raised: InstalledCompiledGatewayAuthority; readonly raisedId: string } {
  const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
  const largest = largestOutputCeiling();
  const raisedId = compiled.deployments.find((deployment) => deployment.limits.maxOutputTokens === largest)!.deploymentId;
  const raised = resealedTestAuthority((tenant) => ({
    ...tenant,
    deployments: tenant.deployments.map((deployment) => deployment.deploymentId === raisedId
      ? { ...deployment, limits: { ...deployment.limits, maxOutputTokens: largest + 1_000 } } : deployment),
  }));
  if (largestOutputCeiling(raised) !== largest + 1_000) throw new Error('the reseal did not raise the largest output ceiling');
  return { raised, raisedId };
}

/**
 * Two models a Chat client addresses by their own id, for charging an abandoned
 * call: `declared` on the Anthropic wire, whose deployments all declare one
 * output ceiling below the catalogue's largest, and `undeclared` on the Google
 * wire, whose deployments declare none.
 */
export function outputCeilingModels(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): {
  readonly declared: { readonly model: string; readonly ceiling: number };
  readonly undeclared: string;
} {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const groupsByModel = new Map<string, CompiledGroup[]>();
  for (const group of compiled.deploymentGroups) {
    if (!servesOwnId(group, 'openai.chat-completions')) continue;
    groupsByModel.set(group.publicModelId, [...(groupsByModel.get(group.publicModelId) ?? []), group]);
  }
  const served = (wire: string) => [...groupsByModel].filter(([, groups]) => groups.every((group) => group.deploymentIds.length > 0
    && group.deploymentIds.every((id) => deployments.get(id)?.operations.every((operation) => operation.providerDialectId === wire) === true)))
    .map(([model, groups]) => ({ model, ceilings: new Set(groups.flatMap((group) => group.deploymentIds.map((id) => deployments.get(id)?.limits?.maxOutputTokens))) }))
    .sort((left, right) => left.model.localeCompare(right.model));
  const largest = largestOutputCeiling(installed);
  const declared = served('anthropic.messages').flatMap(({ model, ceilings }) => {
    const [ceiling] = [...ceilings];
    return ceilings.size === 1 && typeof ceiling === 'number' && ceiling < largest ? [{ model, ceiling }] : [];
  })[0];
  const undeclared = served('google.generate-content').find(({ ceilings }) => ceilings.size === 1 && ceilings.has(undefined))?.model;
  if (declared === undefined || undeclared === undefined) {
    throw new Error(`the catalogue lacks a Chat model ${declared === undefined ? 'on the Anthropic wire declaring one output ceiling below the largest' : 'on the Google wire declaring no output ceiling'}`);
  }
  return { declared, undeclared };
}

/** Tokens each upstream answer reports: 5 in, 2 out. */
export const USAGE = { input: 5, output: 2 } as const;

export function openAiCompletion(): Response {
  return Response.json({
    id: 'chatcmpl-upstream', object: 'chat.completion', created: 1, model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: USAGE.input, completion_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output },
  });
}

export function googleCompletion(modelVersion = 'upstream'): Response {
  return Response.json({
    responseId: 'google-1', modelVersion,
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: USAGE.input, candidatesTokenCount: USAGE.output, totalTokenCount: USAGE.input + USAGE.output },
  });
}

/** What an upstream call carried: its JSON body and the signal that aborts it. */
export interface UpstreamRequest {
  readonly body: unknown;
  readonly signal: AbortSignal | undefined;
  readonly headers: Headers;
}

export interface UpstreamControl {
  calls: number;
  /** Answers the next calls; the gateway's default completion when it returns undefined. */
  answer: ((input: string, call: number, request: UpstreamRequest) => Response | Promise<Response> | undefined) | undefined;
}

/** The upstream's default answer to a call: a Google completion for Gemini, an OpenAI one otherwise. */
export function upstreamAnswer(url: string): Response {
  if (url.includes(':countTokens')) return Response.json({ totalTokens: USAGE.input });
  return url.includes(':generateContent') || url.includes(':streamGenerateContent') ? googleCompletion(/models\/([^/:]+):/u.exec(url)?.[1]) : openAiCompletion();
}

/** The gateway as the standalone runtime builds it, with User Management on. */
export function servingApp(options: ServingOptions): Hono {
  return createCompiledGatewayApp(servingDeps(options)).app;
}

interface ServingOptions {
  readonly baseEnv?: Readonly<Record<string, string>>;
  readonly sealedCredential?: { readonly name: string; readonly value: string };
  /** None serves without limits, on the master key alone. */
  readonly userManagement?: GatewayUserManagement;
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
  /** The catalogue prices are read from; the installed metadata by default. */
  readonly modelMetadata?: ModelMetadataIndex;
  /** Each deployment's own price, in the gateway snapshot; none by default. */
  readonly deploymentPrices?: DeploymentPriceInputs;
  /** The installed authority to serve; defaultTestAuthority() by default. */
  readonly installed?: InstalledCompiledGatewayAuthority;
  /** What is served instead, as an admin edit narrows the installed authority; the installed one by default. */
  readonly served?: InstalledCompiledGatewayAuthority;
  /** Custom models served beside the catalogue, through the guarded egress; private origins are allowed. */
  readonly customModels?: readonly OperatorModelDeclaration[];
  readonly operatorResolve?: OperatorAdapterOptions['resolve'];
  /** Where each request's log line goes; nowhere by default. */
  readonly logger?: GatewayLogger;
}

function servingDeps(options: ServingOptions): CompiledGatewayDeps {
  const installedAuthority = options.installed ?? defaultTestAuthority();
  const installed = installedAuthority.authority;
  const served = options.served?.authority ?? installed;
  const sealed = options.sealedCredential;
  const state = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, ENV) } }, keys: {},
    ...(sealed === undefined ? {} : { sealedKeys: { [sealed.name]: {} as never } }) };
  const deps = createCompiledGatewayDepsFromStore({
    state: options.customModels === undefined ? state : qualifiedOperatorFixtureState(initializeAdminState(state, installedAuthority, undefined, [...options.customModels]), installedAuthority, options.baseEnv ?? ENV),
    baseEnv: options.baseEnv ?? { ...ENV, ...testProviderEnv(options.installed) },
    ...(sealed === undefined ? {} : {
      resolveSealedKey: (_state, name) => {
        if (name !== sealed.name) throw new Error(`unexpected sealed credential ${name}`);
        return sealed.value;
      },
      isSealedKeyReady: (_state, name) => name === sealed.name,
    }),
    authority: options.modelMetadata === undefined ? served : { ...served, modelMetadata: options.modelMetadata },
    installed,
    fetchImpl: options.fetchImpl, now: options.now, logger: options.logger ?? (() => undefined),
    ...(options.userManagement === undefined ? {} : { userManagement: options.userManagement }),
    ...(options.observability === undefined ? {} : { observability: options.observability, traceByDefault: true }),
    ...(options.observabilityEnabled === undefined ? {} : { observabilityEnabled: options.observabilityEnabled }),
    ...(options.customModels === undefined ? {} : {
      operatorModels: { policy: { allowPrivateNetworkOrigins: true }, ...(options.operatorResolve === undefined ? {} : { resolve: options.operatorResolve }) },
    }),
  });
  return options.deploymentPrices === undefined ? deps : { ...deps, deploymentPrices: options.deploymentPrices };
}

async function upstreamRequest(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Promise<UpstreamRequest> {
  const text = input instanceof Request ? await input.clone().text() : typeof init?.body === 'string' ? init.body : '';
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = text;
  }
  return { body, signal: input instanceof Request ? input.signal : init?.signal ?? undefined,
    headers: new Headers(input instanceof Request ? input.headers : init?.headers) };
}

export interface LimitsHarness extends ServiceHarness {
  readonly app: Hono;
  /** The model `request` sends and `price` names by default. */
  readonly model: LimitsModel;
  readonly spend: SpendStore;
  readonly ledger: SpendLedger;
  readonly gate: LimitsGateRuntime;
  /** The gateway's runtime: what is installed, as the gateway hands it out. */
  readonly runtime: CompiledGatewayRuntime;
  readonly upstream: UpstreamControl;
  now: number;
  /** Every settlement the ledger holds, in the order their requests were answered. */
  settlements(): Promise<readonly SpendSettlement[]>;
  /** Mint an inference key as the master key; a workspace key of `OWNER` by default. */
  key(draft?: Partial<KeyDraft>): Promise<{ readonly keyId: string; readonly token: string }>;
  budget(draft: Pick<BudgetDraft, 'target' | 'window' | 'limitNanoUsd'> & Partial<BudgetDraft>): Promise<string>;
  /** An operator override: `usdPerMTok` for input and output alike, or for each. */
  price(usdPerMTok: string | { readonly input: string; readonly output: string }, key?: { readonly provider: string; readonly model: string }): Promise<void>;
  /** Installs a gateway snapshot that differs only in each deployment's own price, as an edit of them would. */
  deploymentPrices(next: DeploymentPriceInputs): void;
  request(wire: Wire, token: string, body?: Record<string, unknown>, headers?: Record<string, string>): Promise<Response>;
}

/**
 * User Management as the standalone runtime hands it to the gateway: this
 * holder, and a gate over an in-memory ledger on the same clock. For a test
 * about the holder, whose keys no budget or rate limit binds.
 */
export async function userManagementOver(holder: AccessAuthority, now: () => number): Promise<GatewayUserManagement> {
  const ledger = await openSpendLedger({ store: createInMemorySpendStore({ now }), mode: 'authoritative', now });
  return { access: holder, limits: createLimitsGate({ authority: holder, ledger, now, warn: () => undefined }) };
}

export async function limitsHarness(options: {
  readonly baseEnv?: Readonly<Record<string, string>>;
  readonly sealedCredential?: ServingOptions['sealedCredential'];
  readonly maxInFlightPerKey?: number;
  readonly maxInFlightPerScope?: number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
  /** The spend store the ledger writes; an in-memory one by default. */
  readonly spend?: SpendStore;
  /** The catalogue the gate prices from under the overrides; the installed one by default. An empty one leaves every model unpriced. */
  readonly modelMetadata?: ModelMetadataIndex;
  /** Each deployment's own price in the first gateway snapshot; none by default. `deploymentPrices` on the harness installs others. */
  readonly deploymentPrices?: DeploymentPriceInputs;
  /** User Management as the gateway is given it, in place of the harness's own holder and gate: for a test that records what the gateway calls. */
  readonly given?: (own: { readonly access: AccessAuthority; readonly limits: LimitsGateRuntime }) => GatewayUserManagement;
  /** The gate's test seam: one pricer for the pre-check, the ledger and the spans, in place of its own layers. */
  readonly pricer?: NonNullable<LimitsGateOptions['pricer']>;
  /** False serves without limits: requests then authenticate with `MASTER_KEY`, and nothing settles. */
  readonly limits?: false;
  /** The installed authority to serve, and to take `model` from; defaultTestAuthority() by default. */
  readonly installed?: InstalledCompiledGatewayAuthority;
  /** What is served instead, as an admin edit narrows the installed authority. */
  readonly served?: InstalledCompiledGatewayAuthority;
  readonly customModels?: readonly OperatorModelDeclaration[];
  readonly operatorResolve?: OperatorAdapterOptions['resolve'];
  /** Where each request's log line goes; nowhere by default. */
  readonly logger?: GatewayLogger;
} = {}): Promise<LimitsHarness> {
  const model = limitsModel(options.installed);
  const harness = { now: T0 } as { now: number };
  const clock = () => harness.now;
  const spend = options.spend ?? createInMemorySpendStore({ now: clock });
  const ledger = await openSpendLedger({ store: spend, mode: 'authoritative', now: clock });
  const store = createInMemoryAccessStore({ now: clock });
  await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
  const services = await workspacesService({ store, now: clock, spendBaseline: (scope) => ledger.spent(scope, 'total', clock()) });
  const gate = createLimitsGate({
    authority: services.holder,
    ledger,
    now: clock,
    warn: () => undefined,
    ...(options.maxInFlightPerKey === undefined ? {} : { maxInFlightPerKey: options.maxInFlightPerKey }),
    ...(options.maxInFlightPerScope === undefined ? {} : { maxInFlightPerScope: options.maxInFlightPerScope }),
    ...(options.pricer === undefined ? {} : { pricer: options.pricer }),
  });
  const upstream: UpstreamControl = { calls: 0, answer: undefined };
  const fetchImpl: typeof fetch = async (input, init) => {
    upstream.calls += 1;
    const url = String(input instanceof Request ? input.url : input);
    const answered = upstream.answer === undefined ? undefined : await upstream.answer(url, upstream.calls, await upstreamRequest(input, init));
    return answered ?? upstreamAnswer(url);
  };
  const serving: ServingOptions = {
    ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    ...(options.sealedCredential === undefined ? {} : { sealedCredential: options.sealedCredential }),
    ...(options.limits === false ? {} : { userManagement: options.given?.({ access: services.holder, limits: gate }) ?? { access: services.holder, limits: gate } }), fetchImpl, now: clock,
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.observabilityEnabled === undefined ? {} : { observabilityEnabled: options.observabilityEnabled }),
    ...(options.modelMetadata === undefined ? {} : { modelMetadata: options.modelMetadata }),
    ...(options.installed === undefined ? {} : { installed: options.installed }),
    ...(options.served === undefined ? {} : { served: options.served }),
    ...(options.customModels === undefined ? {} : { customModels: options.customModels }),
    ...(options.operatorResolve === undefined ? {} : { operatorResolve: options.operatorResolve }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  };
  const { app, runtime } = createCompiledGatewayApp(servingDeps(options.deploymentPrices === undefined ? serving : { ...serving, deploymentPrices: options.deploymentPrices }));
  // The store lists settlements by settle time, then id, and the harness
  // clock stands still, so they would come back in the random order of their
  // gateway-minted request ids. They are listed in the order their requests
  // were answered instead, which every request reaches through `app.request`.
  const answered: string[] = [];
  const answer = app.request;
  app.request = (...args: Parameters<typeof answer>) => Promise.resolve(answer(...args)).then((response) => {
    const requestId = response.headers.get('x-tokedex-request-id');
    if (requestId !== null) answered.push(requestId);
    return response;
  });
  const answeredRank = (entry: SpendSettlement): number => {
    const rank = answered.indexOf(entry.settlementId.slice(0, entry.settlementId.indexOf(':')));
    return rank === -1 ? answered.length : rank;
  };
  return Object.assign(harness, services, {
    app,
    model,
    spend,
    ledger,
    gate,
    runtime,
    upstream,
    settlements: async () => [...await spend.settlements({ limit: 1000 })].sort((left, right) => answeredRank(left) - answeredRank(right)),
    key: (draft: Partial<KeyDraft> = {}) => mintInferenceKey(services.service, {
      type: 'inference',
      name: 'limits',
      owner: { kind: 'service', userId: null, workspaceId: OWNER } satisfies KeyOwner,
      expiresAt: null,
      allowedModels: null,
      ...draft,
    }),
    budget: (draft: Pick<BudgetDraft, 'target' | 'window' | 'limitNanoUsd'> & Partial<BudgetDraft>) => services.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      // Written as policy, as the policy routes write org and workspace budgets.
      plan: (tx) => tx.budgets.put({ unknownPrice: 'block', alertThresholds: [], note: null, ...draft }, { policy: true }),
    }),
    price: async (usdPerMTok: string | { readonly input: string; readonly output: string }, key: { readonly provider: string; readonly model: string } = { provider: model.provider, model: model.upstream }) => {
      await services.service.mutate(MASTER, {
        action: 'price_override.set',
        resource: { type: 'price_override', id: `${key.provider}:${key.model}` },
        plan: (tx) => tx.pricing.setPriceOverride({ ...key, price: typeof usdPerMTok === 'string' ? { input: usdPerMTok, output: usdPerMTok } : usdPerMTok }),
      });
    },
    deploymentPrices: (next: DeploymentPriceInputs) => runtime.replace(servingDeps({ ...serving, deploymentPrices: next })),
    request: (wire: Wire, token: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      if (wire === 'google') {
        const stream = body['stream'] === true;
        const { stream: _stream, ...rest } = body;
        return Promise.resolve(app.request(`/v1/models/${model.model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
          method: 'POST',
          headers: { 'x-goog-api-key': token, 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...rest }),
        }));
      }
      const path = wire === 'chat' ? '/v1/chat/completions' : wire === 'responses' ? '/v1/responses' : '/v1/messages';
      const base = wire === 'chat'
        ? { model: model.model, messages: [{ role: 'user', content: 'hi' }] }
        : wire === 'responses'
          ? { model: model.model, input: 'hi', store: false }
          : { model: model.model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
      return Promise.resolve(app.request(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ ...base, ...body }),
      }));
    },
  } satisfies Omit<LimitsHarness, keyof ServiceHarness | 'now'>) as LimitsHarness;
}

/**
 * A playground key as the playground route mints it: from `MEMBER`'s own
 * session, an org member who develops in the Default workspace, theirs and in
 * that workspace, so it is charged to them and to it.
 */
export async function mintPlaygroundKey(harness: LimitsHarness, sessionId: EntityId<'ses'>): Promise<{ readonly keyId: string; readonly token: string }> {
  if (harness.service.model().identity.users.get(MEMBER) === undefined) {
    await harness.service.mutate(MASTER, {
      action: 'user.create',
      resource: { type: 'user', id: MEMBER },
      plan: (tx) => {
        const owner = tx.users.createUser({ email: 'operator@example.test', emailVerified: true, displayName: 'Operator', via: 'bootstrap' });
        tx.users.putAssignment(owner.id, { role: 'owner', scope: {} }, { source: 'bootstrap' });
        tx.users.createUser({ id: MEMBER, email: 'mo@example.test', emailVerified: true, displayName: 'Mo', via: 'invite' });
        tx.users.putAssignment(MEMBER, { role: 'member', scope: {} }, { source: 'manual' });
        tx.users.putAssignment(MEMBER, { role: 'workspace_developer', scope: { workspaceId: 'ws_default' } }, { source: 'manual' });
      },
    });
  }
  const model = harness.service.model();
  const grants = userGrants(model.identity.users.get(MEMBER)!, model, harness.now);
  const person: ControlPrincipal = {
    kind: 'user', userId: MEMBER, displayName: 'Mo', grants,
    via: { method: 'session', sessionId, csrfToken: 'csrf', authenticatedAt: harness.now, credentialBinding: { kind: 'user', authEpoch: 0 } },
  };
  const keyId = generateKeyId(harness.now);
  const minted = await harness.service.mutate(person, {
    action: 'inference_key.create',
    resource: { type: 'inference_key', id: keyId },
    plan: (tx) => tx.keys.create({
      type: 'inference', name: 'Playground', owner: { kind: 'personal', userId: MEMBER, workspaceId: 'ws_default' }, expiresAt: harness.now + 3_600_000, allowedModels: [harness.model.model],
      tags: [PLAYGROUND_TAG, playgroundSessionTag(sessionId)],
    }, { keyId }),
  });
  return { keyId: minted.keyId, token: minted.token! };
}
