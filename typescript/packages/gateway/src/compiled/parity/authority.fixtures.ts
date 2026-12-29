// Authorities the parity corpus serves: the installed catalogue with invented
// public aliases, narrowed to exactly the Groups a case family addresses.
// Python and Rust read the sealed results from `conformance/parity/authorities.v1.json`;
// only this TypeScript reference derives them from the catalogue.
import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { companionReferences } from '@tokedex/core/provider-utils';
import { deriveGroupOperationFidelity, sealArtifact } from '@tokedex/provider-configuration';
import { exactChatControlFeatures } from '@tokedex/provider-configuration/behavior-coverage';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';

import { REPOSITORY_ROOT } from '../../../../sdk/src/parity.fixtures.js';
import { seededData } from '../../config/seeded-store.fixtures.js';

import { GENERATION_DIALECTS, pickChatTemplate, pickOpenAiTemplate, servedOnEveryDialect } from './selection.js';

export const CATALOGUE_PATH = join(REPOSITORY_ROOT, 'typescript/catalogue/production/expected/compiled.v1.json');
const PROVIDER_FACTS_PATH = join(REPOSITORY_ROOT, 'typescript/catalogue/sdk-runtime/provider-facts.v1.json');

/** One public alias of the native authority: a client dialect served by one deployment's protocol. */
export interface Cell {
  readonly name: string;
  readonly model: string;
  readonly clientDialect: string;
  readonly dialect: string;
  readonly upstreamModelId: string;
  readonly deploymentId: string;
  readonly refusedControls: readonly string[];
}

export interface NativeData {
  readonly authority: any;
  readonly cells: any[];
  readonly geminiCell: any;
  readonly primary: string;
  readonly target: string;
  readonly targetModelId: string;
  readonly primaryDeploymentId: string;
  readonly targetDeploymentId: string;
}

const unseal = ({ revision: _revision, contentDigest: _digest, ...value }: Record<string, unknown>) => value;

let catalogue: any;
/** The validated installed catalogue file (compiled authority plus its registries). */
export function installedCatalogue(): any {
  catalogue ??= validateCatalogueFile(JSON.parse(readFileSync(CATALOGUE_PATH, 'utf8')));
  return catalogue;
}

/** Keep exact admitted facts for the selected Groups and their full execution dependencies. */
export function retainAuthorityClosure(authority: any, groupIds: readonly string[]): any {
  const requested = new Set(groupIds);
  const selected = authority.deploymentGroups.filter((group: any) => requested.has(group.groupId));
  assert.equal(selected.length, requested.size, 'every selected Group must exist');
  assert.ok(selected.length > 0, 'qualification needs a public Group');
  // Registry identity and ModelGroup carriage are coupled by the public schema.
  // Retain exact source witnesses for each strategy, with all their dependencies.
  const witnesses = new Set(authority.modelGroupStrategies?.map((strategy: any) => {
    const candidates = authority.modelGroups.filter((group: any) =>
      group.modelGroupStrategy.modelGroupStrategyId === strategy.modelGroupStrategyId
      && group.modelGroupStrategy.modelGroupStrategyVersion === strategy.modelGroupStrategyVersion);
    const references = (group: any) => group.models.flatMap((member: any) => member.deploymentGroups);
    candidates.sort((left: any, right: any) => references(left).length - references(right).length
      || left.modelGroupId.localeCompare(right.modelGroupId));
    assert.ok(candidates[0], 'installed strategy must retain a source ModelGroup witness');
    return candidates[0];
  }));
  const modelGroups = authority.modelGroups?.filter((group: any) => witnesses.has(group))
    .sort((left: any, right: any) => (left.modelGroupId < right.modelGroupId ? -1 : left.modelGroupId > right.modelGroupId ? 1 : 0));
  const ids = new Set<string>(selected.map((group: any) => group.groupId));
  for (const modelGroup of modelGroups ?? []) for (const member of modelGroup.models) {
    for (const reference of member.deploymentGroups) ids.add(reference.groupId);
  }
  // A directly selected hidden provider route needs the address that authorizes it.
  for (const group of authority.deploymentGroups) {
    if (group.routing.whenUnavailableGroupId !== undefined && ids.has(group.routing.whenUnavailableGroupId)) ids.add(group.groupId);
  }
  let previous;
  do {
    previous = ids.size;
    for (const group of authority.deploymentGroups.filter((candidate: any) => ids.has(candidate.groupId))) {
      for (const rule of group.routing.fallbackRules) for (const id of rule.fallbackGroupIds) ids.add(id);
      for (const route of group.routing.capabilityRoutes ?? []) ids.add(route.groupId);
      if (group.routing.whenUnavailableGroupId !== undefined) ids.add(group.routing.whenUnavailableGroupId);
    }
  } while (previous !== ids.size);
  const deploymentGroups = authority.deploymentGroups.filter((group: any) => ids.has(group.groupId));
  const deploymentIds = new Set(deploymentGroups.flatMap((group: any) => group.deploymentIds));
  const deployments = authority.deployments.filter((deployment: any) => deploymentIds.has(deployment.deploymentId));
  const projectionContracts = authority.projectionContracts.filter((projection: any) => deploymentGroups.some((group: any) =>
    group.projectionContract.projectionContractId === projection.projectionContractId
    && group.projectionContract.projectionContractVersion === projection.projectionContractVersion));
  const routingStrategies = authority.routingStrategies.filter((strategy: any) => deploymentGroups.some((group: any) =>
    group.routingStrategy.routingStrategyId === strategy.routingStrategyId
    && group.routingStrategy.routingStrategyVersion === strategy.routingStrategyVersion));
  const contracts = new Set();
  const domains = new Set();
  const references = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(references); return; }
    if (value === null || typeof value !== 'object') return;
    for (const [key, member] of Object.entries(value)) {
      if (key === 'behaviorContractId') contracts.add(member);
      if (key === 'parameterDomainId') domains.add(member);
      references(member);
    }
  };
  references([deploymentGroups, deployments, projectionContracts, routingStrategies]);
  return validateCompiledAuthority(sealArtifact('compiled-provider-configuration.v1', {
    ...unseal(authority), deployments, deploymentGroups, projectionContracts, routingStrategies,
    ...(modelGroups === undefined ? {} : { modelGroups }),
    behaviorContractDefinitions: authority.behaviorContractDefinitions.filter((row: any) => contracts.has(row.behaviorContractId)),
    parameterDomainDefinitions: authority.parameterDomainDefinitions.filter((row: any) => domains.has(row.parameterDomainId)),
  } as never));
}

/**
 * A Group serving one of its deployments alone: the Group itself when that is
 * all it serves, or a copy narrowed to it. The copy routes as a single-attempt
 * Group and admits what that member alone admits: a Group's fidelity is the
 * union of its members', so another host's admission never carries over. A
 * differential is one deployment's.
 */
export function servingAlone(authority: any, group: any, deploymentId: string): any {
  assert.ok(group.deploymentIds.includes(deploymentId));
  if (group.deploymentIds.length === 1) return group;
  const deployment = authority.deployments.find((row: any) => row.deploymentId === deploymentId);
  const slice = memberSlice<any>(group, deployment);
  const member = deployment.operations.find((operation: any) => operation.operationId === slice.operationId);
  assert.ok(member, `${deploymentId} serves ${group.groupId}'s operation`);
  const single = authority.deploymentGroups.find((candidate: any) => candidate.routingStrategy.routingStrategyId === 'routing.single.v1');
  assert.ok(single, 'the authority installs single-attempt routing');
  const contracts = new Map<string, any>(authority.behaviorContractDefinitions.map((row: any) => [row.behaviorContractId, row]));
  const domains = new Map<string, any>(authority.parameterDomainDefinitions.map((row: any) => [row.parameterDomainId, row]));
  const effectiveBehaviorBindings = memberSelections(slice.effectiveBehaviorBindings, member.effectiveBehaviorBindings, contracts, domains);
  const exact = exactChatControlFeatures(effectiveBehaviorBindings, {
    getBehaviorContract: (id: string) => contracts.get(id),
    getParameterDomain: (id: string) => domains.get(id),
  });
  const { fidelityAdmission, reviewedDegradationApprovals } = deriveGroupOperationFidelity([member], group.projectionContract, exact);
  const { reviewedDegradationApprovals: _spanning, ...operation } = slice;
  const capabilities = [...new Set(effectiveBehaviorBindings.map((binding: any) => contracts.get(binding.behaviorContractId)?.capabilityId)
    .filter((capability: unknown) => capability !== undefined))].sort();
  return {
    ...group,
    capabilities,
    deploymentIds: [deploymentId],
    routingStrategy: single.routingStrategy,
    routing: { ...group.routing, maxTotalNativeAttempts: 1 },
    totalNativeAttemptCeiling: 1,
    // Some hosts of one wire keep conversations apart, so the member's own domain names its.
    operations: [{ ...operation, continuationDomainId: member.continuationDomainId, effectiveBehaviorBindings, fidelityAdmission, ...(reviewedDegradationApprovals === undefined ? {} : { reviewedDegradationApprovals }) }],
  };
}

/**
 * A Group's selections as one member serves them: each the member binds too,
 * at the member's own domain where the Group's spans another member's wider one,
 * less any whose required contract that leaves out.
 */
function memberSelections(selected: readonly any[], own: readonly any[], contracts: Map<string, any>, domains: Map<string, any>): any[] {
  const values = (id: string) => { const domain = domains.get(id)?.domain; return domain?.kind === 'enum' ? domain.values as unknown[] : undefined; };
  const within = (narrower: string, broader: string) => narrower === broader
    || (values(narrower) !== undefined && values(broader) !== undefined && values(narrower)!.every((value) => values(broader)!.includes(value)));
  let kept = selected.flatMap((binding: any) => {
    const mine = own.find((candidate: any) => candidate.behaviorContractId === binding.behaviorContractId);
    if (mine === undefined) return [];
    const parameterBindings = binding.parameterBindings.map((parameter: any) => {
      const memberDomain = mine.parameterBindings.find((candidate: any) => candidate.parameterId === parameter.parameterId)?.parameterDomainId;
      if (memberDomain === undefined) return undefined;
      if (within(parameter.parameterDomainId, memberDomain)) return parameter;
      return within(memberDomain, parameter.parameterDomainId) ? { ...parameter, parameterDomainId: memberDomain } : undefined;
    });
    return parameterBindings.includes(undefined) ? [] : [{ ...binding, parameterBindings }];
  });
  for (let size = -1; size !== kept.length;) {
    size = kept.length;
    const ids = new Set(kept.map((binding: any) => binding.behaviorContractId));
    kept = kept.filter((binding: any) => (contracts.get(binding.behaviorContractId)?.requiredBehaviorContractIds ?? []).every((id: string) => ids.has(id)));
  }
  return kept;
}

/**
 * The richest Group on a client dialect serving a deployment, narrowed to it:
 * which Group, and what the narrowed copy admits, never depend on how many
 * other hosts that Group spans.
 */
export function servedAloneOn(authority: any, dialect: string, deploymentId: string): any {
  const deployment = authority.deployments.find((row: any) => row.deploymentId === deploymentId);
  const byBindings = (a: any, b: any) => memberSlice<any>(b, deployment).effectiveBehaviorBindings.length - memberSlice<any>(a, deployment).effectiveBehaviorBindings.length;
  const richest = authority.deploymentGroups.filter((group: any) => group.clientDialectId === dialect && group.deploymentIds.includes(deploymentId)).sort(byBindings)[0];
  return richest === undefined ? undefined : servingAlone(authority, richest, deploymentId);
}

/** Intermediate input to retainAuthorityClosure, which seals and validates the narrowed result. */
export function withGroups(authority: any, groups: readonly any[]): any {
  const byId = new Map(groups.map((group) => [group.groupId, group]));
  return {
    ...unseal(authority), deploymentGroups: authority.deploymentGroups.map((group: any) => byId.get(group.groupId) ?? group),
  };
}

export function withDeployments(authority: any, deployments: readonly any[]): any {
  const byId = new Map(deployments.map((deployment) => [deployment.deploymentId, deployment]));
  return sealArtifact('compiled-provider-configuration.v1', {
    ...unseal(authority), deployments: authority.deployments.map((deployment: any) => byId.get(deployment.deploymentId) ?? deployment),
  } as never) as any;
}

/** Placeholder credentials: every Deployment's key, every companion its signing profile requires, and every tenant slot value. */
export function fixtureCredentials(authority: any, key: string): Record<string, string> {
  const credentials: Record<string, string> = {};
  for (const deployment of authority.deployments) {
    credentials[deployment.credentialResolverRef.reference] = key;
    for (const operation of deployment.operations) {
      for (const name of companionReferences(resolveAuthProfile(operation)).required) credentials[name] = 'AKIDPARITYFIXTURE';
    }
    for (const [slot, ref] of Object.entries<any>(deployment.slotResolverRefs ?? {})) {
      // A resource name, a region for hosts whose slot is one, or an invented 32-hex account id.
      const value = ['fixture-tenant', 'us-east-1', 'feedface'.repeat(4)].find((candidate) => new RegExp(deployment.slots[slot].pattern, 'u').test(candidate));
      assert.ok(value !== undefined, `no placeholder satisfies the ${slot} slot grammar`);
      credentials[ref.reference] = value;
    }
  }
  return credentials;
}

let native: NativeData | undefined;

/** The reference workers all use the same installed catalogue and native examples. */
export async function prepareAuthorities(): Promise<void> {
  catalogue = await seededData('catalogue', installedCatalogue);
  native = await seededData('native', nativeAuthority);
}
/**
 * Independent public aliases (`fixture-<name>`) for one deployment of each
 * provider protocol, crossed with the three generation client dialects, plus
 * a native Gemini Group, retaining the exact installed execution authority.
 */
export function nativeAuthority(): NativeData {
  native ??= buildNativeAuthority(installedCatalogue());
  return structuredClone(native);
}

/**
 * A cell on each client dialect for every provider protocol the native
 * authority has none of. Only the gateway serves them here; a protocol the
 * catalogue gains is covered from then on.
 */
export function otherProtocols(): Pick<NativeData, 'authority' | 'cells'> {
  const { compiled } = installedCatalogue();
  const covered = new Set(nativeAuthority().cells.map((cell: Cell) => cell.dialect));
  const templates = new Map<string, any>();
  for (const deployment of compiled.deployments.filter((row: any) => row.enabled)) {
    for (const { providerDialectId } of deployment.operations) if (!covered.has(providerDialectId) && !templates.has(providerDialectId)) templates.set(providerDialectId, deployment);
  }
  const groups: any[] = [];
  const cells: Cell[] = [];
  for (const [protocol, { deploymentId, upstreamModelId }] of templates) for (const clientDialect of GENERATION_DIALECTS) {
    const alone = servedAloneOn(compiled, clientDialect, deploymentId);
    if (alone === undefined) continue;
    const model = `fixture-${protocol.replace('.', '-')}`;
    groups.push({ ...alone, groupId: `${model}-${clientDialect}`, publicModelId: model, discovery: { listed: true } });
    cells.push({ name: protocol, model, clientDialect, dialect: protocol, upstreamModelId, deploymentId, refusedControls: [] });
  }
  return { cells, authority: retainAuthorityClosure({ ...compiled, deploymentGroups: [...compiled.deploymentGroups, ...groups] }, groups.map((group) => group.groupId)) };
}

/** The native authority of a validated catalogue file: the installed one, or a test's variant of it. */
export function buildNativeAuthority(source: any): NativeData {
  // The generation controls the catalogue reviews each Gemini model as refusing.
  const refused = new Map<string, string[]>(JSON.parse(readFileSync(PROVIDER_FACTS_PATH, 'utf8')).google.refusedControls);
  const refusedControls = (dialect: string, upstreamModelId: string) => (dialect === 'google.generate-content' ? refused.get(upstreamModelId) ?? [] : []);
  const definitions = new Map<string, any>(source.compiled.behaviorContractDefinitions.map((row: any) => [row.behaviorContractId, row]));
  const capability = (deployment: any, name: string) => deployment.operations.some((operation: any) => operation.effectiveBehaviorBindings.some((binding: any) => definitions.get(binding.behaviorContractId)?.capabilityId === name));
  const protocol = (deployment: any, name: string) => deployment.enabled && deployment.operations.some((operation: any) => operation.providerDialectId === name);
  const primary = source.compiled.deployments.find((deployment: any) => protocol(deployment, 'anthropic.messages') && capability(deployment, 'routing.provider-managed-fallback.named'));
  assert.ok(primary, 'installed contracts must include native named fallback');
  const binding = primary.operations.flatMap((operation: any) => operation.effectiveBehaviorBindings).find((row: any) => row.parameterBindings.some((parameter: any) => parameter.parameterId === 'routing.provider-managed-fallback.target-model'));
  const domainId = binding.parameterBindings.find((parameter: any) => parameter.parameterId === 'routing.provider-managed-fallback.target-model').parameterDomainId;
  const allowed = source.compiled.parameterDomainDefinitions.find((row: any) => row.parameterDomainId === domainId).domain.values;
  const target = source.compiled.deployments.find((deployment: any) => allowed.includes(deployment.modelId) && deployment.providerTenantId === primary.providerTenantId && protocol(deployment, 'anthropic.messages'));
  assert.ok(target, 'native fallback requires an installed same-account target');
  // A Gemini API deployment with a Group on each generation dialect, whatever
  // other hosts those Groups span; each is narrowed to it below. A host that
  // exchanges its key for a token first has no replayed exchange.
  const dialects = GENERATION_DIALECTS;
  const gemini = (deployment: any) => protocol(deployment, 'google.generate-content')
    && deployment.operations.every((operation: any) => operation.authProfile?.type !== 'oauth2-jwt-bearer');
  const servedOnEvery = (deployment: any) => servedOnEveryDialect(source.compiled, deployment, dialects);
  const templates: [string, any][] = [
    // A deployment of each protocol with a Group on every generation dialect,
    // so a model served on fewer dialects never becomes the template.
    ['chat', pickChatTemplate(source.compiled, dialects)],
    ['responses', pickOpenAiTemplate(source.compiled, 'openai.responses', dialects)],
    ['messages', primary], ['fallback', target],
    ['google', source.compiled.deployments.find((deployment: any) => gemini(deployment) && servedOnEvery(deployment))],
  ];
  assert.ok(templates.every(([, deployment]) => deployment));
  const groups: any[] = [];
  const cells: Cell[] = [];
  for (const [name, template] of templates) {
    for (const dialect of dialects) {
      // A differential is one deployment's, whatever other hosts its Groups span.
      const original = servedAloneOn(source.compiled, dialect, template.deploymentId);
      assert.ok(original, `native differential authority requires ${name}/${dialect}`);
      groups.push({ ...original, groupId: `fixture-${name}-${dialect}`, publicModelId: `fixture-${name}`, discovery: { listed: true } });
      const operation = template.operations.find((row: any) => row.operationId === singleWireOperation<any>(original).operationId);
      cells.push({ name, model: `fixture-${name}`, clientDialect: dialect, dialect: operation.providerDialectId,
        upstreamModelId: template.upstreamModelId, deploymentId: template.deploymentId,
        refusedControls: refusedControls(operation.providerDialectId, template.upstreamModelId) });
    }
  }
  // A native Gemini API Group, narrowed to that member, whatever other hosts it spans.
  const google = source.compiled.deployments.filter(gemini).map((row: any) => servedAloneOn(source.compiled, 'google.generate-content', row.deploymentId))
    .find((group: any) => group !== undefined);
  assert.ok(google, 'Gemini differential requires a reviewed native group');
  const deployment = source.compiled.deployments.find((row: any) => row.deploymentId === google.deploymentIds[0]);
  const geminiCell: Cell = { name: 'gemini', model: 'fixture-gemini', clientDialect: google.clientDialectId,
    dialect: 'google.generate-content', upstreamModelId: deployment.upstreamModelId, deploymentId: deployment.deploymentId,
    refusedControls: refusedControls('google.generate-content', deployment.upstreamModelId) };
  groups.push({ ...google, groupId: 'fixture-native-gemini', publicModelId: geminiCell.model, discovery: { listed: true } });
  // Installed SDKs deliberately refuse a self-sealed capability inventory. Keep
  // those facts exact and invent only public addresses, as qualification does.
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', {
    ...unseal(source.compiled), deploymentGroups: [...source.compiled.deploymentGroups, ...groups],
  } as never), groups.map((group) => group.groupId));
  assert.ok(authority.deployments.some((row: any) => row.deploymentId === primary.deploymentId));
  assert.ok(authority.deployments.some((row: any) => row.deploymentId === target.deploymentId));
  return { authority, cells, geminiCell, primary: primary.upstreamModelId, target: target.upstreamModelId,
    targetModelId: target.modelId, primaryDeploymentId: primary.deploymentId, targetDeploymentId: target.deploymentId };
}
