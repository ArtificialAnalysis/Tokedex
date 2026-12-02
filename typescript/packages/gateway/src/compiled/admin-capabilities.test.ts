import assert from 'node:assert/strict';
import { test } from 'vitest';
import { trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { reviewedCredentialNames } from './operator/credentials.js';
import { defaultTestAuthority, testCatalogueInstalledSources } from './installed-authority.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'capabilities-placeholder' });
const MASTER = 'capabilities-master';

function control(options: { customModels?: boolean; custody?: boolean; manage?: AdminInstalledAuthority; addresses?: boolean } = {}) {
  const installed = defaultTestAuthority();
  const manage = options.manage ?? installed;
  const state = initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
  }, installed);
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({ state: next, baseEnv: ENV, authority: resolveAdminState(next, installed) , installed: installed.authority}),
  });
  const app = createControlPlaneApp({
    controller,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: () => {},
    custody: testCredentialCustody(),
    env: ENV,
    compiledGroups: createAdminGroupManager(manage),
    ...(options.addresses === false ? {} : { compiledAddresses: createAdminAddressManager(manage) }),
    ...(options.customModels === true ? { customModels: createAdminCustomModelManager(manage, {
      policy: { allowPrivateNetworkOrigins: true },
      reservedCredentialNames: reviewedCredentialNames(testCatalogueInstalledSources().compiled.deployments, trustedBindingCredentials()),
      ...(options.custody === undefined ? {} : { custody: options.custody }),
    }) } : {}),
  });
  const read = async () => {
    const response = await app.fetch(new Request('http://gateway.test/compiled/capabilities', { headers: { authorization: `Bearer ${MASTER}` } }));
    return { status: response.status, body: (response.ok ? await response.json() : {}) as Record<string, unknown> };
  };
  const addCustomModel = async (declaration: unknown) => {
    const response = await app.fetch(new Request('http://gateway.test/compiled/custom-models', {
      method: 'POST', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' }, body: JSON.stringify(declaration),
    }));
    return { status: response.status, body: (await response.json()) as { error?: { problems?: Array<{ code: string }> } } };
  };
  return Object.assign(read, { addCustomModel });
}

test('the capabilities document names what this gateway can edit, from the pinned registries', async () => {
  const withCustomModels = await control({ customModels: true })();
  assert.equal(withCustomModels.status, 200);
  assert.deepEqual(withCustomModels.body, {
    schema: 'compiled-admin-capabilities.v1',
    addresses: true,
    modelGroups: true,
    customModels: true,
    modelGroupStrategies: [
      { id: 'model-group.ordered.v1', version: '2.0.0', needsMetadata: false, needsRankingVariant: false, maximumNativeAttempts: 16 },
      { id: 'model-group.cost.v1', version: '2.0.0', needsMetadata: true, needsRankingVariant: false, maximumNativeAttempts: 16 },
      { id: 'model-group.quality.v1', version: '2.0.0', needsMetadata: true, needsRankingVariant: true, maximumNativeAttempts: 16 },
    ],
    operatorStrategies: { language: 'strategy-tree.v1', fields: [{ name: 'intelligence', type: 'number', minimum: 0, maximum: 100 }, { name: 'price', type: 'number', minimum: 0, maximum: 1_000_000 }, { name: 'cost-per-task', type: 'number', minimum: 0, maximum: 10_000 }, { name: 'time-per-task', type: 'number', minimum: 0, maximum: 86_400 }], comparisons: ['>=', '<=', '>', '<'], sortFields: ['intelligence', 'price', 'cost-per-task', 'time-per-task'], metrics: ['aa-intelligence-index.v5'], facts: { price: { source: 'token-blend', minimumWeight: 1, maximumWeight: 100 } }, maximumNativeAttempts: 16, sortDirections: ['asc', 'desc'], limits: { bytes: 16384, nodes: 64, predicateDepth: 8, children: 16, pipelineSteps: 8, sortKeys: 4, errors: 20 }, definitions: [] },
    failureClasses: ['context-length-exceeded', 'provider-unavailable', 'rate-limited', 'timeout', 'transport-error'],
    clientDialects: ['anthropic.messages', 'google.generate-content', 'openai.chat-completions', 'openai.responses'],
    customModelPolicy: { allowPrivateNetworkOrigins: true, credentialSources: ['environment', 'custody'], credentialPrefix: 'AA_OPERATOR_KEY_', protocols: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'], messagesApiVersion: '2023-06-01' },
  });

  const reviewedOnly = await control()();
  assert.equal(reviewedOnly.body['customModels'], false);
  assert.equal(reviewedOnly.body['customModelPolicy'], undefined);
});


test('a gateway that keeps no admin intent still answers the document, with every capability off', async () => {
  const readOnly = await control({ addresses: false })();
  assert.equal(readOnly.status, 200);
  assert.deepEqual(readOnly.body, {
    schema: 'compiled-admin-capabilities.v1',
    addresses: false, modelGroups: false, customModels: false,
    modelGroupStrategies: [], failureClasses: [], clientDialects: [],
  });
});

test('a gateway without credential custody offers environment credentials only, and refuses a stored-key reference', async () => {
  const gateway = control({ customModels: true, custody: false });
  assert.deepEqual((await gateway()).body['customModelPolicy'], {
    allowPrivateNetworkOrigins: true, credentialSources: ['environment'], credentialPrefix: 'AA_OPERATOR_KEY_',
    protocols: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'], messagesApiVersion: '2023-06-01',
  });
  const refused = await gateway.addCustomModel({ publicModelId: 'local', baseUrl: 'http://127.0.0.1:9', upstreamModelId: 'm', protocol: 'openai.chat-completions', credential: { custody: 'AA_OPERATOR_KEY_LOCAL' }, price: { free: true } });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body.error?.problems?.map((problem) => problem.code), ['credential_not_allowed']);
});
