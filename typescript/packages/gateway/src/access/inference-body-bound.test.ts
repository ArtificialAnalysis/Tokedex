// `/v1` holds an access key's body to the request limit, a chunked upload
// included: with user management on, anyone who can sign in
// mints a key that reaches here, so the body must cost no more than the limit
// before the gateway refuses it. The proof is how much of the upload was pulled.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { MEMBER_USER, bearer, chunkedPost, accessHarness, personalOwner, signIn, accessModels } from './control-plane.fixtures.js';

const LIMIT = 12_000_000;
// `chunkedPost` produces 64 KiB at a time; the read stops at the first chunk past the limit.
const PULL_BOUND = LIMIT + 128 * 1024;

describe('/v1 with an access key: a chunked body is held to the request limit', () => {
  it('is refused past the limit, having pulled no more of it', async () => {
    const harness = await accessHarness();
    try {
      const member = await signIn(harness, MEMBER_USER);
      const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: member, body: JSON.stringify({ name: 'mine', allowedModels: null, owner: personalOwner(MEMBER_USER) }) });
      const { token } = (await minted.json()) as { token: string };
      assert.equal(minted.status, 201);
      const upload = chunkedPost(bearer(token), `{"model":"${accessModels().model}","messages":[{"role":"user","content":"`, LIMIT + 2 * 1024 * 1024);
      const response = await harness.request('/v1/chat/completions', upload.init);
      assert.equal(response.status, 413, await response.text());
      assert.ok(upload.pulled() <= PULL_BOUND, `pulled ${upload.pulled()} bytes`);
      assert.equal(harness.upstream.calls, 0);
    } finally {
      await harness.close();
    }
  });
});
