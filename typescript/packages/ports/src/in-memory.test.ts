import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createInMemoryResponseContinuationStore } from '@tokedex/engine';
import { createInMemoryProviderFileStore } from './provider-files.js';
import { createInMemoryAccessStore } from './in-memory-access-store.js';
import { createInMemorySpendStore } from './in-memory-spend-store.js';
import { createInMemorySpendAlertStore } from './in-memory-spend-alert-store.js';
import { createInMemoryAuditJournal } from './audit-journal.js';
import { createInMemoryConfigStore } from './config-store.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { countUnpricedCalls, createInMemoryObservabilityStore, type StoredCall } from './observability.js';
import {
  describeAccessStoreConformance,
  describeAuditJournalConformance,
  describeConfigStoreConformance,
  describeLeaseStoreConformance,
  describeObservabilityAttributionConformance,
  describeObservabilityConformance,
  describeProviderFileConformance,
  describeResponseContinuationConformance,
  describeSpendAlertStoreConformance,
  describeSpendStoreConformance,
} from './conformance/index.js';

// The reference implementations pass their own conformance suites: the
// suites are what an adapter is held to, so they must at least describe the
// behaviour of the in-memory backends every test in the gateway relies on.

describeConfigStoreConformance('in-memory', async (codec) => createInMemoryConfigStore({ codec }));

describeAuditJournalConformance('in-memory', async (options) =>
  createInMemoryAuditJournal({
    ...(options?.validate === undefined ? {} : { validate: options.validate }),
    fingerprint: (value) => (value === '' ? '' : `fp:${[...value].reverse().join('')}`),
  })
);

describeObservabilityConformance('in-memory', async () => {
  const store = createInMemoryObservabilityStore();
  return { write: store, read: store, close: async () => store.close() };
});

describeObservabilityAttributionConformance('in-memory', async () => {
  const store = createInMemoryObservabilityStore();
  return { write: store, read: store, close: async () => store.close() };
});

describeResponseContinuationConformance('in-memory', async (now, limits) => ({
  store: createInMemoryResponseContinuationStore({ now, ...limits }),
  close: async () => undefined,
}));

describeProviderFileConformance('in-memory', async (now, capacity) => ({
  store: createInMemoryProviderFileStore({ now, ...capacity }),
  close: async () => undefined,
}));

describeLeaseStoreConformance('in-memory', async (now) => ({
  store: createInMemoryContinuationLeaseStore({ now }),
  close: async () => undefined,
}));

describeAccessStoreConformance('in-memory', async (options) => createInMemoryAccessStore(options));

describeSpendStoreConformance('in-memory', async () => createInMemorySpendStore());

describeSpendAlertStoreConformance('in-memory', { clock: 'injected', open: async (now) => createInMemorySpendAlertStore({ now }) });

test('a call is unpriced only when it recorded usage and no cost', () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null };
  const calls = [
    { usage: { ...usage, costUsd: 0.5 } },
    { usage: { ...usage, costUsd: null } },
    { usage: { ...usage, totalTokens: null, inputTokens: null, outputTokens: null, costUsd: null } },
  ] as unknown as StoredCall[];
  assert.equal(countUnpricedCalls(calls), 1);
});
