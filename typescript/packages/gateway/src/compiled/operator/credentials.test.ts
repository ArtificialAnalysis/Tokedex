import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

import { credentialSpellings } from '../../config/credential-spellings.js';
import type { StoreState } from '../../config/store-state.js';
import { defaultTestAuthority } from '../installed-authority.fixtures.js';
import {
  createOperatorCredentialResolver,
  OperatorCredentialError,
  reviewedCredentialNames,
} from './credentials.js';

type Deployments = CompiledProviderConfiguration['deployments'];

const TEST_DEPLOYMENTS = (defaultTestAuthority().authority.input as CompiledProviderConfiguration).deployments;
const RESERVED = reviewedCredentialNames(TEST_DEPLOYMENTS, trustedBindingCredentials());
assert.ok(RESERVED.size);
const [REVIEWED] = [...RESERVED].sort() as [string];

/** Each deployment's credential reference and each trusted binding's name, with every spelling its resolver also tries. */
function referencedNames(deployments: Deployments): ReadonlySet<string> {
  const bindings = [
    ...deployments.map((deployment) => [deployment.providerId, deployment.credentialResolverRef.reference] as const),
    ...trustedBindingCredentials().map((binding) => [binding.providerId, binding.credential] as const),
  ];
  return new Set(bindings.flatMap(([providerId, name]) => [name, ...credentialSpellings(providerId, name)]));
}

function state(sealed: readonly string[]): StoreState {
  return {
    config: {  server: { port: 0 } },
    keys: {},
    sealedKeys: Object.fromEntries(sealed.map((name) => [name, {} as never])),
  } as unknown as StoreState;
}


// The shipped catalogue, deliberately: every credential its deployments name is reserved, and nothing else is.
test('the shipped catalogue reserves exactly the credentials its deployments and the trusted bindings name', () => {
  const shipped = COMPILED_PROVIDER_CONFIGURATION.deployments as Deployments;
  assert.ok(shipped.length > 0);
  assert.deepEqual([...reviewedCredentialNames(shipped, trustedBindingCredentials())].sort(), [...referencedNames(shipped)].sort());
});


test('the operator resolver reads only the store its reference names, and checks the name before reading either', () => {
  const env = { AA_OPERATOR_KEY_VLLM: 'env-key', AA_OPERATOR_KEY_STORED: 'ambient-twin', AA_OPERATOR_KEY_OLLAMA: 'ambient-only', [REVIEWED]: 'reviewed', AWS_SECRET_ACCESS_KEY: 'secret' };
  const custodyReads: string[] = [];
  const resolver = createOperatorCredentialResolver({
    reserved: RESERVED,
    state: state(['AA_OPERATOR_KEY_STORED', REVIEWED, 'SOME_OTHER_STORED_KEY']),
    baseEnv: env,
    resolveSealedKey: (_state, name) => { custodyReads.push(name); return `custody-${name}`; },
    isSealedKeyReady: () => true,
  });
  assert.equal(resolver.resolve({ environment: 'AA_OPERATOR_KEY_VLLM' })(), 'env-key');
  assert.equal(resolver.resolve({ custody: 'AA_OPERATOR_KEY_STORED' })(), 'custody-AA_OPERATOR_KEY_STORED', 'custody, never its ambient twin');
  assert.equal(resolver.isReady({ custody: 'AA_OPERATOR_KEY_STORED' }), true);
  assert.throws(() => resolver.resolve({ custody: 'AA_OPERATOR_KEY_OLLAMA' })(), /is not in custody/u, 'a custody name never falls back to the environment');
  assert.equal(resolver.isReady({ custody: 'AA_OPERATOR_KEY_OLLAMA' }), false);
  assert.equal(resolver.isReady({ environment: 'AA_OPERATOR_KEY_MISSING' }), false);
  assert.throws(() => resolver.resolve({ environment: 'AA_OPERATOR_KEY_MISSING' })(), /is not set/u);
  for (const reference of [{ custody: REVIEWED }, { custody: 'SOME_OTHER_STORED_KEY' }, { environment: REVIEWED }, { environment: 'AWS_SECRET_ACCESS_KEY' }]) {
    assert.throws(() => resolver.resolve(reference), OperatorCredentialError, JSON.stringify(reference));
    assert.equal(resolver.isReady(reference), false, JSON.stringify(reference));
  }
  assert.deepEqual(custodyReads, ['AA_OPERATOR_KEY_STORED'], 'a refused name never reaches custody');
});

test('store-free mode resolves environment credentials only', () => {
  const resolver = createOperatorCredentialResolver({ reserved: RESERVED, state: undefined, baseEnv: { AA_OPERATOR_KEY_OLLAMA: 'k' } });
  assert.equal(resolver.resolve({ environment: 'AA_OPERATOR_KEY_OLLAMA' })(), 'k');
  assert.throws(() => resolver.resolve({ custody: 'AA_OPERATOR_KEY_OLLAMA' }), /need the gateway store/u);
  assert.equal(resolver.isReady({ custody: 'AA_OPERATOR_KEY_OLLAMA' }), false);
});
