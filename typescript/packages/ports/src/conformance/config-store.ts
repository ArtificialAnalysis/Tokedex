import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConfigDocumentCodec, ConfigStore } from '../config-store.js';

// The conformance suite every config store backend runs: whole-document
// replace, the codec's write floor, the caller guard, first-run creation and
// revision change. The document is a plain JSON object with a `version` the
// codec refuses to move backwards, which is the shape of the gateway's own
// credential-version floor.

export interface ConformanceDocument {
  readonly version: number;
  readonly value: string;
}

export const CONFORMANCE_CODEC: ConfigDocumentCodec<ConformanceDocument> = {
  parse(text) {
    const parsed = JSON.parse(text) as ConformanceDocument;
    return { state: parsed };
  },
  serialize(state) {
    return `${JSON.stringify(state)}\n`;
  },
  assertWrite(durable, incoming) {
    if (durable !== undefined && incoming.version < durable.version) {
      throw new Error(`refusing to regress version ${durable.version} to ${incoming.version}`);
    }
  },
};

export interface ConfigStoreConformanceFactory {
  /** A fresh, empty store for each test. */
  (codec: ConfigDocumentCodec<ConformanceDocument>): Promise<ConfigStore<ConformanceDocument>>;
}

export function describeConfigStoreConformance(label: string, factory: ConfigStoreConformanceFactory): void {
  describe(`config store conformance: ${label}`, () => {
    it('reads undefined before any write, then the written document', async () => {
      const store = await factory(CONFORMANCE_CODEC);
      assert.equal(await store.read(), undefined);
      assert.equal(await store.revision(), undefined);
      await store.write({ version: 1, value: 'a' });
      assert.deepEqual(await store.read(), { version: 1, value: 'a' });
      assert.equal(typeof store.location, 'string');
    });

    it('replaces the whole document and moves the revision', async () => {
      const store = await factory(CONFORMANCE_CODEC);
      await store.write({ version: 1, value: 'a' });
      const first = await store.revision();
      await store.write({ version: 2, value: 'b' });
      assert.deepEqual(await store.read(), { version: 2, value: 'b' });
      assert.notEqual(await store.revision(), first);
      await store.write({ version: 2, value: 'b' });
      assert.equal(await store.revision(), await store.revision(), 'a revision is stable across reads');
    });

    it('enforces the codec floor against the durable document', async () => {
      const store = await factory(CONFORMANCE_CODEC);
      await store.write({ version: 3, value: 'a' });
      await assert.rejects(() => store.write({ version: 2, value: 'stale' }), /regress version 3/);
      assert.deepEqual(await store.read(), { version: 3, value: 'a' }, 'nothing changed');
    });

    it('runs the caller guard against the durable document and aborts on throw', async () => {
      const store = await factory(CONFORMANCE_CODEC);
      await store.write({ version: 1, value: 'a' });
      let seen: ConformanceDocument | undefined;
      await assert.rejects(
        () =>
          store.write(
            { version: 2, value: 'b' },
            {
              guard: (durable) => {
                seen = durable;
                throw new Error('guard refused');
              },
            }
          ),
        /guard refused/
      );
      assert.deepEqual(seen, { version: 1, value: 'a' });
      assert.deepEqual(await store.read(), { version: 1, value: 'a' });
      await store.write({ version: 2, value: 'b' }, { guard: (durable) => assert.equal(durable?.version, 1) });
      assert.deepEqual(await store.read(), { version: 2, value: 'b' });
    });

    it('creates a document only once', async () => {
      const store = await factory(CONFORMANCE_CODEC);
      assert.equal(await store.createIfAbsent({ version: 1, value: 'first' }), true);
      assert.equal(await store.createIfAbsent({ version: 9, value: 'second' }), false);
      assert.deepEqual(await store.read(), { version: 1, value: 'first' });
    });
  });
}
