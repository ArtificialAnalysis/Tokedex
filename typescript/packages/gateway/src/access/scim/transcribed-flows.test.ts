// What Microsoft Entra ID and Okta send, transcribed from their SCIM
// documentation rather than captured from a live tenant, replayed in order
// through the mounted `/scim/v2/<providerId>` plane. Each flow follows the
// `id` the gateway returns, as the provider does.
//
// Entra ID (without the aadOptscim062020 flag), the request and response examples of
// https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups
// Okta, the SCIM 2.0 guide's user flow:
// https://developer.okta.com/docs/api/openapi/okta-scim/guides/scim-20

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { PLANE_ENV, accessHarness, type AccessHarness } from '../control-plane.fixtures.js';
import { json } from '../identity/identity.fixtures.js';

const ENTRA_TOKEN = 'entra-transcribed-token-'.padEnd(48, 'e');
const OKTA_TOKEN = 'okta-transcribed-token-'.padEnd(48, 'o');
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

describe('transcribed provider flows', () => {
  let harness: AccessHarness;
  let dir: string;

  const call = async (provider: string, token: string, method: string, path: string, body?: unknown) => {
    const response = await harness.request(`/scim/v2/${provider}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: response.status === 204 ? {} : await json(response) };
  };
  const personByEmail = (email: string) => [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === email);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-scim-flows-'));
    const file = join(dir, 'providers.json');
    const provider = (id: string, domains: string[], linkClaim: string) => ({
      id, displayName: id, issuer: `http://127.0.0.1:9/${id}`, clientId: id, clientSecretEnv: `TOKEDEX_OIDC_${id.toUpperCase()}_SECRET`,
      allowInsecureHttp: true, allowedEmailDomains: domains, scim: { tokenEnv: `TOKEDEX_OIDC_${id.toUpperCase()}_SCIM`, linkClaim },
    });
    writeFileSync(file, JSON.stringify({ providers: [provider('entra', ['testuser.com', 'microsoft.com'], 'oid'), provider('okta', ['okta.local'], 'sub')] }));
    harness = await accessHarness({
      planeEnv: {
        ...PLANE_ENV,
        TOKEDEX_OIDC_PROVIDERS_FILE: file,
        TOKEDEX_OIDC_ENTRA_SECRET: 'entra-client-secret',
        TOKEDEX_OIDC_OKTA_SECRET: 'okta-client-secret',
        TOKEDEX_OIDC_ENTRA_SCIM: ENTRA_TOKEN,
        TOKEDEX_OIDC_OKTA_SCIM: OKTA_TOKEN,
      },
    });
  });

  after(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('follows Entra ID from its connection test to a delete', async () => {
    const entra = (method: string, path: string, body?: unknown) => call('entra', ENTRA_TOKEN, method, path, body);
    const absent = await entra('GET', `/Users?filter=${encodeURIComponent('userName eq "non-existent user"')}`);
    assert.deepEqual([absent.status, absent.body['totalResults'], absent.body['Resources']], [200, 0, []]);

    const created = await entra('POST', '/Users', {
      schemas: [USER, 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'],
      externalId: '0a21f0f2-8d2a-4f8e-bf98-7363c4aed4ef',
      userName: 'Test_User_ab6490ee-1e48-479e-a20b-2d77186b5dd1',
      active: true,
      emails: [{ primary: true, type: 'work', value: 'Test_User_fd0ea19b-0777-472c-9f96-4f70d2226f2e@testuser.com' }],
      meta: { resourceType: 'User' },
      name: { formatted: 'givenName familyName', familyName: 'familyName', givenName: 'givenName' },
      roles: [],
    });
    assert.equal(created.status, 201);
    const id = String(created.body['id']);
    const person = personByEmail('test_user_fd0ea19b-0777-472c-9f96-4f70d2226f2e@testuser.com');
    assert.equal(person?.displayName, 'givenName familyName');

    const found = await entra('GET', `/Users?filter=${encodeURIComponent('userName eq "Test_User_ab6490ee-1e48-479e-a20b-2d77186b5dd1"')}`);
    assert.deepEqual((found.body['Resources'] as Record<string, unknown>[]).map((resource) => resource['id']), [id]);

    const multi = await entra('PATCH', `/Users/${id}`, {
      schemas: [PATCH_OP],
      Operations: [
        { op: 'Replace', path: 'emails[type eq "work"].value', value: 'updatedEmail@microsoft.com' },
        { op: 'Replace', path: 'name.familyName', value: 'updatedFamilyName' },
      ],
    });
    assert.equal(multi.status, 200);
    assert.deepEqual(multi.body['emails'], [{ value: 'updatedEmail@microsoft.com', type: 'work', primary: true }]);
    assert.equal(harness.runtime.service.model().identity.users.get(person!.id)?.email, 'updatedemail@microsoft.com');

    const renamed = await entra('PATCH', `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: 'Replace', path: 'userName', value: '5b50642d-79fc-4410-9e90-4c077cdd1a59@testuser.com' }] });
    assert.equal(renamed.body['userName'], '5b50642d-79fc-4410-9e90-4c077cdd1a59@testuser.com');

    const disabled = await entra('PATCH', `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: 'Replace', path: 'active', value: false }] });
    assert.equal(disabled.body['active'], false);
    assert.equal(harness.runtime.service.model().identity.users.get(person!.id)?.status, 'disabled');

    assert.equal((await entra('DELETE', `/Users/${id}`)).status, 204);
    assert.equal((await entra('GET', `/Users/${id}`)).status, 404);
  });

  it('follows Okta from its lookup to a deactivation', async () => {
    const okta = (method: string, path: string, body?: unknown) => call('okta', OKTA_TOKEN, method, path, body);
    const absent = await okta('GET', `/Users?filter=${encodeURIComponent('userName eq "test.user@okta.local"')}&startIndex=1&count=100`);
    assert.deepEqual([absent.status, absent.body['totalResults']], [200, 0]);

    const user = {
      schemas: [USER],
      userName: 'test.user@okta.local',
      name: { givenName: 'Test', familyName: 'User' },
      emails: [{ primary: true, value: 'test.user@okta.local', type: 'work' }],
      displayName: 'Test User',
      locale: 'en-US',
      externalId: '00ujl29u0le5T6Aj10h7',
      groups: [],
      password: '1mz050nq',
      active: true,
    };
    const created = await okta('POST', '/Users', user);
    assert.equal(created.status, 201);
    assert.equal(created.body['password'], undefined, 'the placeholder password is discarded');
    const id = String(created.body['id']);
    assert.equal((await okta('GET', `/Users/${id}`)).body['displayName'], 'Test User');

    const replaced = await okta('PUT', `/Users/${id}`, { ...user, id, name: { givenName: 'Another', familyName: 'User' }, displayName: 'Another User' });
    assert.equal(replaced.status, 200);
    assert.equal(personByEmail('test.user@okta.local')?.displayName, 'Another User');

    const deactivated = await okta('PATCH', `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: 'replace', value: { active: false } }] });
    assert.equal(deactivated.body['active'], false);
    assert.equal(personByEmail('test.user@okta.local')?.status, 'disabled');
  });
});
