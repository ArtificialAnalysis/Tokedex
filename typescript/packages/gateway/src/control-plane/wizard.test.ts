import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import assert from 'node:assert/strict';
import { sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';

import {
  buildCompiledStateFromAnswers,
  compiledCredentials,
  runCompiledWizard,
} from './wizard.js';
import { validateConfig } from '../config/validate-config.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

describe('compiled first run: provider keys, never a model', () => {
  const installed = defaultTestAuthority();
  const credentials = compiledCredentials(installed.authoring);


  it('includes a Novita binding between Google and OpenAI without shifting the supplied key', async () => {
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
    const withNovita = compiledCredentials({ catalogue: installed.authoring.catalogue, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [...tenant.providerTenants, {
      providerTenantId: 'fixture-novita-tenant', providerId: 'novita',
      credentialResolverRef: { kind: 'environment' as const, reference: 'NOVITA_API_KEY' },
      enabledEndpointIds: ['fixture-novita-endpoint'],
    }] }) });
    assert.deepEqual(withNovita.map(({ name }) => name), [
      'ANTHROPIC_API_KEY', 'DEEPINFRA_API_KEY', 'FIREWORKS_API_KEY', 'GEMINI_API_KEY', 'NOVITA_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY',
    ]);
    const scripted = ['', '', '', '', '', 'synthetic-openai-key', '', '4100'];
    const asked: string[] = [];
    const ask = async (question: string): Promise<string> => {
      asked.push(question);
      return scripted[asked.length - 1]!;
    };
    const answers = await runCompiledWizard({ ask, askHidden: ask }, { credentials: withNovita, generateMasterKey: () => 'generated-master', defaultPort: 4000 });
    assert.deepEqual(answers.credentials, { OPENAI_API_KEY: 'synthetic-openai-key' });
    assert.equal(answers.port, 4100);
  });

  it('asks a signed host for its key id and its slots as well as its secret, and keeps each answer', async () => {
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
    const signed = compiledCredentials({
      catalogue: { providerApis: [{ providerId: 'fixture-signed', authProfiles: { 'fixture-signed.sigv4': {
        type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: 'FIXTURE_SIGNED_KEY_ID', sessionTokenReference: 'FIXTURE_SIGNED_TOKEN',
        bearerTokenReference: 'FIXTURE_SIGNED_API_KEY',
      } } }] },
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [{
        providerTenantId: 'fixture-signed-tenant', providerId: 'fixture-signed',
        credentialResolverRef: { kind: 'environment' as const, reference: 'FIXTURE_SIGNED_SECRET' },
        slotResolverRefs: { region: { kind: 'environment' as const, reference: 'FIXTURE_SIGNED_REGION' } },
        enabledEndpointIds: ['fixture-signed-endpoint'],
      }] }),
    });
    // The required key id, the Bedrock API key alternative and the region join the secret; the optional session token is left to the environment.
    assert.deepEqual(signed, [
      { name: 'FIXTURE_SIGNED_API_KEY', kind: 'bearer-token', providers: ['fixture-signed'] },
      { name: 'FIXTURE_SIGNED_KEY_ID', kind: 'companion', providers: ['fixture-signed'] },
      { name: 'FIXTURE_SIGNED_REGION', kind: 'slot', providers: ['fixture-signed'] },
      { name: 'FIXTURE_SIGNED_SECRET', kind: 'key', providers: ['fixture-signed'] },
    ]);
    const scripted = ['', 'AKIDFIXTURE', 'region-fixture-1', 'fixture-secret', ''];
    const asked: string[] = [];
    const ask = async (question: string): Promise<string> => { asked.push(question); return scripted[asked.length - 1]!; };
    const answers = await runCompiledWizard({ ask, askHidden: ask }, { credentials: signed, generateMasterKey: () => 'generated-master', defaultPort: 4000 });
    assert.match(asked[0]!, /Bedrock API key, used when the key pair is blank \(paste the value AWS gives as AWS_BEARER_TOKEN_BEDROCK\), for FIXTURE_SIGNED_API_KEY/u);
    assert.match(asked[1]!, /key id for FIXTURE_SIGNED_KEY_ID/u);
    assert.match(asked[2]!, /setting for FIXTURE_SIGNED_REGION/u);
    assert.match(asked[3]!, /API key for FIXTURE_SIGNED_SECRET/u);
    assert.deepEqual(answers.credentials, { FIXTURE_SIGNED_KEY_ID: 'AKIDFIXTURE', FIXTURE_SIGNED_REGION: 'region-fixture-1', FIXTURE_SIGNED_SECRET: 'fixture-secret' });
  });

  it('prompts once per credential then the port, and keeps only the keys given', async () => {
    const scripted = ['', '', '', '  ', 'sk-openai', '', '4100'];
    const asked: string[] = [];
    const ask = async (question: string): Promise<string> => {
      const answer = scripted[asked.length];
      asked.push(question);
      assert.ok(answer !== undefined, `unscripted prompt: ${question}`);
      return answer;
    };
    const answers = await runCompiledWizard({ ask, askHidden: ask }, {
      credentials,
      generateMasterKey: () => 'generated-master',
      defaultPort: 4000,
    });
    assert.deepEqual(answers, { credentials: { OPENAI_API_KEY: 'sk-openai' }, port: 4100, masterKey: 'generated-master' });
    assert.equal(asked.length, 7);
    assert.match(asked[4]!, /OpenAI API key for OPENAI_API_KEY/);
    assert.ok(!asked.some((question) => /model/i.test(question)), 'a compiled install never asks for a model');
  });

  it('builds gateway authentication without a route table or credentials', () => {
    const state = buildCompiledStateFromAnswers({ port: 4100, masterKey: 'mk' }, ROOT_ENV);
    assert.equal(state.config.server.port, 4100);
    assert.equal(state.config.server.masterKeyVerifier, computeMasterKeyVerifier('mk', ROOT_ENV));
    assert.deepEqual(Object.keys(state.config), ['server']);
    assert.doesNotThrow(() => validateConfig(state.config));
  });

  it('uses the default port only for blank input and preserves valid decimal ports', async () => {
    for (const [input, port] of [['', 4000], ['  ', 4000], ['0', 0], [' 4100 ', 4100], ['65535', 65535]] as const) {
      const ask = async () => input;
      const answers = await runCompiledWizard({ ask, askHidden: ask }, {
        credentials: [], generateMasterKey: () => 'generated-master', defaultPort: 4000,
      });
      assert.equal(answers.port, port, JSON.stringify(input));
      assert.equal(buildCompiledStateFromAnswers(answers, ROOT_ENV).config.server.port, port);
    }
  });

  it('rejects the whole malformed port rather than truncating it or selecting the default', async () => {
    for (const input of ['4100.5', '4100junk', '1e4', 'invalid', '-1', '65536', 'Infinity', '9007199254740992']) {
      const ask = async () => input;
      await assert.rejects(runCompiledWizard({ ask, askHidden: ask }, {
        credentials: [], generateMasterKey: () => assert.fail('a malformed port must not generate a master key'), defaultPort: 4000,
      }), { message: 'port must be an integer from 0 to 65535' }, input);
    }
  });


});
