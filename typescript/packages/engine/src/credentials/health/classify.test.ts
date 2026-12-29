import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  AllRoutesFailedError,
  BadRequestError,
  ContextWindowExceededError,
  DocumentInputError,
  NetworkError,
  RateLimitError,
  ServerError,
  type ProviderErrorData,
} from '@tokedex/core';

import {
  classifyErrorData,
  isAbortError,
  shouldFailoverData,
} from './classify.js';

// Classify lifecycle error data for direct-route failover. Built from
// REAL materialized core error classes (no hand-rolled fakes) so the subkind
// wiring is exercised exactly as in production.
const provider = (subkind: ProviderErrorData['subkind']): ProviderErrorData => ({
  kind: 'Provider',
  subkind,
  provider: 'p',
  model: 'm',
  message: subkind,
});

describe('classifyErrorData', () => {



  it('rate-limit / server / network errors → generic', () => {
    assert.equal(classifyErrorData(new RateLimitError(provider('RateLimit')).data), 'generic');
    assert.equal(classifyErrorData(new ServerError(provider('ServerError')).data), 'generic');
    assert.equal(classifyErrorData(new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'p', model: 'm', message: 'timed out' }).data), 'generic');
  });
});

describe('shouldFailoverData', () => {
  it('content-policy is terminal; deployment-specific bad requests, context, and transient errors fail over', () => {
    assert.equal(shouldFailoverData(new BadRequestError(provider('ContentRisk')).data), false);
    assert.equal(shouldFailoverData(new BadRequestError(provider('SafetyBlocked')).data), false);
    assert.equal(shouldFailoverData(new BadRequestError(provider('BadRequest')).data), true);
    assert.equal(shouldFailoverData(new ContextWindowExceededError(provider('ContextWindowExceeded')).data), true);
    assert.equal(shouldFailoverData(new ServerError(provider('ServerError')).data), true);
  });

  it('keeps an invalid provider success payload on the selected deployment', () => {
    assert.equal(
      shouldFailoverData(
        new ServerError({
          ...provider('ServerError'),
          invalidResponse: true,
        }).data
      ),
      false
    );
  });

  it('treats a client abort as terminal routing state', () => {
    const abort = new NetworkError({
      kind: 'Network',
      subkind: 'Abort',
      provider: 'p',
      model: 'm',
      message: 'cancelled',
    });
    assert.equal(isAbortError(abort), true);
    assert.equal(shouldFailoverData(abort.data), false);
    assert.equal(isAbortError(new DOMException('cancelled', 'AbortError')), true);
  });

  it('keeps a document that could not be read terminal and off deployment health', () => {
    const document = new DocumentInputError({
      kind: 'DocumentInput',
      subkind: 'InvalidDocument',
      reason: 'unreachable',
      statusCode: 404,
      message: 'document answered HTTP 404',
    });
    const aggregate = new AllRoutesFailedError({
      kind: 'AllRoutesFailed',
      message: 'all routes failed',
      attempts: [
        { route: { provider: 'p', model: 'm' }, error: new ServerError(provider('ServerError')).data, durationMs: 0, startedAt: 'fixture' },
        { route: { provider: 'q', model: 'n' }, error: document.data, durationMs: 0, startedAt: 'fixture' },
      ],
    });
    assert.equal(shouldFailoverData(document.data), false);
    assert.equal(shouldFailoverData(aggregate.data), false);
  });
});
