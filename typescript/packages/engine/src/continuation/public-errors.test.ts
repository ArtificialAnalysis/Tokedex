// A store that refuses a turn for its size, its key or its capacity says so.
// An error nobody mapped reaches the caller as an internal error.
import { expect, test } from 'vitest';

import { publicErrorFor } from '../serving/public-error-mapping.js';
import * as continuation from './index.js';

const errors = Object.entries(continuation).flatMap(([name, value]) => (typeof value === 'function' && value.prototype instanceof Error ? [{ name, prototype: value.prototype }] : []));
/** What a caller never sees: the gateway's own mistakes, and errors that are caught or turned into another first. */
const NEVER_ANSWERED = [
  'ContinuationStateBoundsError', 'ContinuationStoreUnavailableError', 'PublicToolReplayHistoryMismatchError',
  'ResponseContinuationConfigurationError', 'ResponseContinuationCorruptError',
];

test('every continuation error a caller can meet has a public answer', () => {
  expect(errors.length).toBeGreaterThan(5);
  const unmapped = errors.filter(({ prototype }) => publicErrorFor(Object.create(prototype)).code === 'internal_error').map(({ name }) => name);
  expect(unmapped.toSorted()).toEqual(NEVER_ANSWERED);
});
