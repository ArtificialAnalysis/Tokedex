import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  ConfigurationError,
  createRouter,
  defineProvider,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type RequestContext,
} from './index.js';
import type { ProviderCapability } from './provider-utils/capabilities.js';

const mockChat = async (_req: ChatRequest, _ctx: RequestContext): Promise<ChatResponse> => {
  throw new Error('test-only chat — never called');
};


describe('validateProviderCapabilities (createRouter backstop)', () => {

  it('rejects a hand-rolled provider that declares a capability but is missing its method', () => {
    // Construct a provider WITHOUT going through defineProvider — the
    // wide ProviderClient type permits the omission (stream? is optional),
    // so the type system can't catch this. The runtime backstop must.
    const provider: ProviderClient = {
      name: 'broken',
      capabilities: new Set<ProviderCapability>(['streaming']),
      chat: mockChat,
      // stream intentionally absent
    };
    assert.throws(
      () => createRouter({ routes: [{ provider, model: 'm' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationError);
        assert.equal(err.data.subkind, 'InvalidConfig');
        assert.match(err.message, /streaming/);
        assert.match(err.message, /stream/);
        assert.match(err.message, /broken/);
        return true;
      }
    );
  });


  it('validates every route, not just the first', () => {
    const good = defineProvider({
      name: 'good',
      capabilities: ['toolCalling'] as const,
      chat: mockChat,
    });
    const bad: ProviderClient = {
      name: 'bad',
      capabilities: new Set<ProviderCapability>(['cacheControlHints']),
      chat: mockChat,
      // applyCacheBreakpoints intentionally absent
    };
    assert.throws(
      () =>
        createRouter({
          routes: [
            { provider: good, model: 'm1' },
            { provider: bad, model: 'm2' },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationError);
        assert.equal(err.data.subkind, 'InvalidConfig');
        return true;
      }
    );
  });

  it('still rejects routes:[] with ConfigurationError', () => {
    assert.throws(
      () => createRouter({ routes: [] }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationError);
        assert.equal(err.data.subkind, 'InvalidConfig');
        assert.match(err.message, /at least one Route/);
        return true;
      }
    );
  });

  it('rejects empty and duplicate explicit deployment IDs', () => {
    const provider = defineProvider({
      name: 'deployment-id-provider',
      capabilities: [] as const,
      chat: mockChat,
    });

    assert.throws(
      () => createRouter({ routes: [{ provider, model: 'm', deploymentId: '   ' }] }),
      (err: unknown) => err instanceof ConfigurationError && /non-empty/.test(err.message),
    );
    assert.throws(
      () => createRouter({
        routes: [
          { provider, model: 'm1', deploymentId: 'deployment-a' },
          { provider, model: 'm2', deploymentId: 'deployment-a' },
        ],
      }),
      (err: unknown) => err instanceof ConfigurationError && /duplicate route deploymentId/.test(err.message),
    );
  });
});
