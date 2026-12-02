import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatRequest, ChatResponse, ProviderClient } from '@tokedex/core';
import { defineProvider } from '@tokedex/core';
import type { ProviderCapability } from '@tokedex/core/provider-utils';

import { validateFixtures } from './run-provider-contract.js';
import type { BaseFixtures, ContractFixtures } from './fixtures.js';

// `validateFixtures` is the dispatch-decision unit. Testing it
// directly (rather than running `runProviderContract` inside an
// `assert.throws`) keeps the assertions surgical and avoids
// registering rogue subtests against a knowingly-broken stub provider.

const stubBase: BaseFixtures = {
  basicRequest: { model: 'stub', messages: [{ role: 'user', content: 'hi' }] },
  basicNativeRequest: { model: 'stub' },
  basicNativeResponse: { id: '1', model: 'stub' },
  basicExpectedResponse: {},
  auth401Response: { status: 401, body: {} },
  rateLimit429Response: { status: 429, body: {} },
  contextOverflowResponse: { status: 400, body: {} },
};

function notImplemented(): never {
  throw new Error('stub: not implemented');
}

// Separate factories per capability set keep `defineProvider`'s
// requirement-types narrow — widening to the full ProviderCapability
// union would demand every method-bearing strategy.
function stubWithVisionAndStreaming(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['vision', 'streaming'] as const,
    chat: notImplemented,
    stream(): AsyncIterable<never> {
      throw new Error('stub.stream: not implemented');
    },
  });
}

function stubWithStreaming(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['streaming'] as const,
    chat: notImplemented,
    stream(): AsyncIterable<never> {
      throw new Error('stub.stream: not implemented');
    },
  });
}

function stubWithToolCallingAndStreaming(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['toolCalling', 'streaming'] as const,
    chat: notImplemented,
    stream(): AsyncIterable<never> {
      throw new Error('stub.stream: not implemented');
    },
  });
}

// `structuredOutput` is declarative — no strategy method required, so the
// stub only needs `chat`.
function stubWithStructuredOutput(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['structuredOutput'] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
  });
}

function stubWithMultipleSystemMessages(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['multipleSystemMessages'] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
  });
}

function stubWithParallelToolCalls(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['parallelToolCalls'] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
  });
}

function stubWithReasoning(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['reasoning'] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
  });
}

// `cacheControlHints` is method-bearing — defineProvider requires
// `applyCacheBreakpoints`, so the stub supplies an identity transform.
function stubWithCacheControlHints(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: ['cacheControlHints'] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
    applyCacheBreakpoints: (req: ChatRequest): ChatRequest => req,
  });
}

function stubWithNoCapabilities(_fetchImpl: typeof globalThis.fetch): ProviderClient {
  return defineProvider({
    name: 'stub',
    capabilities: [] as const,
    chat: async (_req: ChatRequest): Promise<ChatResponse> => notImplemented(),
  });
}

function capsOf(makeProvider: ContractFixtures['makeProvider']): ReadonlySet<ProviderCapability> {
  return makeProvider(globalThis.fetch).capabilities;
}

describe('validateFixtures: capability ⇒ fixture invariant', () => {
  test('throws when "vision" is declared but fixtures.vision is missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-vision-missing',
      makeProvider: stubWithVisionAndStreaming,
      base: stubBase,
      streaming: {
        basicRequest: stubBase.basicRequest,
        basicStreamingSseBody: '',
        midStreamErrorSseBody: '',
      },
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "vision".*ContractFixtures\.vision is missing/
    );
  });

  test('throws when "streaming" is declared but fixtures.streaming is missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-streaming-missing',
      makeProvider: stubWithStreaming,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "streaming".*ContractFixtures\.streaming is missing/
    );
  });

  test('throws when "toolCalling" + "streaming" declared but fixtures.toolStreaming is missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-tool-streaming-missing',
      makeProvider: stubWithToolCallingAndStreaming,
      base: stubBase,
      streaming: {
        basicRequest: stubBase.basicRequest,
        basicStreamingSseBody: '',
        midStreamErrorSseBody: '',
      },
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "toolCalling \+ streaming".*ContractFixtures\.toolStreaming is missing/
    );
  });

  test('throws when "structuredOutput" is declared but fixtures.structuredOutput is missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-structured-missing',
      makeProvider: stubWithStructuredOutput,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "structuredOutput".*ContractFixtures\.structuredOutput is missing/
    );
  });

  test('throws when "multipleSystemMessages" is declared but its fixtures are missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-multi-system-missing',
      makeProvider: stubWithMultipleSystemMessages,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "multipleSystemMessages".*ContractFixtures\.multipleSystemMessages is missing/
    );
  });

  test('throws when "parallelToolCalls" is declared but its fixtures are missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-parallel-tools-missing',
      makeProvider: stubWithParallelToolCalls,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "parallelToolCalls".*ContractFixtures\.parallelToolCalls is missing/
    );
  });

  test('throws when "reasoning" is declared but its fixtures are missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-reasoning-missing',
      makeProvider: stubWithReasoning,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "reasoning".*ContractFixtures\.reasoning is missing/
    );
  });

  test('throws when "cacheControlHints" is declared but its fixtures are missing', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-cache-control-missing',
      makeProvider: stubWithCacheControlHints,
      base: stubBase,
    };
    assert.throws(
      () => validateFixtures(fixtures, capsOf(fixtures.makeProvider)),
      /declares capability "cacheControlHints".*ContractFixtures\.cacheControlHints is missing/
    );
  });

  test('fixtures supplied for an UNdeclared capability are silently allowed (no throw)', () => {
    const fixtures: ContractFixtures = {
      name: 'stub-extra-fixtures-ignored',
      makeProvider: stubWithNoCapabilities,
      base: stubBase,
      vision: { imageBytesRequest: stubBase.basicRequest, imageBytesNativeResponse: {} },
      streaming: {
        basicRequest: stubBase.basicRequest,
        basicStreamingSseBody: '',
        midStreamErrorSseBody: '',
      },
    };
    assert.doesNotThrow(() => validateFixtures(fixtures, capsOf(fixtures.makeProvider)));
  });
});
