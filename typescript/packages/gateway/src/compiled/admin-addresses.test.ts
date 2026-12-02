import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { memberOnlyGroupId, sealArtifact, type DeploymentGroup } from '@tokedex/provider-configuration';
import type { AdminIntentError } from './admin-configuration.js';
import {
  AdminAddressReferenceError,
  AdminReferencedGroupError,
  AdminReservedAddressError,
  AdminSourceReferenceError,
  adminAddressTable,
  createAdminConfiguration,
  emptyAdminIntent,
  publicationBindingDigest,
  publicationInputsDigest,
  verifyAdminPublication,
  type AdminAddressEntry,
  type AdminIntent,
} from './admin-configuration.js';
import { compileStoredAuthoring, type CompiledGatewayAuthoring } from './authoring.js';
import { withXaiFileRoute, XAI_CHAT_GROUP, XAI_FILE_GROUP, XAI_FILE_ROUTE } from '../../../provider-configuration/src/capability-routes.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { initializeAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from './installed-authority.fixtures.js';
import { compactAdminAuthoring } from './admin-authoring.fixtures.js';

const ANTHROPIC_MESSAGES = 'anthropic-fixture-anthropic-fallback-target-messages';
const TARGET_MESSAGES = 'anthropic-fixture-openai-responses-namespace-messages';
const TARGET_CHAT = 'openai-fixture-openai-responses-namespace-chat';
const OTHER_CHAT = 'openai-fixture-openai-responses-native-chat';
const ANTHROPIC_MODEL = 'fixture/fixture-anthropic-fallback-target';

function addressAuthoring(): CompiledGatewayAuthoring {
  return compactAdminAuthoring([
    ANTHROPIC_MESSAGES, 'openai-chat-fixture-anthropic-fallback-target', 'openai-responses-fixture-anthropic-fallback-target',
    TARGET_MESSAGES, TARGET_CHAT, 'openai-fixture-openai-responses-namespace-responses',
    OTHER_CHAT, 'openai-fixture-openai-chat-none-tools-chat',
  ]);
}

/** The installed catalogue with its tenant Groups rewritten and resealed. */
function withGroups(installed: CompiledGatewayAuthoring, edit: (groups: DeploymentGroup[]) => DeploymentGroup[]): CompiledGatewayAuthoring {
  const { revision: _revision, contentDigest: _digest, ...tenant } = installed.tenantConfiguration as Record<string, unknown> & { deploymentGroups: DeploymentGroup[] };
  return { ...installed, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups: edit(tenant.deploymentGroups) } as never) };
}

function intent(clientDialectId: string, entries: Record<string, AdminAddressEntry>): AdminIntent {
  return { sourceEdits: {}, addresses: { [clientDialectId]: entries } };
}

describe('admin address table', () => {
  it('re-points a reviewed id to another Group, which keeps the compiled Group id with the address', () => {
    const installed = structuredClone(defaultTestAuthority().authoring) as CompiledGatewayAuthoring;
    const created = createAdminConfiguration(installed, intent('anthropic.messages', {
      [ANTHROPIC_MODEL]: { target: { sourceGroupId: TARGET_MESSAGES }, replaces: ANTHROPIC_MESSAGES },
    }));
    const groups = created.compiled.deploymentGroups;
    const atAnthropic = groups.filter((group) => group.clientDialectId === 'anthropic.messages' && group.publicModelId === ANTHROPIC_MODEL);
    assert.equal(atAnthropic.length, 1, 'the address is served once');
    assert.equal(atAnthropic[0]!.groupId, ANTHROPIC_MESSAGES, 'logs and observability keep following the address');
    const target = groups.find((group) => group.groupId === TARGET_MESSAGES)!;
    assert.deepEqual(atAnthropic[0]!.deploymentIds, target.deploymentIds, 'the address now reaches the Group it points at');
    assert.equal(target.publicModelId, 'fixture/fixture-openai-responses-namespace', 'the target keeps its own address');
    const anthropicElsewhere = groups.filter((group) => group.publicModelId === ANTHROPIC_MODEL).map((group) => group.clientDialectId).sort();
    assert.deepEqual(anthropicElsewhere, ['anthropic.messages', 'openai.chat-completions', 'openai.responses']);
    const { rows } = adminAddressTable(installed, created.adminConfiguration.aliases);
    assert.deepEqual(rows.find((row) => row.clientDialectId === 'anthropic.messages' && row.address === ANTHROPIC_MODEL), {
      clientDialectId: 'anthropic.messages', address: ANTHROPIC_MODEL, groupId: ANTHROPIC_MESSAGES, reviewedHolder: ANTHROPIC_MESSAGES,
      sourceGroupId: TARGET_MESSAGES, origin: 'repointed',
    });
    assert.equal(rows.some((row) => row.sourceGroupId === ANTHROPIC_MESSAGES), false, 'the displaced Group has no address on Messages');
  });



  it('drops an entry that restates a reviewed address, but keeps a listing override', () => {
    const installed = addressAuthoring();
    const noop = createAdminConfiguration(installed, intent('openai.chat-completions', {
      'fixture/fixture-openai-responses-namespace': { target: { sourceGroupId: TARGET_CHAT }, replaces: TARGET_CHAT },
    }));
    const empty = createAdminConfiguration(installed);
    assert.deepEqual(noop.adminConfiguration.aliases, emptyAdminIntent());
    assert.equal(noop.adminConfiguration.publication.inputsDigest, empty.adminConfiguration.publication.inputsDigest);

    const hidden = createAdminConfiguration(installed, intent('openai.chat-completions', {
      'fixture/fixture-openai-responses-namespace': { target: { sourceGroupId: TARGET_CHAT }, replaces: TARGET_CHAT, listed: false },
    }));
    const target = hidden.compiled.deploymentGroups.filter((group) => group.publicModelId === 'fixture/fixture-openai-responses-namespace');
    assert.deepEqual(target.map((group) => [group.clientDialectId, group.discovery.listed]).sort(), [
      ['anthropic.messages', true], ['openai.chat-completions', false], ['openai.responses', true],
    ]);
  });


  it('disables entries the installed catalogue does not support, naming why', () => {
    const installed = addressAuthoring();
    const cases: Array<[AdminIntent, new (...args: never[]) => AdminIntentError, RegExp]> = [
      [intent('openai.chat-completions', { 'fixture/fixture-openai-chat-none-tools': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }), AdminAddressReferenceError,
        /address "fixture\/fixture-openai-chat-none-tools" on openai\.chat-completions is held by reviewed Group "openai-fixture-openai-chat-none-tools-chat", but its entry says it replaces no reviewed Group/],
      [intent('openai.chat-completions', { 'fixture/fixture-openai-chat-none-tools': { target: { sourceGroupId: TARGET_CHAT }, replaces: OTHER_CHAT } }), AdminAddressReferenceError,
        /replaces Group "openai-fixture-openai-responses-native-chat"/],
      [intent('openai.chat-completions', { 'house-model': { target: { sourceGroupId: TARGET_MESSAGES }, replaces: null } }), AdminSourceReferenceError,
        /reviewed source Group "anthropic-fixture-openai-responses-namespace-messages" for address "house-model" on openai\.chat-completions/],
      [intent('openai.chat-completions', { 'aa/house': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }), AdminReservedAddressError,
        /"aa\/house" starts with "aa\/"/],
      [intent('openai.chat-completions', { 'AA/house': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }), AdminReservedAddressError,
        /"AA\/house" starts with "aa\/", ignoring case/],
      [intent('openai.chat-completions', { 'Aa/house': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }), AdminReservedAddressError,
        /"Aa\/house" starts with "aa\/", ignoring case/],
      [intent('openai.chat-completions', { 'ａａ/house': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }), AdminReservedAddressError,
        /"ａａ\/house" starts with "aa\/"/],
      [{ sourceEdits: { 'retired-group': { enabled: false } }, addresses: {} }, AdminSourceReferenceError, /"retired-group"/],
    ];
    for (const [candidate, _kind, message] of cases) {
      const created = createAdminConfiguration(installed, candidate);
      const table = adminAddressTable(installed, candidate);
      assert.ok(table.problems.some((problem) => message.test(problem.message)));
      assert.deepEqual(created.adminConfiguration.aliases, candidate, 'saved unsupported intent is retained');
      for (const [dialect, entries] of Object.entries(candidate.addresses)) {
        for (const address of Object.keys(entries)) assert.equal(created.compiled.deploymentGroups.some((group) =>
          group.clientDialectId === dialect && group.publicModelId === address && group.addressable !== false), false, 'broken override has no reviewed fallback');
      }
    }
  });

  it('refuses to load a saved address in the reserved namespace, naming it', () => {
    const installed = addressAuthoring();
    const saved = createAdminConfiguration(installed, intent('openai.chat-completions', { house: { target: { sourceGroupId: TARGET_CHAT }, replaces: null } }));
    // A store saved before the namespace was compared ignoring case.
    const aliases = intent('openai.chat-completions', { 'AA/house': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } });
    const { publication } = saved.adminConfiguration;
    const inputsDigest = publicationInputsDigest(installed, aliases);
    const bindingDigest = publicationBindingDigest({
      baselineDigest: publication.baselineDigest, inputsDigest, outputDigest: publication.outputDigest,
      aliases,
    });
    const stored = { ...saved.adminConfiguration, aliases, publication: { ...publication, inputsDigest, bindingDigest } };
    assert.throws(
      () => verifyAdminPublication(stored, saved.compiledAuthoring, installed),
      /same reviewed inputs produced a different generated output/,
    );
  });

  it('never moves an address when the installed catalogue changes under a saved entry', () => {
    const installed = addressAuthoring();
    const repointed = intent('anthropic.messages', { [ANTHROPIC_MODEL]: { target: { sourceGroupId: TARGET_MESSAGES }, replaces: ANTHROPIC_MESSAGES } });
    const added = intent('openai.chat-completions', { 'house-model': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } });
    const renamedHolder = withGroups(installed, (groups) => groups.map((group) => group.groupId === ANTHROPIC_MESSAGES ? { ...group, groupId: 'anthropic-fixture-anthropic-renamed-messages' } : group));
    const takenAddress = withGroups(installed, (groups) => groups.map((group) => group.groupId === OTHER_CHAT ? { ...group, publicModelId: 'house-model' } : group));
    const droppedTarget = withGroups(installed, (groups) => groups.filter((group) => group.groupId !== TARGET_CHAT));
    for (const [catalogue, candidate, message] of [
      [renamedHolder, repointed, /on anthropic\.messages is held by reviewed Group "anthropic-fixture-anthropic-renamed-messages", but its entry says it replaces Group "anthropic-fixture-anthropic-fallback-target-messages"/],
      [takenAddress, added, /"house-model" on openai\.chat-completions is held by reviewed Group "openai-fixture-openai-responses-native-chat"/],
      [droppedTarget, added, /reviewed source Group "openai-fixture-openai-responses-namespace-chat" for address "house-model"/],
    ] as const) {
      const created = createAdminConfiguration(catalogue, candidate);
      const table = adminAddressTable(catalogue, candidate);
      assert.match(table.problems[0]!.message, message);
      for (const [dialect, entries] of Object.entries(candidate.addresses)) for (const address of Object.keys(entries))
        assert.equal(created.compiled.deploymentGroups.some((group) => group.clientDialectId === dialect && group.publicModelId === address && group.addressable !== false), false);
      assert.equal(table.problems.length, 1, 'the view reports it instead of throwing');
    }
  });

  it('never double-claims an address while adding, repointing, releasing and restoring entries', () => {
    const installed = addressAuthoring();
    const addresses: Record<string, Record<string, AdminAddressEntry>> = {};
    const edits: readonly [string, string, AdminAddressEntry | null][] = [
      ['openai.chat-completions', 'house-a', { target: { sourceGroupId: TARGET_CHAT }, replaces: null }],
      ['anthropic.messages', 'house-a', { target: { sourceGroupId: TARGET_MESSAGES }, replaces: null }],
      ['openai.chat-completions', 'house-a', { target: { sourceGroupId: OTHER_CHAT }, replaces: null }],
      ['anthropic.messages', ANTHROPIC_MODEL, { target: { sourceGroupId: TARGET_MESSAGES }, replaces: ANTHROPIC_MESSAGES }],
      ['openai.chat-completions', 'fixture/fixture-openai-responses-namespace', { target: null, replaces: TARGET_CHAT }],
      ['anthropic.messages', ANTHROPIC_MODEL, { target: null, replaces: ANTHROPIC_MESSAGES }],
      ['openai.chat-completions', 'fixture/fixture-openai-responses-namespace', { target: { sourceGroupId: OTHER_CHAT }, replaces: TARGET_CHAT }],
      ['openai.chat-completions', 'house-a', null],
    ];
    for (const [clientDialectId, address, entry] of edits) {
      if (entry === null) delete addresses[clientDialectId]![address];
      else addresses[clientDialectId] = { ...addresses[clientDialectId], [address]: entry };
      const compiled = createAdminConfiguration(installed, { sourceEdits: {}, addresses }).compiled.deploymentGroups;
      const addressable = compiled.filter((group) => group.addressable !== false);
      const claimed = addressable.map((group) => `${group.clientDialectId}\0${group.publicModelId}`);
      assert.equal(new Set(claimed).size, claimed.length);
      assert.equal(new Set(compiled.map((group) => group.groupId)).size, compiled.length);
      assert.equal(addressable.filter((group) => group.clientDialectId === clientDialectId && group.publicModelId === address).length, entry === null || entry.target === null ? 0 : 1);
    }
  });

  it('fails closed when a reviewed Group id collides with a derived address Group id', () => {
    const installed = addressAuthoring();
    const add = intent('openai.chat-completions', { 'house-model': { target: { sourceGroupId: TARGET_CHAT }, replaces: null } });
    const derived = createAdminConfiguration(installed, add).compiled.deploymentGroups.find((group) => group.publicModelId === 'house-model')!.groupId;
    const colliding = withGroups(installed, (groups) => groups.map((group) => group.groupId === OTHER_CHAT ? { ...group, groupId: derived } : group));
    assert.throws(() => createAdminConfiguration(colliding, add), /Duplicate Deployment Group/);
  });

  it('keeps a fallback reaching its target when the target\'s own address is released or re-pointed', () => {
    const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';
    const BACKUP = 'openai-fixture-openai-chat-none-tools-chat-backup';
    const installed = withGroups(addressAuthoring(), (groups) => {
      const primary = groups.find((group) => group.groupId === PRIMARY_CHAT)!;
      return [
        ...groups.map((group) => group.groupId === PRIMARY_CHAT
          ? { ...group, routing: { ...group.routing, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [BACKUP] }], maxRequestNativeAttempts: 2 } }
          : group),
        { ...primary, groupId: BACKUP, publicModelId: 'fixture-openai-chat-none-tools-backup' },
      ];
    });
    const reviewed = createAdminConfiguration(installed).compiled.deploymentGroups.find((group) => group.groupId === BACKUP)!;
    for (const target of [null, { sourceGroupId: TARGET_CHAT }]) {
      const created = createAdminConfiguration(installed, intent('openai.chat-completions', { 'fixture-openai-chat-none-tools-backup': { target, replaces: BACKUP } }));
      const primary = created.compiled.deploymentGroups.find((group) => group.groupId === PRIMARY_CHAT)!;
      assert.deepEqual(primary.routing.fallbackRules[0]!.fallbackGroupIds, [memberOnlyGroupId(BACKUP)]);
      const instance = created.compiled.deploymentGroups.find((group) => group.groupId === memberOnlyGroupId(BACKUP))!;
      assert.deepEqual([instance.addressable, instance.deploymentIds], [false, reviewed.deploymentIds], 'the fallback still reaches the model it was reviewed against');
    }
    assert.throws(
      () => createAdminConfiguration(installed, { sourceEdits: { [BACKUP]: { enabled: false } }, addresses: {} }),
      (error: unknown) => error instanceof AdminReferencedGroupError &&
        /Group "openai-fixture-openai-chat-none-tools-chat-backup" cannot be disabled while the fallback of Group "openai-fixture-openai-chat-none-tools-chat" uses it/.test(error.message),
    );
  });

  it('serves a reviewed Group without an address under its own id while a capability route names it', () => {
    // The test catalogue's xAI model, with production's file route added.
    const installed = withGroups(defaultTestAuthority().authoring, withXaiFileRoute);
    const derived = createAdminConfiguration(installed).compiled;
    // The reviewed catalogue derives to itself, the route's target in its reviewed place.
    assert.equal(derived.contentDigest, compileStoredAuthoring(installed).contentDigest);
    assert.deepEqual(derived.deploymentGroups.find((group) => group.groupId === XAI_CHAT_GROUP)?.routing.capabilityRoutes, [XAI_FILE_ROUTE]);
    assert.equal(derived.deploymentGroups.find((group) => group.groupId === XAI_FILE_GROUP)?.addressable, false);
    // It holds no address, so the Chat Group keeps the one they share.
    const { rows } = adminAddressTable(installed, emptyAdminIntent());
    assert.equal(rows.find((row) => row.clientDialectId === 'openai.chat-completions' && row.address === 'fixture/fixture-xai-chat')?.sourceGroupId, XAI_CHAT_GROUP);
    assert.equal(rows.some((row) => row.sourceGroupId === XAI_FILE_GROUP), false);
    // Releasing the address that routes to it releases it too.
    const released = createAdminConfiguration(installed, intent('openai.chat-completions', { 'fixture/fixture-xai-chat': { target: null, replaces: XAI_CHAT_GROUP } })).compiled;
    assert.equal(released.deploymentGroups.some((group) => group.groupId === XAI_FILE_GROUP || group.groupId === memberOnlyGroupId(XAI_FILE_GROUP)), false);
  });



  it('previews a fallback target as serving only while the Group that falls back to it is served', () => {
    const O3_CHAT = 'openai-fixture-openai-responses-namespace-chat';
    const BACKUP = 'openai-fixture-openai-responses-namespace-chat-backup';
    const authoring = withGroups(addressAuthoring(), (groups) => {
      const o3 = groups.find((group) => group.groupId === O3_CHAT)!;
      return [
        ...groups.map((group) => group.groupId === O3_CHAT
          ? { ...group, routing: { ...group.routing, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [BACKUP] }], maxRequestNativeAttempts: 2 } }
          : group),
        { ...o3, groupId: BACKUP, publicModelId: 'fixture-backup' },
      ];
    });
    // Admission is the gateway's; this checks only what the preview derives.
    const installed: AdminInstalledAuthority = { authoring, admit: () => ({}) as never };
    const manager = createAdminAddressManager(installed);
    const state = initializeAdminState({ config: {  server: { port: 0 } }, keys: {} } as never, installed);
    const releaseBackup = [{ clientDialectId: 'openai.chat-completions', address: 'fixture-backup', entry: { target: null, replaces: BACKUP } }];
    assert.deepEqual(manager.previewAddresses(state, releaseBackup).memberOnly,
      [{ groupId: BACKUP, clientDialectId: 'openai.chat-completions', usedBy: ['the fallback of "fixture/fixture-openai-responses-namespace" on openai.chat-completions'] }]);
    const movedToAddedId = [...releaseBackup, { clientDialectId: 'openai.chat-completions', address: 'my-backup', entry: { target: { sourceGroupId: BACKUP }, replaces: null } }];
    const moved = manager.previewAddresses(state, movedToAddedId);
    assert.deepEqual([moved.memberOnly, moved.unaddressed.includes(BACKUP)], [[], false], 'served at an id wins over the fallback that also reaches it');
    assert.deepEqual(manager.view(manager.editAddresses(state, movedToAddedId)).serving, moved, 'the saved view agrees');
    const o3Off = manager.editSource(state, O3_CHAT, { enabled: false });
    const offPreview = manager.previewAddresses(o3Off, releaseBackup);
    assert.deepEqual(offPreview.memberOnly, [], 'a disabled Group falls back to nothing');
    assert.ok(offPreview.unaddressed.includes(BACKUP));
  });

});
