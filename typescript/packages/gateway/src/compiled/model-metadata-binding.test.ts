import assert from 'node:assert/strict';
import { test } from 'vitest';

import { getModelMetadataSnapshot } from '@tokedex/provider-runtime-assets/model-metadata';
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';

const ENV = testEnv({ OPENAI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' });

function state(): StoreState {
  return { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } } };
}

test('the Node gateway installs its pinned metadata', () => {
  const { runtime } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
    state: state(), baseEnv: ENV, authority: createInstalledCompiledGatewayAuthority().authority, installed: createInstalledCompiledGatewayAuthority().authority,
  }));
  assert.equal(runtime.modelMetadataContentDigest(), MODEL_METADATA_SNAPSHOT.contentDigest);
});
