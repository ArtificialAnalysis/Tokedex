import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { computeVerifier } from '../auth/credential-verifier.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';

const VK_1 = mintVirtualKey(undefined, ROOT_ENV).entry.keyId;
const VK_2 = mintVirtualKey(undefined, ROOT_ENV).entry.keyId;
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  setSealedKey,
  removeKey,
  assertStorableCredentialName,
  RESERVED_CREDENTIAL_NAME_PREFIX,
  listKeyNames,
  rotateMasterKeyVerifier,
  setObservabilityEnabled,
  status,
} from './operations.js';
import type { StoreState } from '../config/store-state.js';
import { isGatewayError } from '@tokedex/engine';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { unopenedEnvelope } from './credential-custody.fixtures.js';

function base(): StoreState {
  return {
    config: {

      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ROOT_ENV)},
      virtualKeys: [{ keyId: VK_1, verifier: computeVerifier('token-1', ROOT_ENV), allowedModels: ['fast'] }],
    },
    sealedKeys: { OPENAI_API_KEY: unopenedEnvelope('OPENAI_API_KEY') },
  };
}

function expectGatewayError(fn: () => unknown, status: number, message?: string): void {
  try {
    fn();
    assert.fail(message ?? 'expected a GatewayError to be thrown');
  } catch (err) {
    assert.ok(isGatewayError(err), 'thrown value is a GatewayError');
    assert.equal(err.status, status, message);
  }
}

describe('control-plane operations: keys', () => {
  it('lists key NAMES only, never values', () => {
    assert.deepEqual(listKeyNames(base()), ['OPENAI_API_KEY']);
  });


  it('rejects removing a key that does not exist (404)', () => {
    expectGatewayError(() => removeKey(base(), 'NOPE'), 404);
  });
});

// ── TOKEDEX_* IS RESERVED ────────────────────────────────────────
//
// Provider credential writes must not name gateway configuration variables.
// The serving boundary also refuses reserved names; these tests exercise the
// pure write guard shared by the API and CLI.
describe('control-plane operations: TOKEDEX_* credential names are reserved', () => {
  const RESERVED = 'TOKEDEX_VERIFIER_ROOT';


  it('refuses any TOKEDEX_ name as a 400, naming the variable and the way out', () => {
    for (const name of [RESERVED, 'TOKEDEX_MASTER_KEY', `${RESERVED_CREDENTIAL_NAME_PREFIX}ANYTHING`]) {
      expectGatewayError(() => assertStorableCredentialName(name), 400, name);
    }
    try {
      assertStorableCredentialName(RESERVED);
      assert.fail('expected a rejection');
    } catch (err) {
      const message = (err as Error).message;
      assert.match(message, /reserved/);
      assert.match(message, new RegExp(RESERVED), 'the message must name the binding the operator tried to set');
      assert.match(message, /process environment/, 'and where to set it instead');
    }
  });

  it('refuses a reserved row in the sealed write path', () => {
    expectGatewayError(
      () => setSealedKey(base(), RESERVED, { schemaVersion: 1 } as never, 1),
      400,
      'the sealed setter'
    );
  });
});

describe('control-plane operations: setObservabilityEnabled', () => {
  it('sets server.observability.enabled without mutating the input state', () => {
    const before = base();
    const next = setObservabilityEnabled(before, true);
    assert.equal(next.config.server.observability?.enabled, true);
    // Referentially transparent: input untouched, new object returned.
    assert.equal(before.config.server.observability, undefined);
    assert.notEqual(next, before);
    assert.notEqual(next.config.server, before.config.server);
  });

  it('writes an explicit false (records the operator choice, does not delete)', () => {
    const on = setObservabilityEnabled(base(), true);
    const off = setObservabilityEnabled(on, false);
    assert.equal(off.config.server.observability?.enabled, false);
  });

  it('preserves the rest of server config (port, masterKeyVerifier)', () => {
    const next = setObservabilityEnabled(base(), true);
    assert.equal(next.config.server.port, 4000);
    assert.equal(next.config.server.masterKeyVerifier, computeMasterKeyVerifier('master-secret', ROOT_ENV));
  });

});

// The acceptance property is a NEGATIVE one — a rotate must not
// disturb anything else in the store — so these assert what did NOT move at
// least as hard as what did. Reference identity is the strongest available
// statement of that: `sealedKeys` coming back as the SAME object cannot have
// been re-sealed, re-ordered or re-serialized under a different custody.
describe('control-plane operations: rotateMasterKeyVerifier', () => {
  it('replaces server.masterKeyVerifier without mutating the input state', () => {
    const before = base();
    const next = rotateMasterKeyVerifier(before, computeMasterKeyVerifier('new-master', ROOT_ENV));

    assert.equal(next.config.server.masterKeyVerifier, computeMasterKeyVerifier('new-master', ROOT_ENV));
    assert.equal(before.config.server.masterKeyVerifier, computeMasterKeyVerifier('master-secret', ROOT_ENV), 'input untouched');
    assert.notEqual(next, before);
    assert.notEqual(next.config.server, before.config.server);
  });

  it('touches ONLY server.masterKeyVerifier — every other field is deep-equal', () => {
    const before = base();
    const next = rotateMasterKeyVerifier(before, computeMasterKeyVerifier('new-master', ROOT_ENV));

    // Strip the one field that is meant to move; everything else must match.
    const strip = (s: StoreState): unknown =>
      JSON.parse(JSON.stringify({ ...s, config: { ...s.config, server: { ...s.config.server, masterKeyVerifier: undefined } } }));
    assert.deepEqual(strip(next), strip(before));
    assert.equal(next.config.server.port, 4000, 'the port rides through');
  });

  it('carries credential state through BY REFERENCE — nothing is re-sealed or re-versioned', () => {
    const before: StoreState = {
      ...base(),
      // Shape-faithful but inert: this test is about IDENTITY, not cryptography,
      // and a real seal would say nothing extra about whether the object moved.
      sealedKeys: {
        OPENAI_API_KEY: {
          schemaVersion: 1,
          ciphertext: 'Y3Q',
          nonce: 'bm9uY2U',
          algorithm: 'AES-256-GCM',
          wrappedDek: 'ZGVr',
          kekId: 'kek_test',
          kekVersion: 1,
          aad: { tenantId: 'local', credentialBindingId: 'OPENAI_API_KEY', providerSlot: 'openai/api-key', credentialVersion: 3, schemaVersion: 1 },
          createdAt: '2026-08-05T10:00:00.000Z',
          rewrappedAt: null,
        },
      },
      credentialVersions: { OPENAI_API_KEY: 3 },
    };
    const next = rotateMasterKeyVerifier(before, computeMasterKeyVerifier('new-master', ROOT_ENV));

    assert.equal(next.sealedKeys, before.sealedKeys);
    assert.equal(next.credentialVersions, before.credentialVersions);
    assert.equal(next.config.virtualKeys, before.config.virtualKeys);
  });

  it('is a total function — no guard, because replacing a verifier is always valid', () => {
    assert.doesNotThrow(() => rotateMasterKeyVerifier(base(), computeMasterKeyVerifier('anything', ROOT_ENV)));
  });
});

describe('control-plane operations: status', () => {
  it('summarizes the running configuration without leaking secret values', () => {
    const s = status(base());
    assert.deepEqual(s.keyNames, ['OPENAI_API_KEY']);
    assert.deepEqual(s.deploymentGroups, []);
    assert.deepEqual(s.modelGroups, []);
    const serialized = JSON.stringify(s);
    assert.ok(!serialized.includes('sk-test'), 'status never includes secret values');
  });
});

// The control status endpoint describes the authority actually authored for the gateway.
it('status reports authored DeploymentGroups and ModelGroups without credential values', () => {
  const authoring = defaultTestAuthority().authoring;
  const tenant = narrowTenantConfiguration(authoring.tenantConfiguration);
  const value = status({ ...base(), compiledAuthoring: authoring });
  assert.ok(tenant.deploymentGroups.length > 0);
  assert.equal(value.deploymentGroups.length, tenant.deploymentGroups.length);
  const first = tenant.deploymentGroups[0]!;
  assert.deepEqual(value.deploymentGroups[0], {
    groupId: first.groupId, clientDialectId: first.clientDialectId, publicModelId: first.publicModelId,
    enabled: first.enabled, listed: first.discovery.listed,
  });
  assert.deepEqual(value.modelGroups, (tenant.modelGroups ?? []).map((group) => ({
    modelGroupId: group.modelGroupId, publicModelId: group.publicModelId,
  })));
  assert.ok(!JSON.stringify(value).includes('sk-test'));
});
