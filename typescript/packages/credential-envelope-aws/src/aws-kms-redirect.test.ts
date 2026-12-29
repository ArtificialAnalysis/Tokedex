import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'vitest';
import { DataKeyNotAuthenticError, KeyWrapperError, withKekIdentity } from '@tokedex/credential-envelope';
import { AwsKmsKeyWrapper, isRetryable } from './aws-kms-key-wrapper.js';
import { AwsKmsKeyWrapper as PublicAwsKmsKeyWrapper, isRetryable as publicIsRetryable } from '@tokedex/credential-envelope-aws';

for (const status of [301, 302, 303, 307, 308]) for (const operation of ['GenerateDataKey', 'Decrypt', 'ReEncrypt']) {
  test(`KMS ${operation} HTTP ${status} fails without forwarding signed credentials or body to a same-origin target`, async () => {
    const requests: { path: string | undefined; method: string | undefined; authorization: string | undefined; token: string | undefined; target: string | undefined; body: string }[] = [];
    const server = createServer((request, response) => void (async () => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization,
        token: request.headers['x-amz-security-token'] as string | undefined, target: request.headers['x-amz-target'] as string | undefined, body });
      if (request.url === '/target') response.writeHead(200).end(JSON.stringify({
        KeyId: 'synthetic-kek', CiphertextBlob: 'AQID', Plaintext: Buffer.alloc(32).toString('base64'),
      }));
      else response.writeHead(status, { location: '/target' }).end('{}');
    })());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    try {
      const wrapper = new AwsKmsKeyWrapper({
        region: 'us-east-1', kekId: 'synthetic-kek', kekVersion: 1,
        endpoint: `http://127.0.0.1:${address.port}/kms`, maxAttempts: 1,
        credentials: { accessKeyId: 'SYNTHETIC_ACCESS_KEY', secretAccessKey: 'synthetic-signing-secret', sessionToken: 'synthetic-session-token' },
      });
      const context = withKekIdentity({ tenantId: 'synthetic-tenant' }, wrapper.kekId, wrapper.kekVersion);
      const pending = operation === 'GenerateDataKey' ? wrapper.generateDataKey({ tenantId: 'synthetic-tenant' })
        : operation === 'Decrypt' ? wrapper.unwrapDataKey(new Uint8Array([1, 2, 3]), context)
          : wrapper.rewrapDataKey(new Uint8Array([1, 2, 3]), context, { tenantId: 'synthetic-tenant' });
      const result: unknown = await pending.then(() => undefined, (error: unknown) => error);
      assert.deepEqual(requests.filter(({ path }) => path === '/target'), [], 'redirect target receives no request at all');
      assert.equal(requests.length, 1);
      const sent = requests[0]!;
      assert.equal(sent.method, 'POST');
      assert.match(sent.authorization ?? '', /^AWS4-HMAC-SHA256 Credential=SYNTHETIC_ACCESS_KEY\//u);
      assert.equal(sent.token, 'synthetic-session-token');
      assert.equal(sent.target, `TrentService.${operation}`);
      assert.match(sent.body, /synthetic-tenant/u);
      assert.ok(result instanceof KeyWrapperError);
      assert.equal(isRetryable(result), false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });
}

for (const type of ['InvalidCiphertextException', 'ThrottlingException']) for (const source of ['body', 'header']) {
  for (const operation of ['GenerateDataKey', 'Decrypt', 'ReEncrypt']) {
    test(`public KMS ${operation}: redirect ${source} ${type} cannot select authenticity or retry policy`, async () => {
      for (const status of [300, 302, 307, 308, 399, 400]) {
        let calls = 0;
        const wrapper = new PublicAwsKmsKeyWrapper({
          region: 'us-east-1', kekId: 'synthetic-kek', kekVersion: 1, maxAttempts: 3, baseBackoffMs: 0,
          credentials: { accessKeyId: 'SYNTHETIC_ACCESS_KEY', secretAccessKey: 'synthetic-signing-secret' },
          fetchImpl: async (_url, init) => {
            calls++;
            assert.equal(init?.redirect, 'manual');
            assert.equal(new Headers(init?.headers).get('x-amz-target'), `TrentService.${operation}`);
            return Response.json(source === 'body' ? { __type: type } : {}, {
              status, headers: { location: 'https://target.test/private', ...(source === 'header' ? { 'x-amzn-ErrorType': type } : {}) },
            });
          },
        });
        const context = withKekIdentity({ tenantId: 'synthetic-tenant' }, wrapper.kekId, wrapper.kekVersion);
        const pending = operation === 'GenerateDataKey' ? wrapper.generateDataKey({ tenantId: 'synthetic-tenant' })
          : operation === 'Decrypt' ? wrapper.unwrapDataKey(new Uint8Array([1, 2, 3]), context)
            : wrapper.rewrapDataKey(new Uint8Array([1, 2, 3]), context, { tenantId: 'synthetic-tenant' });
        await assert.rejects(pending, (error: unknown) => {
          const authentic = status === 400 && type === 'InvalidCiphertextException';
          assert.equal(error instanceof DataKeyNotAuthenticError, authentic);
          assert.equal(error instanceof KeyWrapperError, !authentic);
          assert.equal(publicIsRetryable(error), status === 400 && type === 'ThrottlingException');
          return true;
        });
        assert.equal(calls, status === 400 && type === 'ThrottlingException' ? 3 : 1);
      }
    });
  }
}
