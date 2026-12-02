import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ProviderApiSchema, CompiledDeploymentSchema } from './schemas.js';
import { resolveTenantEndpoint, type SlotReference } from './tenant-slots.js';
import { TENANT_SLOT_CASES } from './tenant-slots.fixtures.js';
import { testCatalogue } from './catalogue-file.fixtures.js';

const slots = { resource: { kind: 'host-label' as const, pattern: '^[a-z]+$' } };
const origin = 'https://{resource}.fixture.invalid';
const api = { providerApiId: 'fixture-api', providerId: 'fixture', displayName: 'Fixture', origin, slots,
  adapterManifestRef: { adapterId: 'fixture.chat', adapterVersion: '1.0.0' } };

test('reviewed template schemas reject placement, ownership, pattern and header tampering', () => {
  assert.ok(ProviderApiSchema.safeParse(api).success);
  for (const input of [
    { ...api, origin: 'https://{unknown}.fixture.invalid' },
    { ...api, origin: 'https://{constructor}.fixture.invalid', slots: undefined },
    { ...api, origin: 'https://{resource}' },
    { ...api, origin: 'https://fixture.{resource}.invalid' },
    { ...api, origin: 'https://prefix-{resource}.fixture.invalid' },
    { ...api, origin: 'https://{resource}.fixture.invalid:443' },
    { ...api, origin: 'https://user@{resource}.fixture.invalid' },
    { ...api, origin: 'https://fixed.fixture.invalid/{resource}', slots },
    { ...api, origin: 'https://fixed.fixture.invalid/prefix-{resource}', slots: { resource: { kind: 'path-segment', pattern: '^.*$' } } },
    { ...api, origin: 'https://fixed.fixture.invalid?x={resource}', slots: { resource: { kind: 'path-segment', pattern: '^.*$' } } },
    { ...api, slots: { resource: { kind: 'host-label', pattern: '[a-z]+' } } },
    { ...api, slots: { resource: { kind: 'host-label', pattern: '^[$' } } },
    { ...api, slots: { ...slots, unused: { kind: 'path-segment', pattern: '^.*$' } } },
    ...['authorization', 'host', 'connection', 'content-type', 'x-api-key', 'ocp-apim-subscription-key', 'user-agent', 'x-forwarded-host', 'proxy-authorization', 'x-bad\r\nheader'].map((headerName) => ({
      ...api, slots: { ...slots, workspace: { kind: 'header', headerName, pattern: '^.*$' } },
    })),
  ]) assert.equal(ProviderApiSchema.safeParse(input).success, false, JSON.stringify(input));
});


test('resolver failures and invalid values reveal neither the value nor the resolver exception', () => {
  const refs = { resource: { kind: 'environment' as const, reference: 'FIXTURE_RESOURCE' } };
  assert.throws(() => resolveTenantEndpoint(origin, slots, refs, () => { throw new Error('private runtime detail'); }),
    (error: unknown) => (error as Error).message === 'Invalid tenant endpoint slot "resource"' && (error as Error).cause === undefined);
  assert.throws(() => resolveTenantEndpoint(origin, slots, refs, () => 'private.invalid/value'),
    (error: unknown) => !(error as Error).message.includes('private'));
});

test('literal origins gain no optional keys on schema parsing and preserve their seal', () => {
  const catalogue = testCatalogue();
  for (const deployment of catalogue.compiled.deployments) {
    const before = JSON.stringify(deployment);
    assert.equal(JSON.stringify(CompiledDeploymentSchema.parse(deployment)), before);
    assert.equal(Object.hasOwn(deployment, 'slots'), false);
    assert.equal(Object.hasOwn(deployment, 'slotResolverRefs'), false);
  }
});

test('the shared tenant slot cases render or refuse as the grammar states', () => {
  for (const entry of TENANT_SLOT_CASES) {
    const reads: string[] = [];
    const resolve = (reference: SlotReference) => { reads.push(reference.reference); return entry.environment[reference.reference]; };
    if ('refused' in entry.expected) {
      assert.throws(() => resolveTenantEndpoint(entry.origin, entry.slots, entry.slotResolverRefs, resolve), /Invalid/u, entry.name);
      continue;
    }
    const endpoint = resolveTenantEndpoint(entry.origin, entry.slots, entry.slotResolverRefs, resolve);
    assert.equal(endpoint.origin, entry.expected.origin, entry.name);
    assert.deepEqual(endpoint.headers, entry.expected.headers ?? {}, entry.name);
    // A slot repeated across the host and the path is read once and rendered alike.
    assert.deepEqual(reads.sort(), Object.values(entry.slotResolverRefs).map((ref) => ref.reference).sort(), entry.name);
  }
});
