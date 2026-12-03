import assert from 'node:assert/strict';
import { test } from 'vitest';
import { FidelityError } from '@tokedex/core/ir';
import { requestAuthorization, staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { providerFileIdentity, requireProviderFileAccount } from './provider-file-account.js';

test('the final signed Gemini request must still use the credential that owns the file', async () => {
  const origin = 'https://files.test';
  const url = `${origin}/v1beta/files`;
  let credential = 'synthetic-first-key';
  const authorize = staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => credential);
  const request = { method: 'GET', url, headers: {}, body: '' };
  const signal = new AbortController().signal;
  const signed = await requestAuthorization(authorize, origin).headers(request, signal);
  const account = await providerFileIdentity(url, signed);
  assert.ok(account);
  assert.ok(!account.includes(credential));
  const guarded = requestAuthorization(requireProviderFileAccount(authorize, account), origin);
  assert.deepEqual(await guarded.headers(request, signal), signed);
  credential = 'synthetic-replacement-key';
  await assert.rejects(guarded.headers(request, signal), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
});
