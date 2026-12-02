import assert from 'node:assert/strict';
import { test } from 'vitest';
import { REFUSAL_GUIDE, fixLinks, providerFailureGuide, refusalGuide, type FixKey, type FixReader, type RefusalCode } from './failure-guide.js';

const owner: FixReader = { userManagement: true, can: () => true, canInstallWide: () => true };
const noUserManagement: FixReader = { userManagement: false, can: () => false, canInstallWide: () => false };
const readable = (id: string): FixKey => ({ id, entry: { name: 'my-laptop', state: 'active' } });


test('a code that merges causes names each of them, not one', () => {
  assert.match(refusalGuide({ httpStatus: 404, code: 'not_found' }, true)!.text, /wrong URL path.*model group.*recorded before model_not_found.*misspelled, not enabled.*provider key.*previous response id/);
  assert.match(refusalGuide({ httpStatus: 401, code: 'authentication_failed' }, true)!.text, /master key and admin keys.*no key, or two different ones.*unknown, revoked or mistyped.*rotation grace/);
  assert.match(refusalGuide({ httpStatus: 403, code: 'permission_denied' }, true)!.text, /expired, disabled or suspended.*key's own, its workspace's or the whole organisation's.*misspelled one, is refused with 403/);
  // A budget refuses when it has run out, and before then when a request could cost more than is left.
  assert.match(REFUSAL_GUIDE.budget_exceeded.text, /run out.*max_tokens could cost more than the budget has left.*on the key, on its owner, on its workspace or on the whole organisation/);
  assert.match(REFUSAL_GUIDE.rate_limited.text, /limit of requests a minute.*running at once/);
  assert.match(REFUSAL_GUIDE.price_unavailable.text, /model it might call has no price.*fallback.*hosted tool.*cannot be priced there/);
  assert.match(REFUSAL_GUIDE.permission_denied.text, /custom model must be named on such a list/);
  assert.match(REFUSAL_GUIDE.budget_exceeded.text, /Playground requests also share a small fixed daily allowance/);
  // The pre-check prices max_tokens alone, so a shorter input changes nothing.
  assert.doesNotMatch(REFUSAL_GUIDE.budget_exceeded.text, /shorten/);
  assert.deepEqual(REFUSAL_GUIDE.router_unavailable, {
    status: 503,
    text: 'This router has no model it can send the request to. None of its member models is enabled here, or none has the scores the router ranks by. Enable a member model that has those scores, or request a model directly.',
    fixes: ['models'],
  });
  assert.match(refusalGuide({ httpStatus: 503, code: 'unavailable' }, true)!.text, /provider was unavailable.*limits or conversation store.*store was full/);
});

test('a 401 names the keys /v1 takes on a gateway with user management and on one without', () => {
  const managed = refusalGuide({ httpStatus: 401, code: 'invalid_api_key' }, true)!;
  const solo = refusalGuide({ httpStatus: 401, code: 'invalid_api_key' }, false)!;
  assert.match(managed.text, /the master key and admin keys do not work there/);
  // Without user management /v1 accepts the master key, and there are no admin keys or rotations.
  assert.match(solo.text, /need the master key or a virtual key: the request sent no key, or two different ones, or the key is neither of these/);
  assert.doesNotMatch(solo.text, /admin|do not work|rotation/);
  assert.deepEqual(solo.fixes, managed.fixes);
  // Every other code reads the same either way.
  for (const code of Object.keys(REFUSAL_GUIDE) as RefusalCode[]) {
    if (code !== 'invalid_api_key' && code !== 'authentication_failed') assert.equal(refusalGuide({ httpStatus: null, code }, false), refusalGuide({ httpStatus: null, code }, true), code);
  }
});


test('a provider failure is read from the status the provider answered with', () => {
  for (const status of [401, 403]) {
    const guide = providerFailureGuide({ httpStatus: status });
    assert.match(guide!.text, /did not accept the credential/);
    assert.deepEqual(guide!.fixes, ['providers']);
  }
  assert.match(providerFailureGuide({ httpStatus: 429 })!.text, /provider's own limit, not one set on a gateway key/);
  for (const status of [500, 502, 503, 529]) assert.match(providerFailureGuide({ httpStatus: status })!.text, /failed on its side/);
  // A 400 is the request on one provider and the credential on another; a status not known says nothing.
  for (const status of [400, 404, 422, null]) assert.equal(providerFailureGuide({ httpStatus: status }), null, String(status));
  assert.equal(providerFailureGuide(null), null);
});

test('fix links go to the page that fixes each failure', () => {
  const hrefs = (code: RefusalCode, reader: FixReader, key: FixKey | null = null) => fixLinks(REFUSAL_GUIDE[code].fixes, reader, key).map((link) => [link.page, link.href]);
  assert.deepEqual(hrefs('not_found', owner), [['Models', '/models/'], ['Providers', '/providers/']]);
  assert.deepEqual(hrefs('invalid_api_key', owner), [['API keys', '/api-keys/']]);
  assert.deepEqual(hrefs('authentication_failed', owner), [['API keys', '/api-keys/']]);
  assert.deepEqual(hrefs('model_not_found', owner), [['Models', '/models/'], ['Providers', '/providers/']]);
  assert.deepEqual(hrefs('price_unavailable', owner), [['Pricing', '/pricing/']]);
  assert.deepEqual(hrefs('unsupported', owner), [['Playground', '/playground/']]);
  assert.deepEqual(hrefs('provider_configuration_error', owner), [['Providers', '/providers/']]);
  for (const code of ['budget_exceeded', 'rate_limited', 'permission_denied'] as const) {
    assert.deepEqual(hrefs(code, owner, readable('key 1/2')), [['the key', '/api-keys/?key=key%201%2F2']], code);
    // Without the refused key, its list.
    assert.deepEqual(hrefs(code, owner), [['API keys', '/api-keys/']], code);
  }
  for (const code of ['invalid_request', 'payload_too_large', 'internal_error', 'invalid_upstream_response', 'unavailable', 'timeout'] as const) {
    assert.deepEqual(hrefs(code, owner), [], code);
  }
});


test('the refused key opens only where the reader can open it', () => {
  // While the key is still being read, it is neither offered nor asked about.
  assert.deepEqual(fixLinks(['key'], owner, 'pending'), []);
  assert.deepEqual(fixLinks(['models', 'key'], owner, 'pending').map((link) => link.page), ['Models']);
  // A purged key: the key list.
  assert.deepEqual(fixLinks(['key'], owner, { id: 'k1', entry: { name: null, state: 'deleted' } }), [{ target: 'keys', page: 'API keys', href: '/api-keys/' }]);
  // A key the reader may not read is in no list of theirs either.
  assert.deepEqual(fixLinks(['key'], owner, { id: 'k1', entry: undefined }), [{ target: 'key', page: 'the key', href: null }]);
});

test('without user management every page opens, keys live under Virtual keys and there is no Pricing page', () => {
  assert.deepEqual(fixLinks(['models', 'providers', 'playground'], noUserManagement, null).map((link) => link.href), ['/models/', '/providers/', '/playground/']);
  assert.deepEqual(fixLinks(['keys'], noUserManagement, null), [{ target: 'keys', page: 'Virtual keys', href: '/vkeys/' }]);
  assert.deepEqual(fixLinks(['key'], noUserManagement, readable('k1')), [{ target: 'keys', page: 'Virtual keys', href: '/vkeys/' }]);
  assert.deepEqual(fixLinks(['pricing'], noUserManagement, null), []);
});
