import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

// ONE env for the verbs: the seeded virtual key is minted under it, and the
// store's master-key verifier is computed under it, so both name one root.
const ENV = testEnv();

import { dispatchVerb, setProviderCredential } from './cli-verbs.js';
import { testCredentialCustody, unopenedEnvelope } from './credential-custody.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { isGatewayError } from '@tokedex/engine';
import { testEnv } from '../test-env.fixtures.js';

function base(): StoreState {
  return {
    config: {

      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ENV)},
    },
  };
}

describe('CLI verbs: keys', () => {
  // ── TOKEDEX_* IS RESERVED ──────────────────────────────────────
  it('keys set REFUSES a reserved TOKEDEX_* binding, before custody is asked to seal', async () => {
    // The same closed name space as `PUT /control/keys/:name`, closed at the
    // other write path: a stored `TOKEDEX_VERIFIER_ROOT` is layered over the
    // process env by the controller, so it would reconfigure the gateway's own
    // authentication through the credential API.
    const custody = testCredentialCustody();
    let sealCalls = 0;
    const spy = { ...custody, seal: (...args: Parameters<typeof custody.seal>) => { sealCalls += 1; return custody.seal(...args); } };
    try {
      await setProviderCredential(base(), 'TOKEDEX_VERIFIER_ROOT', 'b'.repeat(64), spy);
      assert.fail('expected a rejection');
    } catch (err) {
      assert.ok(isGatewayError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /reserved/);
      assert.match(err.message, /TOKEDEX_VERIFIER_ROOT/);
    }
    assert.equal(sealCalls, 0, 'custody was asked to seal a credential the verb had already decided to refuse');
  });

  it('keys set stores a SEALED ENVELOPE, never the raw value', async () => {
    // This used to assert `nextState.keys['ANTHROPIC_API_KEY'] === 'sk-ant'` —
    // i.e. that the CLI handed the caller a state holding a raw provider key,
    // which was then written straight to `~/.tokedex/config.json`.
    const custody = testCredentialCustody();
    const result = await setProviderCredential(base(), 'ANTHROPIC_API_KEY', 'sk-ant', custody);
    assert.ok(result.nextState !== undefined);

    // ABSENCE over the WHOLE next state — including the result the CLI prints.
    assert.equal(JSON.stringify(result.nextState).includes('sk-ant'), false, 'the raw credential is in the state the CLI would persist');
    assert.deepEqual(result.data, { binding: { name: 'ANTHROPIC_API_KEY', set: true } }, 'the result carries only the public binding');

    // PRESENCE, paired: a real envelope over exactly that credential.
    const envelope = result.nextState.sealedKeys?.['ANTHROPIC_API_KEY'];
    assert.ok(envelope !== undefined, 'no envelope was produced');
    assert.equal(Buffer.from(envelope.ciphertext, 'base64').length, 'sk-ant'.length + 16);
    assert.deepEqual(custody.resolve(result.nextState), { ANTHROPIC_API_KEY: 'sk-ant' });
  });

  it('keys set carries a write guard that REFUSES publishing over a concurrently advanced binding', async () => {
    // The version sealed into the envelope's AAD was minted from the state this
    // verb was dispatched over. A whole-state store write built on that snapshot
    // would silently revert anything committed in between — and for the same
    // binding, would land a SECOND envelope under the SAME version, handing the
    // retired one a live AAD again. The guard is the caller's compare-and-swap.
    const result = await setProviderCredential(base(), 'ANTHROPIC_API_KEY', 'sk-ant', testCredentialCustody());
    assert.ok(result.nextState !== undefined && result.writeGuard !== undefined);

    // Against the durable state this verb read: the minted version is still the
    // successor, so the write may proceed.
    result.writeGuard(base());
    // A fresh install's first write publishes over no file at all.
    assert.equal(result.nextState.credentialVersions?.['ANTHROPIC_API_KEY'], 1);
    result.writeGuard(undefined);

    // Against a durable state a concurrent writer has advanced: refused.
    assert.throws(
      () => result.writeGuard?.({ ...base(), credentialVersions: { ANTHROPIC_API_KEY: 1 } }),
      (err: unknown) => isGatewayError(err) && /written concurrently/.test(err.message) && !err.message.includes('sk-ant')
    );
  });

  it('keys set refuses an absent store, an empty name or an empty value before sealing', async () => {
    const custody = testCredentialCustody();
    let sealCalls = 0;
    const spy = { ...custody, seal: (...args: Parameters<typeof custody.seal>) => { sealCalls += 1; return custody.seal(...args); } };
    const state = base();
    const before = structuredClone(state);
    for (const [current, name, value] of [[undefined, 'ANTHROPIC_API_KEY', 'synthetic-provider-secret'], [state, '', 'synthetic-provider-secret'], [state, 'ANTHROPIC_API_KEY', '']] as const) {
      await assert.rejects(setProviderCredential(current, name, value, spy), (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.equal(error.message.includes('synthetic-provider-secret'), false);
        return true;
      });
    }
    assert.equal(sealCalls, 0);
    assert.deepEqual(state, before);
  });

  it('keys set refuses a whitespace-bearing JSON object for an ordinary binding before sealing', async () => {
    const custody = testCredentialCustody();
    let sealCalls = 0;
    const spy = { ...custody, seal: (...args: Parameters<typeof custody.seal>) => { sealCalls += 1; return custody.seal(...args); } };
    const state = base();
    // Syntactically what a service-account key looks like, but OPENAI_API_KEY is an ordinary bearer binding.
    const json = JSON.stringify({ type: 'service_account', private_key: 'synthetic private key material with spaces' });
    await assert.rejects(setProviderCredential(state, 'OPENAI_API_KEY', json, spy), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.match(error.message, /not a JSON credential binding/u);
      assert.equal(error.message.includes('synthetic private key'), false);
      return true;
    });
    assert.equal(sealCalls, 0);
    assert.equal(state.sealedKeys, undefined);
  });

  it('keys set is not an argument-vector verb, so a credential never travels in one', async () => {
    await assert.rejects(dispatchVerb(base(), ['keys', 'set', '--name', 'ANTHROPIC_API_KEY', '--value', 'synthetic-provider-secret']),
      (error: unknown) => isGatewayError(error) && error.message === 'unknown command "keys set"');
  });

  it('keys list does not print secret values', async () => {
    const result = await dispatchVerb({ ...base(), sealedKeys: { OPENAI_API_KEY: unopenedEnvelope('OPENAI_API_KEY') } }, ['keys', 'list']);
    assert.equal(result.nextState, undefined);
    assert.deepEqual(result.data, { bindings: [{ name: 'OPENAI_API_KEY' }] });
  });


});

describe('CLI verbs: error handling', () => {

  it('throws when a verb runs with no existing store', async () => {
    try {
      await dispatchVerb(undefined, ['keys', 'list']);
      assert.fail('expected throw');
    } catch (err) {
      assert.ok(isGatewayError(err));
    }
  });
});
