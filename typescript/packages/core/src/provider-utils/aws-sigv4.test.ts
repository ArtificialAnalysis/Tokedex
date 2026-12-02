import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'vitest';
import { signAwsRequest } from './aws-sigv4.js';

interface SuiteCase {
  readonly name: string;
  readonly region: string;
  readonly service: string;
  readonly signingTime: string;
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly sessionToken?: string;
  readonly authorization: string;
}

const SUITE = JSON.parse(readFileSync(new URL('../../../../../conformance/vectors/aws-sigv4/aws-suite.json', import.meta.url), 'utf8')) as {
  readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly cases: readonly SuiteCase[];
};

function sign(entry: SuiteCase, overrides: Partial<SuiteCase> = {}) {
  const input = { ...entry, ...overrides };
  return signAwsRequest({
    credentials: { ...SUITE.credentials, ...(input.sessionToken === undefined ? {} : { sessionToken: input.sessionToken }) },
    region: input.region, service: input.service, method: input.method, url: input.url, headers: input.headers, body: input.body,
    now: new Date(input.signingTime),
  });
}

describe('the shared SigV4 vectors', () => {

  for (const entry of SUITE.cases) {
    test(`reproduces ${entry.name}`, async () => {
      const { headers } = await sign(entry);
      assert.equal(headers['authorization'], entry.authorization);
      assert.equal(headers['x-amz-date'], new Date(entry.signingTime).toISOString().replace(/[:-]|\.\d{3}/gu, ''));
      assert.equal(headers['x-amz-security-token'], entry.sessionToken);
    });
  }
});

describe('signAwsRequest', () => {
  const [vanilla] = SUITE.cases;

  test('returns every header to send except host, and replaces a caller-supplied signature', async () => {
    const { headers } = await sign(vanilla!, { headers: { Host: 'other.invalid', Authorization: 'stale', 'X-Amz-Date': '19700101T000000Z' } });
    assert.equal(headers['authorization'], vanilla!.authorization);
    assert.deepEqual(Object.keys(headers).sort(), ['authorization', 'x-amz-date']);
  });


  test('a changed body, header, region or service changes the signature', async () => {
    const mantle = SUITE.cases.find((entry) => entry.service === 'bedrock-mantle')!;
    const baseline = (await sign(mantle)).signature;
    for (const change of [
      { body: `${mantle.body} ` },
      { headers: { ...mantle.headers, accept: 'application/json' } },
      { region: 'us-east-1' },
      { service: 'bedrock' },
      { sessionToken: 'EXAMPLEOTHERTOKEN' },
    ] satisfies Partial<SuiteCase>[]) {
      assert.notEqual((await sign(mantle, change)).signature, baseline, JSON.stringify(change));
    }
  });

});
