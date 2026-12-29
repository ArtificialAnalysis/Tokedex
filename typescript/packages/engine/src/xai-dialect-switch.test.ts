import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { FidelityError, createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';

import { testArtifact as artifact, testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import type { CompiledPublicAddress } from './host/execution-context.js';
import { CompiledGroupError } from './groups/compiled-group-errors.js';

// One xAI model served to Chat clients on xAI's Chat route and to Responses
// clients on its Responses route, so a conversation that switches dialect can
// carry xAI's encrypted Responses reasoning to the Chat route, which cannot read it.
const MODEL = 'fixture/fixture-xai-chat';
function admission() {
  let dispatched: string | undefined;
  let abort: AbortController;
  const engine = new CompiledGroupEngine(validateCompiledProviderConfiguration(artifact('compiled.v1.json')), {
    ...testCatalogueRegistries(testCatalogue()),
    modelMetadata: testCatalogueModelMetadata(testCatalogue()),
    validator: { validate: validateCompiledProviderConfiguration },
  }, { authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(), now: () => 1_000, randomUuid: () => 'dialect-switch-test',
    fetchImpl: async (input) => { dispatched = String(input); abort.abort(); throw new Error('offline dispatch boundary'); },
  });
  return async (clientDialectId: string, request: CanonicalResponseRequest, fidelity: 'strict' | 'best_effort') => {
    dispatched = undefined; abort = new AbortController();
    const address: CompiledPublicAddress = { tenantId: 'production', clientDialectId, publicModelId: MODEL };
    try {
      await engine.respond(address, { ...request, model: MODEL, fidelity }, { ownerKey: 'test-owner', signal: abort.signal });
      assert.fail('request neither refused nor reached dispatch');
    } catch (error) {
      if (dispatched !== undefined) return { served: dispatched };
      if (error instanceof CompiledGroupError || error instanceof FidelityError) return { refused: error.message };
      throw error;
    }
  };
}

const XAI_TURN: CanonicalResponseRequest = {
  model: MODEL,
  tools: [{ type: 'function', name: 'bash', parameters: { type: 'object', properties: {} } }],
  input: [
    { type: 'message', role: 'user', content: 'List the files.' },
    { type: 'reasoning', id: 'rs_xai_rs_1', assistantMessageId: 'msg_1', status: 'completed', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: 'xai-ciphertext' }] },
    { type: 'function_call', id: 'fc_1', assistantMessageId: 'msg_1', callId: 'call_ls', callIdSource: 'provider', name: 'bash', arguments: '{}' },
    { type: 'function_call_output', callId: 'call_ls', output: 'README.md' },
  ],
};

it('an xAI model refuses its Responses reasoning on the Chat route before dispatch, under strict and best effort', async () => {
  const respond = admission();
  for (const fidelity of ['strict', 'best_effort'] as const) {
    const outcome = await respond('openai.chat-completions', XAI_TURN, fidelity);
    assert.ok('refused' in outcome, `${fidelity}: ${JSON.stringify(outcome)}`);
    assert.match(outcome.refused, /\$\.input\[1\]\.providerState: signed reasoning state/u, fidelity);
  }
  const native = await respond('openai.responses', XAI_TURN, 'strict');
  assert.deepEqual(native, { served: 'https://api.x.ai/v1/responses' });
});
