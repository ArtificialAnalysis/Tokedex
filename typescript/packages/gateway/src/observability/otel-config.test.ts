import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { consoleOtelIngestHeadersFromEnv, parseOtelHeaders } from './otel-config.js';

describe('OTEL configuration', () => {

  it('decodes escaped OTEL headers and preserves equals signs in their values', () => {
    assert.deepEqual(parseOtelHeaders(' authorization = Bearer%20fixture%3D, ignored, empty=, =empty, x-tenant = first, x-tenant=last '), {
      authorization: 'Bearer fixture=',
      'x-tenant': 'last',
    });
    assert.deepEqual(parseOtelHeaders(undefined), {});
    assert.deepEqual(parseOtelHeaders('  '), {});
  });

  it('adds a console ingest header only for a nonblank token', () => {
    assert.deepEqual(consoleOtelIngestHeadersFromEnv({ TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: '  fixture-token  ' }), {
      'x-tokedex-console-otlp-ingest-token': 'fixture-token',
    });
    assert.deepEqual(consoleOtelIngestHeadersFromEnv({ TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: ' ' }), {});
    assert.deepEqual(consoleOtelIngestHeadersFromEnv({}), {});
  });
});
