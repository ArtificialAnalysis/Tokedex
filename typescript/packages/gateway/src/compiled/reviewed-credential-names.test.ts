import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { workspacesComposition } from '../access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { createStoreDocumentCodec } from '../config/store-document.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { nextStoreState } from '../config/store-state.js';
import { unchangedStoreStateGuard } from '../config/store.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { COMPILED_CONFIG_SCHEMA_VERSION, narrowCompiledConfigFile } from './config-file.js';
import { startCompiledConfigServer } from './config-server.js';
import { createCompiledGatewayDepsFromStore, reviewedCredentialNamesOf } from './from-store.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import type { OperatorModelProblem } from './operator/declarations.js';
import { qualifiedOperatorFixtureState } from './operator/qualification.fixtures.js';

const MASTER = 'reviewed-credential-master';
const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
/** An operator-shaped name that only the authority below binds. */
const AUTHORITY_ONLY = 'AA_OPERATOR_KEY_FIXTURE_REVIEWED';

/**
 * The test authority with one more deployment, in no Group, bound to AUTHORITY_ONLY. Admission ties a
 * reviewed deployment's credential to its trusted binding, so this view is the only way a credential name can
 * reach the deployments without reaching the trusted bindings; it is never admitted, only read.
 */
function authorityBinding(name: string): InstalledCompiledGatewayAuthority {
  const installed = defaultTestAuthority();
  const input = installed.authority.input as CompiledProviderConfiguration;
  const [template] = input.deployments;
  assert.ok(template !== undefined);
  const extra = { ...template, deploymentId: `${template.deploymentId}--authority-only`, credentialResolverRef: { ...template.credentialResolverRef, reference: name } };
  return {
    ...installed,
    authoring: installed.authoring,
    initialAdminConfiguration: installed.initialAdminConfiguration,
    authority: { ...installed.authority, input: { ...input, deployments: [...input.deployments, extra] } },
  } as InstalledCompiledGatewayAuthority;
}

const declaration = (credential: string) => ({ publicModelId: 'local-qwen', baseUrl: 'https://models.example.com', upstreamModelId: 'qwen2.5', protocol: 'openai.chat-completions', credential: { environment: credential }, price: { free: true } });

describe('reviewed credential names', () => {

  it('a file-configured gateway refuses to boot on the forged view, independently of custom models', async () => {
    const file = narrowCompiledConfigFile({
      schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION,
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
    }, 'gateway.yaml');
    let started: { close(): Promise<void> } | undefined;
    try {
      await assert.rejects(startCompiledConfigServer(file, { installed: authorityBinding(AUTHORITY_ONLY), baseEnv: { ...ENV, [AUTHORITY_ONLY]: 'operator-secret' }, warn: () => {} })
        .then((server) => { started = server; }),
      /the installed authority was not built by createInstalledCompiledGatewayAuthority/);
    } finally {
      await started?.close();
    }
  });

  it('a stored custom model whose name the serving authority binds is disabled at serve time, and one it does not bind serves', () => {
    const plain = defaultTestAuthority();
    const policy = { allowPrivateNetworkOrigins: false };
    const stored = qualifiedOperatorFixtureState(createAdminCustomModelManager(plain, { policy, reservedCredentialNames: reviewedCredentialNamesOf(plain.authority) })
      .add(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } }, plain),
        { ...declaration(AUTHORITY_ONLY), price: { free: true } }), plain, ENV);
    const disabledUnder = (installed: InstalledCompiledGatewayAuthority) => {
      const disabled: OperatorModelProblem[] = [];
      createCompiledGatewayDepsFromStore({ state: stored, baseEnv: ENV, authority: installed.authority, installed: installed.authority, operatorModels: { policy, onDisabled: (problem) => disabled.push(problem) } });
      return disabled.map((problem) => [problem.publicModelId, problem.code]);
    };
    assert.deepEqual(disabledUnder(plain), []);
    assert.deepEqual(disabledUnder(authorityBinding(AUTHORITY_ONLY)), [['local-qwen', 'credential_not_allowed']]);
  });

  it('a store-backed gateway refuses a custom model that claims a name its authority binds, and accepts another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aa-reviewed-credentials-'));
    const installed = authorityBinding(AUTHORITY_ONLY);
    const store = createTestFileStore(join(dir, 'config.json'), ENV, installed);
    await store.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } }, installed));
    const server = await startStandaloneServer({ store, baseEnv: ENV, compiled: installed, custody: testCredentialCustody(), userManagement: workspacesComposition() });
    try {
      const add = (credential: string) => fetch(`http://127.0.0.1:${server.port}/control/compiled/custom-models`, {
        method: 'POST',
        headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
        body: JSON.stringify(declaration(credential)),
      });
      const refused = await add(AUTHORITY_ONLY);
      const body = await refused.text();
      assert.ok(refused.status >= 400 && refused.status < 500 && body.includes('credential_not_allowed'), `${refused.status} ${body}`);
      const accepted = await add('AA_OPERATOR_KEY_ELSEWHERE');
      assert.equal(accepted.status, 201, await accepted.text());
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
