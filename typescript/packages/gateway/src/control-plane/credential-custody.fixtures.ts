// Test custody for the control plane.
//
// A REAL envelope path with a DIFFERENT KEK — not a bypass. Every test that
// drives `PUT /control/keys/:name` or `keys set` still seals, still stores a
// `StoredEnvelope`, and still opens it through `openEnvelope`; the only thing
// this changes is where the KEK lives, from a `0600` file to a process-local
// `InMemoryKeyWrapper`. That distinction is the point: a stub that returned the
// plaintext unchanged would let the router regress to a plaintext write with
// every control-plane test still green.
//
// The file tier's own behaviour is covered where it belongs — `FileKeyWrapper`'s
// unit suite, and the end-to-end acceptance test that boots a real CLI child
// process with a real KEK file (`byok-file-kek-acceptance.test.ts`).
//
// WHY NOT `createCredentialCustody(process.env)` IN TESTS: it resolves the tier
// ladder, whose default is `file`, whose directory defaults to
// `<homedir()>/.tokedex/auth` — so a unit test would mint a KEK in the
// developer's real home directory, and two tests running concurrently would
// race over it.

import { InMemoryKeyWrapper, type StoredEnvelope } from '@tokedex/credential-envelope';
import { createCredentialCustody, type CredentialCustody } from './credential-custody.js';

/**
 * Custody backed by a fresh in-memory KEK.
 *
 * Fresh per call, deliberately: two suites sharing one KEK could pass an
 * envelope between themselves and hide a binding mistake.
 */
export function testCredentialCustody(): CredentialCustody {
  const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:control-plane' });
  return createCredentialCustody({}, { keyWrapper: () => wrapper });
}

/**
 * A structurally valid envelope that opens under no key: for listing, status
 * and removal tests, which never decrypt a credential.
 */
export function unopenedEnvelope(name: string): StoredEnvelope {
  return {
    schemaVersion: 1,
    ciphertext: 'Y3Q',
    nonce: 'bm9uY2U',
    algorithm: 'AES-256-GCM',
    wrappedDek: 'ZGVr',
    kekId: 'urn:tokedex:test-kek:unopened',
    kekVersion: 1,
    aad: { tenantId: 'local', credentialBindingId: name, providerSlot: 'gateway/env-binding', credentialVersion: 1, schemaVersion: 1 },
    createdAt: '2026-08-05T10:00:00.000Z',
    rewrappedAt: null,
  };
}
