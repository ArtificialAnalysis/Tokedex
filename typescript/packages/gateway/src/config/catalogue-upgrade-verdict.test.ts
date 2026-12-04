import assert from 'node:assert/strict';
import { test } from 'vitest';
import { TenantConfigurationSchema, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { providerHostedTemplate, ProviderHostedError } from '@tokedex/custom-models';
import { customModelsLosingProviderAccess } from '../compiled/operator/provider-credentials.js';
import { classifyCatalogueUpgrade, type CatalogueUpgradeFacts } from './catalogue-upgrade-verdict.js';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { accessStore, disabling, droppingHost, models, without, withoutProvider } from './catalogue-upgrade.fixtures.js';
import { COOLDOWN, leastBusyAuthoring } from './retired-catalogue-shapes.fixtures.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { readCatalogueKeyScopes, type CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';

const known: CatalogueUpgradeFacts = { added: [], removed: [], changed: [], disabled: [], scopedAccessLost: [], customModelsShadowed: [] };
const router = { modelGroupId: 'synthetic-router', publicModelId: 'synthetic/router' };
const plan = (routers: readonly object[]) => ({ detachedPlan: { effective: { routers } } });

test('an upgrade that is compared and stops on nothing is automatic', () => {
  assert.deepEqual(classifyCatalogueUpgrade(known, [router]).verdict, 'review', 'a missing router plan is not automatic');
  assert.deepEqual(classifyCatalogueUpgrade({ ...known, ...plan([{ id: router.modelGroupId, status: 'resolved',
    row: { clientDialects: [{ clientDialectId: 'openai.responses', candidates: [{}] }] } }]) }, [router]), { verdict: 'automatic', reasons: [] });
});

test('each condition that stops an upgrade gives one plain reason', () => {
  const cases: readonly [string, Partial<CatalogueUpgradeFacts>, readonly object[], string][] = [
    ['an uncomputed comparison', { added: null }, [], 'This gateway cannot compare the stored catalogue with its own, so it cannot describe the change.'],
    ['a disabled alias', { disabled: [{ kind: 'address', id: 'openai.responses/fast', reference: 'synthetic-source', message: 'address "openai.responses/fast" disabled: missing source Group' }] }, [],
      'Alias "openai.responses/fast" would be disabled: missing source Group.'],
    ['a disabled custom router', { disabled: [{ kind: 'model-group', id: 'team', reference: 'team', message: 'model-group "team" disabled: one or more dependencies are unavailable' }] }, [],
      'Custom router "team" would be disabled: one or more dependencies are unavailable.'],
    ['a shadowed custom model', { customModelsShadowed: ['my-model'] }, [], 'Custom model "my-model" would be disabled: the new catalogue serves a model or alias with the same id.'],
    ['a scoped key losing access', { scopedAccessLost: [{ keyId: 'key-1', addresses: ['synthetic/model on openai.responses'] }] }, [],
      'Key "key-1" would lose access to synthetic/model on openai.responses.'],
    ['a router missing from the plan', plan([]), [router], 'Router "synthetic/router" is missing from the new catalogue\'s router plan.'],
    ['an unresolved router', plan([{ id: router.modelGroupId, status: 'unavailable', reason: 'strategy' }]), [router], 'Router "synthetic/router" would not resolve (strategy).'],
    ['a router without members on a dialect', plan([{ id: router.modelGroupId, status: 'resolved', row: { clientDialects: [
      { clientDialectId: 'openai.responses', candidates: [{}] }, { clientDialectId: 'anthropic.messages', candidates: [] }] } }]), [router],
    'Router "synthetic/router" would have no members on anthropic.messages.'],
  ];
  for (const [name, facts, routers, reason] of cases) {
    assert.deepEqual(classifyCatalogueUpgrade({ ...known, ...facts }, routers as never), { verdict: 'review', reasons: [reason] }, name);
  }
});

const scopedKey = (allowedModels: readonly string[]) => readCatalogueKeyScopes(accessStore([{ keyId: 'scoped-key', allowedModels: [...allowedModels] }]));

async function verdictOf(old: CompiledGatewayAuthoring, newer: CompiledGatewayAuthoring, options: Parameters<typeof predecessorStore>[1] = {}, keyScopes: CatalogueKeyScopes = []) {
  const f = await predecessorStore(old, { ...options, current: testAuthorityOver(newer) });
  const before = await f.documents.read();
  const { review } = await f.store.prepareCatalogueReplacement(keyScopes);
  assert.deepEqual(await f.documents.read(), before, 'preview writes nothing');
  return review;
}

test('preview gives the automatic verdict for an unchanged catalogue and for the retired routing shape', async () => {
  const { full } = models();
  assert.deepEqual((await verdictOf(full, full)).reasons, []);
  const retired = await verdictOf(leastBusyAuthoring(full).authoring, full);
  assert.deepEqual([retired.verdict, retired.reasons, retired.retiredBehaviour?.length], ['automatic', [], 1]);
});

test('preview stops when the comparison cannot be computed', async () => {
  const { full } = models();
  const review = await verdictOf(leastBusyAuthoring(full, { ...COOLDOWN, cooldownMs: 30001 }).authoring, full);
  assert.equal(review.verdict, 'review');
  assert.match(review.reasons.join('\n'), /cannot compare the stored catalogue/);
});

test('preview stops when an access-store key that names a model in its scope loses one of its protocols', async () => {
  const { full, multi } = models();
  const lost = multi[0]!;
  const review = await verdictOf(full, without(full, [lost.groupId]), {}, await scopedKey([lost.publicModelId]));
  assert.equal(review.verdict, 'review');
  assert.deepEqual(review.scopedAccessLost, [{ keyId: 'scoped-key', addresses: [`${lost.publicModelId} on ${lost.clientDialectId}`] }]);
  assert.deepEqual(review.removedUnscoped, []);
});

test('preview stops when a scoped key loses a whole model, and lists a removal no scope names', async () => {
  const { full, single } = models();
  const newer = without(full, [single.groupId]);
  const scoped = await verdictOf(full, newer, {}, await scopedKey([single.publicModelId]));
  assert.equal(scoped.verdict, 'review');
  assert.ok(scoped.reasons.includes(`Key "scoped-key" would lose access to ${single.publicModelId} on ${single.clientDialectId}.`));
  const unscoped = await verdictOf(full, newer);
  assert.deepEqual([unscoped.verdict, unscoped.removedUnscoped], ['automatic', [`${single.publicModelId} on ${single.clientDialectId}`]]);
});

test('preview stops when an alias or a custom router would be disabled', async () => {
  const { full, single } = models();
  const newer = without(full, [single.groupId]);
  const dialect = single.clientDialectId;
  const alias = await verdictOf(full, newer, { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } });
  assert.equal(alias.verdict, 'review');
  assert.ok(alias.reasons.some((reason) => reason.startsWith(`Alias "${dialect}/synthetic-alias" would be disabled`)), alias.reasons.join('\n'));
  const team = { strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
    members: [{ sourceGroupIds: { [dialect]: single.groupId } }], maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true };
  const custom = await verdictOf(full, newer, { aliases: { sourceEdits: {}, modelGroups: { team },
    addresses: { [dialect]: { 'synthetic-team': { target: { modelGroupId: 'team' }, replaces: null } } } } as never });
  assert.equal(custom.verdict, 'review');
  assert.ok(custom.reasons.some((reason) => reason.startsWith('Custom router "team" would be disabled')), custom.reasons.join('\n'));
});

test('preview stops when the new catalogue serves a custom model\'s id', async () => {
  const { full, single } = models();
  const review = await verdictOf(without(full, [single.groupId]), full, { customModels: [{ publicModelId: single.publicModelId, baseUrl: 'http://synthetic.test:8000',
    upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', credential: { environment: 'SYNTHETIC_OPERATOR_KEY' }, price: { free: true } }] });
  assert.deepEqual(review.customModelsShadowed, [single.publicModelId]);
  assert.equal(review.verdict, 'review');
});

test('key scopes come from every inference key the access store has not revoked', async () => {
  const scopes = await readCatalogueKeyScopes(accessStore([
    { keyId: 'active', allowedModels: ['b', 'a'] },
    { keyId: 'disabled', status: 'disabled', allowedModels: ['a'] },
    { keyId: 'expired', expiresAt: '2000-01-01T00:00:00.000Z', allowedModels: ['a'] },
    { keyId: 'revoked', status: 'revoked', allowedModels: ['a'] },
    { keyId: 'unscoped' },
    { keyId: 'management', type: 'management', allowedModels: ['a'] },
  ]));
  assert.deepEqual(scopes, [{ keyId: 'active', allowedModels: ['a', 'b'], providers: null }, { keyId: 'disabled', allowedModels: ['a'], providers: null },
    { keyId: 'expired', allowedModels: ['a'], providers: null }]);
});

test('preview stops when the access store cannot be read, and says why', async () => {
  const { full } = models();
  const scopes = await readCatalogueKeyScopes(async () => { throw new Error('connection refused'); });
  assert.equal(scopes, 'unavailable');
  const review = await verdictOf(full, full, {}, scopes);
  assert.deepEqual([review.verdict, review.reasons, review.keyScopes, review.scopedAccessLost],
    ['review', ['This gateway could not read API key scopes from the access store, so it cannot check whether a key would lose a model.'], null, null]);
});

test('an approval binds the key scopes: a scope change between preview and apply needs a new preview', async () => {
  const { full, single } = models();
  const f = await predecessorStore(full, { current: testAuthorityOver(without(full, [single.groupId])) });
  const before = await scopedKey(['synthetic/other']);
  const { review } = await f.store.prepareCatalogueReplacement(before);
  await f.store.prepareCatalogueReplacement(before, undefined, review.reviewDigest);
  await assert.rejects(f.store.prepareCatalogueReplacement(await scopedKey(['synthetic/another']), undefined, review.reviewDigest), /catalogue approval does not match/);
});

test('catalogue preview reads key scopes from the access store and prints the verdict and its reasons', async () => {
  const { full, single } = models();
  const current = testAuthorityOver(without(full, [single.groupId]));
  const f = await predecessorStore(full, { current });
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal(),
    openAccessForReview: accessStore([{ keyId: 'scoped-key', allowedModels: [single.publicModelId] }]) } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, f.env, defaultTestAuthority())) as { verdict: string; reasons: string[] };
  assert.equal(preview.verdict, 'review');
  assert.ok(preview.reasons.includes(`Key "scoped-key" would lose access to ${single.publicModelId} on ${single.clientDialectId}.`), preview.reasons.join('\n'));
});

test('preview stops when an alias\'s source Group is turned off in the new catalogue', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  const aliases = { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } };
  const review = await verdictOf(full, disabling(full, [single.groupId]), { aliases });
  assert.equal(review.verdict, 'review');
  assert.ok(review.reasons.includes(`Alias "${dialect}/synthetic-alias" would be disabled: source Group ${single.groupId} is disabled in the catalogue.`), review.reasons.join('\n'));
  // An alias the stored catalogue already left disabled is no change, so it does not stop the upgrade.
  const already = await verdictOf(disabling(full, [single.groupId]), disabling(full, [single.groupId]), { aliases });
  assert.deepEqual([already.verdict, already.disabled], ['automatic', []]);
});

// A served Group on the dialect that the given catalogue keeps.
const kept = (authoring: CompiledGatewayAuthoring, dialect: string) =>
  TenantConfigurationSchema.parse(authoring.tenantConfiguration).deploymentGroups.find((group) => group.clientDialectId === dialect && group.enabled && group.addressable !== false)!.groupId;

test('preview stops when a custom model loses its catalogue provider\'s API and key, and lists the custom router naming it', async () => {
  const { full } = models();
  const { authoring: newer, removed } = withoutProvider(full, 'fireworks');
  const protocol = removed.operations.map((operation) => operation.providerDialectId).find((dialect) => dialect === 'openai.chat-completions')!;
  const customModel = { publicModelId: 'synthetic-borrowed', baseUrl: removed.providerApiOrigin, upstreamModelId: 'synthetic-upstream',
    protocol, credential: { provider: removed.providerId }, price: { free: true } };
  const team = { strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
    members: [{ sourceGroupIds: { [protocol]: kept(newer, protocol) } }, { customModel: customModel.publicModelId }], maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true };
  const options = { customModels: [customModel], aliases: { sourceEdits: {}, addresses: {}, modelGroups: { team } } } as never;
  const review = await verdictOf(full, newer, options);
  assert.equal(review.verdict, 'review');
  assert.deepEqual(review.customModelsUnavailable?.map((model) => model.publicModelId), ['synthetic-borrowed']);
  assert.deepEqual(review.customRouterMembersLost, [{ modelGroupId: 'team', customModel: 'synthetic-borrowed' }]);
  assert.ok(review.reasons.some((reason) => reason.startsWith('Custom model "synthetic-borrowed" would be disabled: provider credential requires')), review.reasons.join('\n'));
  assert.ok(review.reasons.includes('Custom router "team" would lose its member custom model "synthetic-borrowed".'), review.reasons.join('\n'));
  // The same model and router over a catalogue that keeps the provider: nothing to list.
  const unchanged = await verdictOf(full, full, options);
  assert.deepEqual([unchanged.customModelsUnavailable, unchanged.customRouterMembersLost], [[], []]);
});

test('a key confined to providers loses a model the new catalogue no longer serves on them: a model scope stops the review, a provider-only scope is listed', async () => {
  const { full } = models();
  const tenant = TenantConfigurationSchema.parse(full.tenantConfiguration);
  const group = tenant.deploymentGroups.find((entry) => entry.deploymentIds.length >= 2)!;
  const deployments = (testAuthorityOver(full).authority.input as CompiledProviderConfiguration).deployments.filter((deployment) => group.deploymentIds.includes(deployment.deploymentId));
  // The Group's first host goes; the catalogue still serves the model on the other.
  const providerOf = (id: string) => deployments.find((deployment) => deployment.deploymentId === id)!.providerId;
  const [dropped, kept] = [providerOf(group.deploymentIds[0]!), providerOf(group.deploymentIds[1]!)];
  const newer = droppingHost(full, group.groupId, dropped);
  const lost = [`${group.publicModelId} on ${group.clientDialectId}`];
  const scopes = (keys: readonly { allowedModels?: string[] | null; allowedProviders?: string[] | null }[]) =>
    readCatalogueKeyScopes(accessStore(keys.map((key, index) => ({ keyId: `key-${index}`, ...key }))));

  const modelScoped = await verdictOf(full, newer, {}, await scopes([
    { allowedModels: [group.publicModelId], allowedProviders: [dropped] },
    { allowedModels: [group.publicModelId], allowedProviders: [kept] },
    { allowedModels: [group.publicModelId] },
  ]));
  assert.deepEqual(modelScoped.scopedAccessLost, [{ keyId: 'key-0', addresses: lost }]);
  assert.equal(modelScoped.verdict, 'review');
  assert.ok(modelScoped.reasons.includes(`Key "key-0" would lose access to ${lost[0]}.`), modelScoped.reasons.join('\n'));

  const providerOnly = await verdictOf(full, newer, {}, await scopes([{ allowedProviders: [dropped] }, { allowedProviders: [kept] }]));
  assert.deepEqual([providerOnly.scopedAccessLost, providerOnly.scopedProviderAccessLost], [[], [{ keyId: 'key-0', addresses: lost }]]);
  assert.deepEqual([providerOnly.verdict, providerOnly.reasons], ['automatic', []]);
});

test('a provider-hosted custom model is listed when the new build no longer has its provider\'s hosted template, judged with invented templates', () => {
  const { full } = models();
  const deploymentsOf = (authoring: CompiledGatewayAuthoring) => (testAuthorityOver(authoring).authority.input as CompiledProviderConfiguration).deployments;
  const side = (authoring: CompiledGatewayAuthoring, installed?: (provider: string, protocol?: 'openai.chat-completions') => ReturnType<typeof providerHostedTemplate>) => ({
    input: testAuthorityOver(authoring).authority.input,
    installed: installed ?? ((provider: string, protocol?: 'openai.chat-completions') => providerHostedTemplate(deploymentsOf(authoring), provider, protocol)) }) as Parameters<typeof customModelsLosingProviderAccess>[1];
  const template = providerHostedTemplate(deploymentsOf(full), 'fireworks', 'openai.chat-completions');
  // As stored: a provider-hosted model names its provider, not a base URL or key.
  assert.equal(template.protocol, 'openai.chat-completions');
  const hosted = [{ publicModelId: 'synthetic-hosted', provider: 'fireworks', protocol: 'openai.chat-completions', upstreamModelId: 'synthetic-upstream', price: { free: true } }];
  const stored = side(full);
  const dropped = () => { throw new ProviderHostedError('synthetic: this build has no hosted template for fireworks'); };
  // The catalogue keeps the provider API, but the new build's installed templates no longer host it.
  assert.deepEqual(customModelsLosingProviderAccess(hosted, stored, side(full, dropped)).map((model) => model.publicModelId), ['synthetic-hosted']);
  // The new catalogue drops the provider API itself.
  assert.deepEqual(customModelsLosingProviderAccess(hosted, stored, side(withoutProvider(full, 'fireworks').authoring)).map((model) => model.publicModelId), ['synthetic-hosted']);
  // Nothing changes: nothing is listed.
  assert.deepEqual(customModelsLosingProviderAccess(hosted, stored, side(full)), []);
  // A model the stored catalogue already refused is no loss.
  assert.deepEqual(customModelsLosingProviderAccess(hosted, side(full, dropped), side(full, dropped)), []);
});

test('a custom router\'s provider limit narrows what a scoped key reaches through it, as serving applies it', async () => {
  const { full } = models();
  const tenant = TenantConfigurationSchema.parse(full.tenantConfiguration);
  const group = tenant.deploymentGroups.find((entry) => entry.deploymentIds.length >= 2)!;
  const deployments = (testAuthorityOver(full).authority.input as CompiledProviderConfiguration).deployments;
  const providerOf = (id: string) => deployments.find((deployment) => deployment.deploymentId === id)!.providerId;
  const [dropped, kept] = [providerOf(group.deploymentIds[0]!), providerOf(group.deploymentIds[1]!)];
  const newer = droppingHost(full, group.groupId, dropped);
  const router = (providers: string[]) => ({ aliases: { sourceEdits: {}, modelGroups: { team: {
    strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } }, providers,
    members: [{ sourceGroupIds: { [group.clientDialectId]: group.groupId } }], maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true } },
    addresses: { [group.clientDialectId]: { 'synthetic-team': { target: { modelGroupId: 'team' }, replaces: null } } } } }) as never;
  const scoped = async (allowedProviders: string[] | null) => readCatalogueKeyScopes(accessStore([{ keyId: 'key-0', allowedModels: ['synthetic-team'], allowedProviders }]));

  // Through a router limited to the provider the upgrade drops, a key confined to that provider loses the router.
  const lost = await verdictOf(full, newer, router([dropped]), await scoped([dropped]));
  assert.deepEqual(lost.scopedAccessLost!.map((entry) => entry.keyId), ['key-0']);
  // Through a router limited to the provider it keeps, a key confined to the dropped one never reached it, so
  // it loses nothing: counting every host behind the router would stop this upgrade for a loss that is not there.
  const never = await verdictOf(full, newer, router([kept]), await scoped([dropped]));
  assert.deepEqual([never.scopedAccessLost, never.verdict], [[], 'automatic']);
});
