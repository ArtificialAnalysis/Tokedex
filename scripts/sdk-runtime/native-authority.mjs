import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { deriveGroupOperationFidelity, sealArtifact } from '@tokedex/provider-configuration';
import { exactChatControlFeatures } from '@tokedex/provider-configuration/behavior-coverage';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { isInvokedAsMain } from '../../typescript/scripts/invoked-as-main.mjs';
import { cataloguePath, retainAuthorityClosure } from './authority.mjs';

const providerFactsUrl = new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url);

const unseal = ({ revision: _revision, contentDigest: _digest, ...value }) => value;

/**
 * A Group serving one of its deployments alone: the Group itself when that is
 * all it serves, or a copy narrowed to it. The copy routes as a single-attempt
 * Group and selects and admits what that member alone does: a Group's fidelity
 * is the union of its members', so another host's admission never carries over.
 */
function servingAlone(source, group, deploymentId) {
  assert.ok(group.deploymentIds.includes(deploymentId));
  if (group.deploymentIds.length === 1) return group;
  const deployment = source.compiled.deployments.find((row) => row.deploymentId === deploymentId);
  const slice = memberSlice(group, deployment);
  const member = deployment.operations.find((operation) => operation.operationId === slice.operationId);
  assert.ok(member, `${deploymentId} serves ${group.groupId}'s operation`);
  const single = source.compiled.deploymentGroups.find((candidate) => candidate.routingStrategy.routingStrategyId === 'routing.single.v1');
  assert.ok(single, 'the authority installs single-attempt routing');
  const contracts = new Map(source.compiled.behaviorContractDefinitions.map((row) => [row.behaviorContractId, row]));
  const domains = new Map(source.compiled.parameterDomainDefinitions.map((row) => [row.parameterDomainId, row]));
  const effectiveBehaviorBindings = memberSelections(slice.effectiveBehaviorBindings, member.effectiveBehaviorBindings, contracts, domains);
  const exact = exactChatControlFeatures(effectiveBehaviorBindings, {
    getBehaviorContract: (id) => contracts.get(id), getParameterDomain: (id) => domains.get(id),
  });
  const { fidelityAdmission, reviewedDegradationApprovals } = deriveGroupOperationFidelity([member], group.projectionContract, exact);
  const { reviewedDegradationApprovals: _spanning, ...operation } = slice;
  const capabilities = [...new Set(effectiveBehaviorBindings.map((binding) => contracts.get(binding.behaviorContractId)?.capabilityId)
    .filter((capability) => capability !== undefined))].sort();
  return {
    ...group, capabilities, deploymentIds: [deploymentId], routingStrategy: single.routingStrategy, routing: { ...group.routing, maxTotalNativeAttempts: 1 }, totalNativeAttemptCeiling: 1,
    operations: [{ ...operation, effectiveBehaviorBindings, fidelityAdmission, ...(reviewedDegradationApprovals === undefined ? {} : { reviewedDegradationApprovals }) }],
  };
}

/**
 * A Group's selections as one member serves them: each the member binds too,
 * at the member's own domain where the Group's spans another member's wider one,
 * less any whose required contract that leaves out.
 */
function memberSelections(selected, own, contracts, domains) {
  const values = (id) => { const domain = domains.get(id)?.domain; return domain?.kind === 'enum' ? domain.values : undefined; };
  const within = (narrower, broader) => narrower === broader
    || (values(narrower) !== undefined && values(broader) !== undefined && values(narrower).every((value) => values(broader).includes(value)));
  let kept = selected.flatMap((binding) => {
    const mine = own.find((candidate) => candidate.behaviorContractId === binding.behaviorContractId);
    if (mine === undefined) return [];
    const parameterBindings = binding.parameterBindings.map((parameter) => {
      const memberDomain = mine.parameterBindings.find((candidate) => candidate.parameterId === parameter.parameterId)?.parameterDomainId;
      if (memberDomain === undefined) return undefined;
      if (within(parameter.parameterDomainId, memberDomain)) return parameter;
      return within(memberDomain, parameter.parameterDomainId) ? { ...parameter, parameterDomainId: memberDomain } : undefined;
    });
    return parameterBindings.includes(undefined) ? [] : [{ ...binding, parameterBindings }];
  });
  for (let size = -1; size !== kept.length;) {
    size = kept.length;
    const ids = new Set(kept.map((binding) => binding.behaviorContractId));
    kept = kept.filter((binding) => (contracts.get(binding.behaviorContractId)?.requiredBehaviorContractIds ?? []).every((id) => ids.has(id)));
  }
  return kept;
}

/** The richest Group on a client dialect serving a deployment, narrowed to it, whatever other hosts it spans. */
function servedAloneOn(source, dialect, deploymentId) {
  const deployment = source.compiled.deployments.find((row) => row.deploymentId === deploymentId);
  const byBindings = (a, b) => memberSlice(b, deployment).effectiveBehaviorBindings.length - memberSlice(a, deployment).effectiveBehaviorBindings.length;
  const richest = source.compiled.deploymentGroups.filter((group) => group.clientDialectId === dialect && group.deploymentIds.includes(deploymentId)).sort(byBindings)[0];
  return richest === undefined ? undefined : servingAlone(source, richest, deploymentId);
}

/** Independent public aliases retaining the exact installed, source-bound execution authority. */
export async function nativeAuthority() {
  return buildNativeAuthority(validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8'))));
}

/** The native authority of a validated catalogue file: the installed one, or a test's variant of it. */
export async function buildNativeAuthority(source) {
  // The generation controls the catalogue reviews each Gemini model as refusing.
  const refused = new Map(JSON.parse(await readFile(providerFactsUrl, 'utf8')).google.refusedControls);
  const refusedControls = (dialect, upstreamModelId) => dialect === 'google.generate-content' ? refused.get(upstreamModelId) ?? [] : [];
  const definitions = new Map(source.compiled.behaviorContractDefinitions.map((row) => [row.behaviorContractId, row]));
  const capability = (deployment, name) => deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => definitions.get(binding.behaviorContractId)?.capabilityId === name));
  const protocol = (deployment, name) => deployment.enabled && deployment.operations.some((operation) => operation.providerDialectId === name);
  const primary = source.compiled.deployments.find((deployment) => protocol(deployment, 'anthropic.messages') && capability(deployment, 'routing.provider-managed-fallback.named'));
  assert.ok(primary, 'installed contracts must include native named fallback');
  const binding = primary.operations.flatMap((operation) => operation.effectiveBehaviorBindings).find((row) => row.parameterBindings.some((parameter) => parameter.parameterId === 'routing.provider-managed-fallback.target-model'));
  const domainId = binding.parameterBindings.find((parameter) => parameter.parameterId === 'routing.provider-managed-fallback.target-model').parameterDomainId;
  const allowed = source.compiled.parameterDomainDefinitions.find((row) => row.parameterDomainId === domainId).domain.values;
  const target = source.compiled.deployments.find((deployment) => allowed.includes(deployment.modelId) && deployment.providerTenantId === primary.providerTenantId && protocol(deployment, 'anthropic.messages'));
  assert.ok(target, 'native fallback requires an installed same-account target');
  // A Gemini API deployment with a Group on each generation dialect, whatever
  // other hosts those Groups span; each is narrowed to it below. A host that
  // exchanges its key for a token first has no replayed exchange.
  const dialects = ['openai.chat-completions', 'openai.responses', 'anthropic.messages'];
  const gemini = (deployment) => protocol(deployment, 'google.generate-content')
    && deployment.operations.every((operation) => operation.authProfile?.type !== 'oauth2-jwt-bearer');
  const servedOnEvery = (deployment) => dialects.every((dialect) => source.compiled.deploymentGroups
    .some((group) => group.clientDialectId === dialect && group.deploymentIds.includes(deployment.deploymentId)));
  // Each template is served through an invented Group per dialect, narrowed to
  // the template alone, so the deployment must already have a Group on every
  // one of them. `servedOnEvery` is the same requirement the Gemini template
  // below carries: without it the pick follows catalogue order onto a
  // deployment that is addressed on its own wire only, and no differential can
  // be narrowed from a Group that does not exist.
  // OpenAI serves no model on Chat Completions, so the Chat template is any
  // host's: the one binding the most behaviours, then the first by deployment
  // id, as the gateway reference driver picks it.
  const chatBindings = (deployment) => deployment.operations.find((operation) => operation.providerDialectId === 'openai.chat-completions').effectiveBehaviorBindings.length;
  const byId = (a, b) => (a.deploymentId < b.deploymentId ? -1 : a.deploymentId > b.deploymentId ? 1 : 0);
  const chat = source.compiled.deployments.filter((deployment) => protocol(deployment, 'openai.chat-completions') && servedOnEvery(deployment))
    .sort((a, b) => chatBindings(b) - chatBindings(a) || byId(a, b))[0];
  const templates = [
    ['chat', chat],
    ['responses', source.compiled.deployments.find((deployment) => deployment.providerId === 'openai' && protocol(deployment, 'openai.responses') && servedOnEvery(deployment))],
    ['messages', primary], ['fallback', target],
    ['google', source.compiled.deployments.find((deployment) => gemini(deployment) && servedOnEvery(deployment))],
  ];
  assert.ok(templates.every(([, deployment]) => deployment));
  const groups = [];
  const cells = [];
  for (const [name, template] of templates) {
    for (const dialect of dialects) {
      // A differential is one deployment's, whatever other hosts its Groups span.
      const original = servedAloneOn(source, dialect, template.deploymentId);
      assert.ok(original, `native differential authority requires ${name}/${dialect}`);
      groups.push({ ...original, groupId: `fixture-${name}-${dialect}`, publicModelId: `fixture-${name}`, discovery: { listed: true } });
      const operation = template.operations.find((operation) => operation.operationId === singleWireOperation(original).operationId);
      cells.push({ name, model: `fixture-${name}`, clientDialect: dialect, dialect: operation.providerDialectId,
        upstreamModelId: template.upstreamModelId, deploymentId: template.deploymentId,
        refusedControls: refusedControls(operation.providerDialectId, template.upstreamModelId) });
    }
  }
  // A native Gemini API Group, narrowed to that member, whatever other hosts it spans.
  const google = source.compiled.deployments.filter(gemini).map((row) => servedAloneOn(source, 'google.generate-content', row.deploymentId))
    .find((group) => group !== undefined);
  assert.ok(google, 'Gemini differential requires a reviewed native group');
  const deployment = source.compiled.deployments.find((row) => row.deploymentId === google.deploymentIds[0]);
  const geminiCell = { name: 'gemini', model: 'fixture-gemini', clientDialect: google.clientDialectId,
    dialect: 'google.generate-content', upstreamModelId: deployment.upstreamModelId, deploymentId: deployment.deploymentId,
    refusedControls: refusedControls('google.generate-content', deployment.upstreamModelId) };
  groups.push({ ...google, groupId: 'fixture-native-gemini', publicModelId: geminiCell.model, discovery: { listed: true } });
  // Installed SDKs deliberately refuse a self-sealed capability inventory. Keep
  // those facts exact and invent only public addresses, as qualification does.
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', {
    ...unseal(source.compiled), deploymentGroups: [...source.compiled.deploymentGroups, ...groups],
  }), groups.map((group) => group.groupId));
  assert.ok(authority.deployments.some((deployment) => deployment.deploymentId === primary.deploymentId));
  assert.ok(authority.deployments.some((deployment) => deployment.deploymentId === target.deploymentId));
  return { authority, cells, geminiCell, primary: primary.upstreamModelId, target: target.upstreamModelId,
    targetModelId: target.modelId, primaryDeploymentId: primary.deploymentId, targetDeploymentId: target.deploymentId };

}

if (isInvokedAsMain(import.meta.url) && process.argv[2]) {
  await writeFile(process.argv[2], `${JSON.stringify(await nativeAuthority(), null, 2)}\n`);
}
