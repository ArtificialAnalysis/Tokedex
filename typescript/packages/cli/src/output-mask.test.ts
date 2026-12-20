import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { ACCESS_TOKEN_SECRET_LENGTH, ACCESS_TOKEN_TYPES, BASE62_ALPHABET, formatAccessToken } from '../../gateway/src/auth/access-token.js';
import { SECRET_BYTES, TOKEN_PREFIX } from '../../gateway/src/auth/virtual-key-token.js';
import { createMasker, maskOutput, maskedValue } from './output-mask.js';

test('unknown JSON remains usable while secret-bearing fields are visibly masked recursively', () => {
  assert.deepEqual(maskOutput({ count: 2, public: [true, null, { name: 'visible' }],
    csrfToken: 'hidden-csrf', apiKey: 'hidden-key', password: { hash: 'hidden-password' },
    nested: [{ secret: ['hidden-secret'] }], revealed: [{ token: 'hidden-revealed', name: 'visible' }] }),
  { count: 2, public: [true, null, { name: 'visible' }], csrfToken: maskedValue, apiKey: maskedValue,
    password: maskedValue, nested: [{ secret: maskedValue }], revealed: [{ token: maskedValue, name: 'visible' }] });
});

test('known credentials have no minimum length and are scrubbed from innocuous values, property names and scalar representations', () => {
  for (const secret of ['synthetic-bearer', 'Z7', 'Q', '7']) {
    const result = maskOutput({ [secret]: `prefix${secret}suffix`, values: [secret, 7], other: 'visible' }, [secret]);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(maskOutput({ a: 'one', b: 'two' }, ['a', 'b']), maskedValue);
});

test('whole-string masking catches noncanonical percent-encoded bearer echoes and property names in both rounds', () => {
  for (const secret of ['Q', 'Z7']) {
    const percent = Array.from(secret, (character) => `%${character.charCodeAt(0).toString(16)}`).join('');
    const twice = encodeURIComponent(percent);
    assert.deepEqual(maskOutput({ [twice]: twice, values: [percent, twice] }, [secret]),
      { [maskedValue]: maskedValue, values: [maskedValue, maskedValue] });
  }
});

test('credential link fragments and query parameters are masked independent of token format, including URL-encoded input', () => {
  for (const link of ['/path#invite=synthetic-link', '/path#reset=synthetic-link', '/path?access_token=synthetic-link',
    '/path?api_key=synthetic-link&count=3', '/path%23invite%3Dsynthetic-link']) {
    const result = maskOutput({ url: link, echo: 'synthetic-link' });
    assert.doesNotMatch(JSON.stringify(result), /synthetic-link/u);
    assert.match(JSON.stringify(result), /█/u);
  }
});

test('whole-string masking collects decoded parameter values including form spaces without preserving URL prefixes', () => {
  for (const secret of ['alpha&omega', 'alpha#omega', 'alpha omega', 'alpha"omega', "alpha'omega", 'alpha\nomega']) {
    for (const prefix of ['/route?password=', '/route#reset=', '/route#invite=']) {
      const encodedSecret = encodeURIComponent(secret).replaceAll("'", '%27');
      const result = maskOutput({ url: `${prefix}${encodedSecret}&count=2`, echo: secret });
      assert.deepEqual(result, { url: maskedValue, echo: maskedValue });
    }
  }
  assert.deepEqual(maskOutput({ url: '/route?password=alpha+omega', echo: 'alpha omega' }),
    { url: maskedValue, echo: maskedValue });
  const ordinary = { url: '/route?page=alpha%26omega', echo: 'alpha&omega', public: true };
  assert.deepEqual(maskOutput(ordinary), ordinary);
});

for (const kind of ['reset', 'invite']) test(`mixed raw and encoded ${kind} links fail closed independently`, () => {
  for (const field of ['token', 'password', 'api_key']) for (const next of ['next', 'return_to']) for (const separator of ['%23', '%3F']) {
    const encodedLink = `%2F${separator}${kind}%3Dalphabet%26omega`;
    for (const url of [`/route?${field}=public-marker&${next}=${encodedLink}`,
      `/route?${next}=${encodedLink}&${field}=public-marker`]) {
      assert.deepEqual(maskOutput({ url, echo: 'alphabet&omega' }), { url: maskedValue, echo: maskedValue });
    }
  }
  assert.deepEqual(maskOutput({ url: '/route?token=alphabet%26omega&next=%2Fpublic%3Fpage%3D2', echo: 'alphabet&omega', public: 'visible' }),
    { url: maskedValue, echo: maskedValue, public: 'visible' });
});

for (const kind of ['reset', 'invite']) for (const [label, noise] of [
  ['literal percent', 'progress=100%'], ['malformed escape', 'note=%ZZ'], ['incomplete UTF-8', 'note=%E2%82'],
]) test(`encoded ${kind} links cannot be hidden by unrelated ${label}`, () => {
  const link = 'next=%2F%23' + kind + '%3Dalphabet%26omega';
  for (const url of [`/route?token=public-marker&${link}&${noise}`,
    `/route?${noise}&token=public-marker&${link}`]) {
    assert.deepEqual(maskOutput({ url, echo: 'alphabet&omega' }), { url: maskedValue, echo: maskedValue });
  }
});

test('whole strings with any failed decoding are masked even when the text is public', () => {
  const value = { progress: '100%', note: '%ZZ', incomplete: '%E2%82', public: ['visible', 2],
    url: '/route?page=hello%20world&progress=100%' };
  assert.deepEqual(maskOutput(value), { progress: maskedValue, note: maskedValue, incomplete: maskedValue,
    public: ['visible', 2], url: maskedValue });
});

test('raw and twice-encoded secret markers mask whole strings with no decoding exemption', () => {
  for (const kind of ['reset', 'invite']) for (const noise of ['progress=100%', 'note=%ZZ', 'note=%E2%82']) {
    const link = `/route?token=public-marker&next=${encodeURIComponent(encodeURIComponent(`/#${kind}=alphabet&omega`))}`;
    for (const url of [`${link}&${noise}`, `/route?${noise}&${link.slice('/route?'.length)}`]) {
      assert.deepEqual(maskOutput({ url, echo: 'alphabet&omega' }), { url: maskedValue, echo: maskedValue });
    }
  }
  for (const value of ['/#reset', '/#invite', '?token=public', 'prefix password="public" suffix',
    encodeURIComponent(encodeURIComponent('/#reset=alphabet&omega'))]) assert.equal(maskOutput(value), maskedValue);
});

test('ambiguous unescaped credential link values fail closed rather than guessing a secret boundary', () => {
  for (const secret of ["alphabet'omega", 'alphabet"omega', 'alphabet omega', 'alphabet\nomega', '"alphabet"']) {
    assert.deepEqual(maskOutput({ url: `/route#reset=${secret}`, echo: secret }), { url: maskedValue, echo: maskedValue });
  }
});

test('many distinct property names that mask identically fail closed without output amplification', () => {
  const input = { secret: ['alphabet', 'bravoooo'], ...Object.fromEntries(Array.from({ length: 1024 }, (_, index) =>
    [index.toString(2).padStart(14, '0').replaceAll('0', 'alphabet').replaceAll('1', 'bravoooo'), true])) };
  const result = maskOutput(input);
  assert.equal(typeof result, 'string');
  assert.equal(result, maskedValue);
});

test('embedded JSON and credential assignments in strings are sanitized and named secrets cannot escape via earlier innocent echoes', () => {
  const result = maskOutput({ echo: 'hidden-value', embedded: '{"token":"hidden-value","name":"visible"}',
    message: 'detail password="another-hidden" done', anotherEcho: 'another-hidden',
    escaped: '{"\\u0074oken":"\\u0068idden-escaped"}', lastEcho: 'hidden-escaped' });
  assert.doesNotMatch(JSON.stringify(result), /hidden-value|another-hidden|hidden-escaped/u);
  assert.equal((result as { embedded: string }).embedded, maskedValue);
});

test('deep or excessively secret-rich JSON fails closed without throwing during post-write output', () => {
  let value: unknown = { token: 'deep-hidden' };
  for (let index = 0; index < 100; index++) value = { nested: value };
  assert.equal(maskOutput({ echo: 'deep-hidden', deep: value }), maskedValue);
  assert.equal(maskOutput({ secret: Array.from({ length: 1030 }, (_, index) => `hidden-${index}`) }), maskedValue);
});

test('long ordinary strings and adversarial parameter names stay bounded, and lone surrogates do not throw', () => {
  const ordinary = 'a'.repeat(1024 * 1024);
  assert.equal(maskOutput(ordinary), ordinary);
  const parameter = `?${'token'.repeat(30_000)}`;
  assert.equal(maskOutput(parameter), maskedValue);
  assert.doesNotThrow(() => maskOutput({ token: '\ud800', echo: '\ud800' }));
});

test('nonstring secret values are masked in place without becoming global echo strings', () => {
  assert.deepEqual(maskOutput({ secret: [0, 1, true, false, null], id: '01M3PGJEG0',
    createdAt: '2026-11-11T01:00:00Z', path: '/control/v1/inference-keys', bodyPresent: true,
    page: 50, public: [0, 1, true, false, null] }),
  { secret: maskedValue, id: '01M3PGJEG0', createdAt: '2026-11-11T01:00:00Z', path: '/control/v1/inference-keys',
    bodyPresent: true, page: 50, public: [0, 1, true, false, null] });
});

test('timestamps, entity ids and token counts under secret names mask in place without masking their public echoes', () => {
  const created = '2026-03-04T05:06:07.890Z'; const ends = '2026-03-05T05:06:07+02:00'; const workspace = 'ws_01M7H6KJ4TGAQ77TCV4XQQ8PRX';
  // The gateway's own shapes: a key's secret generations repeat its createdAt and grace end, a new
  // workspace's first-key suggestion names its id, and catalogue limits are token counts.
  const limits = { contextWindowTokens: 200_017, maxOutputTokens: 64_003, aboveInputTokens: null };
  assert.deepEqual(maskOutput({ secrets: [{ generation: 0, createdAt: created, notAfter: ends }],
    firstKey: { body: { name: 'Synthetic app', owner: { workspaceId: workspace } } },
    view: { createdAt: created, notAfter: ends }, workspace: { id: workspace }, profile: limits, secret: 'synthetic-credential-value',
    echo: 'synthetic-credential-value' }),
  { secrets: maskedValue, firstKey: maskedValue, view: { createdAt: created, notAfter: ends }, workspace: { id: workspace }, profile: limits,
    secret: maskedValue, echo: maskedValue });
  // Look-alikes outside those grammars still teach aliases: a fraction past nanoseconds, trailing text,
  // an id body that is not an uppercase ULID, or a prefix longer than the gateway's.
  for (const value of [`${created.slice(0, -1)}1234567890123Z`, `${created} synthetic`, 'ws_01m7h6kj4tgaq77tcv4xqq8prx',
    `${workspace}X`, 'synth_01M7H6KJ4TGAQ77TCV4XQQ8PRX', '2026-13-04T05:06:07Z']) {
    assert.deepEqual(maskOutput({ token: value, echo: value }), { token: maskedValue, echo: maskedValue }, value);
  }
  // Request aliases and known secrets keep no exemption.
  const request = { token: created };
  assert.deepEqual(maskOutput({ request, echo: created }, [], { requestRoot: request }), { request: { token: maskedValue }, echo: maskedValue });
  assert.deepEqual(maskOutput({ echo: workspace }, [workspace]), { echo: maskedValue });
  // Only a safe non-negative integer or null under a camelCase …Tokens name whose stem names no secret is a public count.
  for (const field of [{ inputTokens: 1.5 }, { inputTokens: -1 }, { inputTokens: 2 ** 53 }, { inputTokens: '128000' }, { inputTokens: [1] },
    { apiKeyTokens: 5 }, { secretTokens: 5 }, { tokens: 5 }, { accesstokens: 5 }]) {
    assert.deepEqual(maskOutput(field), Object.fromEntries(Object.keys(field).map((name) => [name, maskedValue])), JSON.stringify(field));
  }
  assert.deepEqual(maskOutput({ maxOutputTokens: 12_345_678 }, ['12345678']), { maxOutputTokens: maskedValue });
  // A count name is public only as a JSON field holding a number: the same name and digits in text, an assignment or a link still mask, with their echoes.
  for (const text of ['inputTokens=40961234', 'usage "inputTokens": 40961234 reported', 'inputTokens: 40961234', '/route?inputTokens=40961234', '/route#inputTokens=40961234']) {
    assert.deepEqual(maskOutput({ text, echo: 'R40961234D' }), { text: maskedValue, echo: maskedValue }, text);
  }
});

test('all Tokedex credential families mask whole strings and innocent echoes without a minimum; Bearer text masks whole', () => {
  for (const credential of ['tokedex_ik_x', 'tokedex_vk_x', 'tokedex_pat_x', 'tokedex_future_x']) {
    assert.deepEqual(maskOutput({ public: `prefix ${credential} suffix`, echo: credential }),
      { public: maskedValue, echo: maskedValue });
  }
  assert.deepEqual(maskOutput({ public: 'prefix Bearer Q suffix', echo: 'Q' }), { public: maskedValue, echo: 'Q' });
  assert.equal(maskOutput('TOKEDEX_PUBLIC_URL is unset'), 'TOKEDEX_PUBLIC_URL is unset');
});

test('a response Bearer value becomes an echo alias only at eight characters; request Bearer values keep no minimum', () => {
  assert.deepEqual(maskOutput({ public: 'Bearer seven77', echo: 'Rseven77D' }), { public: maskedValue, echo: 'Rseven77D' });
  assert.deepEqual(maskOutput({ public: 'Bearer eight888', echo: 'Reight888D' }), { public: maskedValue, echo: maskedValue });
  const request = { headers: 'Bearer Q' };
  assert.deepEqual(maskOutput({ request, echo: 'RQD' }, [], { requestRoot: request }), { request: { headers: maskedValue }, echo: maskedValue });
});

test('CLI source labels are not secret aliases but known bearer echoes are still masked', () => {
  const source = { credential: 'profile', profile: 'default', profileSource: 'flag', origin: 'https://gateway.example.test' };
  assert.deepEqual(maskOutput(source, [], { knownOnly: true }), source);
  assert.deepEqual(maskOutput({ ...source, credential: 'TOKEDEX_TOKEN' }, ['TOKEN'], { knownOnly: true }),
    { ...source, credential: maskedValue });
});

test('response named-secret aliases have an eight-character floor without changing in-place masking', () => {
  assert.deepEqual(maskOutput({ token: 'short77', echo: 'short77', 'prefix-short77': true }),
    { token: maskedValue, echo: 'short77', 'prefix-short77': true });
  assert.deepEqual(maskOutput({ token: 'long8888', echo: 'long8888', 'prefix-long8888': true }),
    { token: maskedValue, echo: maskedValue, [maskedValue]: true });
});


test('a masker learns once and masks several values, each with its own work budget', () => {
  const masker = createMasker({ data: [{ sessionToken: 'learned-in-one-value' }] }, ['known-bearer']);
  assert.deepEqual(masker.mask({ name: 'contact learned-in-one-value' }), { name: maskedValue });
  assert.deepEqual(masker.mask({ name: 'visible' }), { name: 'visible' });
  assert.equal(masker.echoes('xlearned-in-one-valuex'), true);
  assert.equal(masker.echoes('known%2Dbearer'), true);
  assert.equal(masker.echoes('c3ludGhldGlj'), false);
  assert.equal(masker.limit, null);
  const kinds: string[] = [];
  const limited = createMasker({ deep: JSON.parse(`${'['.repeat(40)}${']'.repeat(40)}`) as unknown }, [], { onLimit: (kind) => kinds.push(kind) });
  assert.deepEqual([limited.mask({ name: 'visible' }), limited.echoes('visible'), limited.limit, kinds], [maskedValue, true, 'depth', ['depth']]);
});

test('a masker given a larger node limit masks a reply past the default one', () => {
  const wide = { rows: Array.from({ length: 100_001 }, () => null) };
  assert.equal(createMasker(wide).limit, 'nodes');
  const larger = createMasker(wide, [], { maxNodes: 200_000 });
  assert.deepEqual([larger.mask({ name: 'visible' }), larger.limit], [{ name: 'visible' }, null]);
  assert.equal(createMasker({ rows: Array.from({ length: 200_001 }, () => null) }, [], { maxNodes: 200_000 }).limit, 'nodes');
});

// Invented gateway key ids (26 Crockford base32 characters) and synthetic secrets shaped like real ones.
const keyIdA = '01JD8X3K9QW8R5T2V7N4M6PABC';
const keyIdB = '01JD8X3K9QW8R5T2V7N4M6PXYZ';
const secrets = [`tokedex_vk_${keyIdA}_SyntheticSecretBody`, 'U3ludGhldGljLWJhc2U2NHVybC1zZWNyZXQtbm90LXJ', 'SyntheticRandomSecret42'];

// A key fingerprint built at run time: the export's strict secret scan reads a literal key_<hex> after a key-like name as an API key.
const fingerprint = (hex: string) => `key_${hex}`;

test('call key ids, labels, fingerprints and kinds print in clear; secret-shaped values under the same names still mask', () => {
  const request = { method: 'GET', path: `/observability/v1/calls?keyId=${keyIdA}&model=x` };
  const response = { data: [
    { keyId: keyIdA, keyLabel: keyIdA, keyHash: null, keyKind: 'workspace' },
    { keyId: null, keyLabel: 'virtual key 0a1b2c', keyHash: fingerprint('0123456789abcdef'), keyKind: 'personal' },
    { keyId: null, keyLabel: 'master key', keyHash: fingerprint('fedcba9876543210'), keyKind: null }],
  directory: { keys: { [keyIdA]: { name: 'Build bot', state: 'disabled' }, [keyIdB]: { name: null, state: 'deleted' } } } };
  const output = [keyIdA, 'virtual key 0a1b2c', 'master key', fingerprint('0123456789abcdef'), 'disabled', 'workspace team', 'Build bot', 'R&D'];
  const clear = { request, response, output };
  assert.deepEqual(maskOutput(clear, [], { requestRoot: request, publicLinks: { 'observability-request': [request.path] } }), clear);
  assert.equal(secrets[1]!.length, 43);
  for (const field of ['keyId', 'keyLabel', 'keyHash', 'keyKind']) for (const secret of secrets) {
    assert.deepEqual(maskOutput({ row: { [field]: secret }, echo: `see ${secret}` }), { row: { [field]: maskedValue }, echo: maskedValue }, `${field} ${secret}`);
  }
  // A ULID with the wrong case, a label outside the grammar, an uppercase fingerprint and an unknown kind.
  for (const [field, value] of [['keyId', keyIdA.toLowerCase()], ['keyLabel', 'virtual key SyntheticSecret'], ['keyHash', fingerprint('0123456789ABCDEF')],
    ['keyKind', 'SyntheticKindSecret']] as const) {
    assert.deepEqual(maskOutput({ row: { [field]: value }, echo: value }), { row: { [field]: maskedValue }, echo: maskedValue }, field);
  }
  // A directory entry with any field beyond name and state keeps the whole directory secret.
  assert.deepEqual(maskOutput({ directory: { keys: { [keyIdA]: { name: 'Build bot', state: 'disabled', token: secrets[2] } } }, echo: ['Build bot', secrets[2]] }),
    { directory: { keys: maskedValue }, echo: [maskedValue, maskedValue] });
});

test('a key id query parameter is public only in a vouched link with a key id value, and joining characters are never aliases', () => {
  const echoes = ['R&D', 'a & b', 'x=y?', keyIdA];
  const vouched = { 'observability-request': [`/observability/v1/calls?keyId=${keyIdA}&model=x`],
    'alert-links': [`/spend/?ws=ws_synthetic&month=2026-09&by=model&spendKey=${keyIdA}`, `/api-keys/?ws=ws_synthetic&key=${keyIdA}&type=inference`] };
  for (const path of [...vouched['observability-request'], ...vouched['alert-links']]) {
    const request = { path };
    assert.deepEqual(maskOutput({ request, echoes }, [], { requestRoot: request, publicLinks: vouched }), { request, echoes }, path);
    // Unvouched, the same link is a secret-parameter link: it masks, and so does its key id wherever it appears.
    assert.deepEqual(maskOutput({ request, echoes }, [], { requestRoot: request }), { request: { path: maskedValue }, echoes: ['R&D', 'a & b', 'x=y?', maskedValue] }, path);
  }
  // Free text vouches for nothing, so a key id or key label assignment in it is secret.
  for (const message of [`call keyId=${keyIdA} done`, `call keyLabel=${keyIdA} done`, `call keyId: "${keyIdA}"`]) {
    assert.deepEqual(maskOutput({ message, echo: keyIdA }), { message: maskedValue, echo: maskedValue }, message);
  }
  for (const secret of secrets) for (const [name, route, kind] of [['keyId', '/observability/v1/calls', 'observability-request'],
    ['spendKey', '/spend/', 'alert-links'], ['key', '/api-keys/', 'alert-links']] as const) {
    const request = { path: `${route}?${name}=${secret}&model=x` };
    assert.deepEqual(maskOutput({ request, echoes: ['R&D', secret, `x${secret}x`] }, [], { requestRoot: request, publicLinks: { [kind]: [request.path] } }),
      { request: { path: maskedValue }, echoes: ['R&D', maskedValue, maskedValue] }, `${name} ${secret}`);
  }
  // A secret parameter still masks its link, its value and every echo, but its & joins nothing it hides.
  const request = { path: '/observability/v1/calls?apiKey=SyntheticRandomSecret42&model=x' };
  assert.deepEqual(maskOutput({ request, echoes: ['R&D', 'a & b', 'SyntheticRandomSecret42', 'echo SyntheticRandomSecret42'] }, [], { requestRoot: request }),
    { request: { path: maskedValue }, echoes: ['R&D', 'a & b', maskedValue, maskedValue] });
  // A key id parameter does not hide a secret parameter beside it.
  const both = { path: `/observability/v1/calls?keyId=${keyIdA}&apiKey=SyntheticRandomSecret42` };
  assert.deepEqual(maskOutput({ request: both, echo: 'SyntheticRandomSecret42' }, [], { requestRoot: both, publicLinks: { 'observability-request': [both.path] } }),
    { request: { path: maskedValue }, echo: maskedValue });
});






test('the same review and policy names holding secrets still mask them and their echoes', () => {
  const [credential, , random] = secrets as [string, string, string];
  const masked = (value: Record<string, unknown>) => maskOutput({ ...value, echo: [random, credential] });
  // A container's children are judged by their own names, and a credential-shaped display name masks by content.
  assert.deepEqual(masked({ keysSuspended: [{ keyId: keyIdB, name: credential, workspaceId: 'ws_synthetic' }] }),
    { keysSuspended: [{ keyId: keyIdB, name: maskedValue, workspaceId: 'ws_synthetic' }], echo: [random, maskedValue] });
  // A summary with a field the gateway never sends is secret whole.
  assert.deepEqual(masked({ keysSuspended: [{ keyId: keyIdB, name: 'Nightly build', workspaceId: 'ws_synthetic', sessionToken: random }] }),
    { keysSuspended: maskedValue, echo: [maskedValue, maskedValue] });
  assert.deepEqual(masked({ details: { adminKeysRevoked: [{ keyId: random, name: 'Admin bot' }] } }),
    { details: { adminKeysRevoked: [{ keyId: maskedValue, name: 'Admin bot' }] }, echo: [maskedValue, maskedValue] });
  // A key list or count holding anything else is secret whole, and its value masks the target and path that echo it.
  const target = 'ws_synthetic_secret_target';
  assert.deepEqual(maskOutput({ target, path: `/control/v1/workspaces/${target}/pause`, keysSuspended: target, counts: { keysLosingModels: '1' } }),
    { target: maskedValue, path: maskedValue, keysSuspended: maskedValue, counts: { keysLosingModels: maskedValue } });
  assert.deepEqual(masked({ keysLosingModels: [random] }), { keysLosingModels: maskedValue, echo: [maskedValue, maskedValue] });
  for (const [value, secret] of [[{ window: 'month', limit: credential }, credential], [{ window: 'month', limit: random }, random],
    [{ window: random, limit: '5.00' }, random], [{ window: 'month', limit: '5.00', note: random }, random], [random, random], [credential, credential]] as const) {
    for (const field of ['keyBudgetDefault', 'keyBudgetMax']) {
      assert.deepEqual(maskOutput({ policy: { [field]: value }, echo: `see ${secret}` }), { policy: { [field]: maskedValue }, echo: maskedValue }, `${field} ${JSON.stringify(value)}`);
    }
  }
  for (const field of ['keyRpmMax', 'maxKeyLifetimeDays']) for (const value of [random, credential, -1, 1.5]) {
    assert.deepEqual(maskOutput({ policy: { [field]: value }, echo: String(value) }),
      { policy: { [field]: maskedValue }, echo: typeof value === 'string' ? maskedValue : String(value) }, `${field} ${value}`);
  }
  // A short secret sent as a budget limit is still a request alias with no minimum.
  const request = { body: { keyBudgetDefault: { window: 'month', limit: 'Q7' } } };
  assert.deepEqual(maskOutput({ request, echo: 'xQ7x' }, [], { requestRoot: request }), { request: { body: { keyBudgetDefault: maskedValue } }, echo: maskedValue });
});

test('a budget limit sent as 5 or 5.00 leaves the review digest, ids, target and kind readable; short secret request values still mask', () => {
  const workspaceId = 'ws_01K5M3N4P5Q6R7S8T9V0W1X2Y5';
  const reply = { workspace: { id: workspaceId, name: 'Five month team' }, review: { kind: 'workspace.guardrail', target: workspaceId,
    keysSuspended: [{ keyId: keyIdA, name: 'Weekly 5 bot', workspaceId }], digest: 'sha256:55aa5b5c5d5e5f50515253545556575859505a5b5c5d5e5f5051525354555657' } };
  for (const limit of ['5', '5.00']) {
    const request = { method: 'PUT', path: `/control/v1/workspaces/${workspaceId}/guardrail?dryRun=true`,
      body: { keyBudgetDefault: { window: 'month', limit }, guardrail: { keyBudgetMax: { window: 'week', limit } } } };
    const clear = { request, response: reply };
    assert.deepEqual(maskOutput(clear, [], { requestRoot: request }), clear, limit);
  }
  // One-character secret request values under a secret field, a secret parameter and a budget limit still mask every echo.
  for (const [request, shown] of [[{ body: { apiKey: 'x' } }, { body: { apiKey: maskedValue } }], [{ path: '/route?token=x&model=m' }, { path: maskedValue }],
    [{ body: { keyBudgetDefault: { window: 'month', limit: 'x' } } }, { body: { keyBudgetDefault: maskedValue } }]] as const) {
    assert.deepEqual(maskOutput({ request, echo: 'max', other: 'ok' }, [], { requestRoot: request }), { request: shown, echo: maskedValue, other: 'ok' },
      JSON.stringify(request));
  }
});

test('a key name is public only as a JSON field; keyName= in text or a link masks its value and echoes', () => {
  const secret = 'SyntheticKeyNameSecretValue0123456';
  assert.equal(secret.length, 34);
  assert.deepEqual(maskOutput({ message: `failed keyName=${secret} and later ${secret}`, echo: `see ${secret}` }), { message: maskedValue, echo: maskedValue });
  assert.deepEqual(maskOutput({ message: `keyName: "${secret}"`, other: secret, echo: `see ${secret}` }), { message: maskedValue, other: maskedValue, echo: maskedValue });
  assert.deepEqual(maskOutput({ link: `/x?keyName=${secret}&a=1`, other: secret, echo: `see ${secret}` }), { link: maskedValue, other: maskedValue, echo: maskedValue });
  assert.deepEqual(maskOutput({ row: { keyName: 'Build bot' }, echo: 'Build bot' }), { row: { keyName: 'Build bot' }, echo: 'Build bot' });
});



test('only link fragments and link values skip joining characters; a joining secret under a secret name still masks its echoes', () => {
  for (const [request, echo] of [[{ body: { apiKey: '&' } }, 'R&D'], [{ body: { password: '<&>' } }, '<&>'], [{ description: 'note password:"&" done' }, 'R&D']] as const) {
    const masked = maskOutput({ request, echo }, [], { requestRoot: request }) as { echo: unknown };
    assert.equal(masked.echo, maskedValue, JSON.stringify(request));
  }
  const request = { path: '/observability/v1/calls?apiKey=SyntheticRandomSecret42&model=x' };
  assert.deepEqual(maskOutput({ request, echo: ['R&D', 'SyntheticRandomSecret42'] }, [], { requestRoot: request }), { request: { path: maskedValue }, echo: ['R&D', maskedValue] });
  // A joining-only link value, read by the assignment scan too, masks its link but no echo.
  for (const [path, echo] of [['/x?token==', 'a=b'], ['/x?token=?', 'why?'], ['/x?apiKey=%3D', 'a=b'], ['/x#token==', 'a=b']] as const) {
    const link = { path };
    assert.deepEqual(maskOutput({ request: link, echo }, [], { requestRoot: link }), { request: { path: maskedValue }, echo }, path);
  }
  // A quoted or escaped link value is deliberate, so it is learned even when it is only joining characters.
  for (const [path, echo] of [['/x?password="&"', 'R&D'], ['/x#password="&"', 'R&D'], ['/x?token="  "', 'a  b'], ["/x?token='<>'", '<>'],
    ['/x?token="\\u0026"', 'R&D']] as const) {
    const link = { path };
    assert.deepEqual(maskOutput({ request: link, echo }, [], { requestRoot: link }), { request: { path: maskedValue }, echo: maskedValue }, path);
  }
});


test('a budget limit is public only within the gateway money grammar and cap', () => {
  for (const limit of ['5', '0.000000001', '1000000', '1000000.000000000', '2.25']) {
    const value = { keyBudgetMax: { window: 'day', limit } };
    assert.deepEqual(maskOutput(value), value, limit);
  }
  for (const limit of ['0', '0.00', '1000000.000000001', '1000001', '01', '5.', '1e3', '-5', '5.0000000001', 5]) {
    assert.deepEqual(maskOutput({ keyBudgetMax: { window: 'day', limit } }), { keyBudgetMax: maskedValue }, String(limit));
  }
  for (const [limitNanoUsd, shown] of [[1, true], [1e15, true], [0, false], [1e15 + 1, false], [1.5, false]] as const) {
    const value = { keyBudgetDefault: { window: 'total', limitNanoUsd } };
    assert.deepEqual(maskOutput(value), shown ? value : { keyBudgetDefault: maskedValue }, String(limitNanoUsd));
  }
});

test('text with many ? is scanned in linear time, and a long value after a key id name stays secret', async () => {
  // About 200 KB each: an unbounded look at every ? to the end of the text takes many seconds. Each
  // await yields so the runner's timeout can fire; it cannot interrupt a synchronous test.
  for (const text of ['?a=1'.repeat(50_000), `/x${'?a=/y'.repeat(40_000)}`]) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.equal(maskOutput(text), text);
  }
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  const long = `${keyIdA}${'A'.repeat(100)}`;
  assert.deepEqual(maskOutput({ link: `/x?keyId=${long}`, echo: long }), { link: maskedValue, echo: maskedValue });
});

test('spend report rows keep their field names when a key kind or key name is workspace; secret kinds and names still mask', () => {
  const row = (keyKind: string, keyName: string) => ({ group: keyIdA, kind: 'line', name: keyName, workspaceId: 'ws_synthetic', workspaceSlug: 'synthetic',
    workspaceName: 'Synthetic', keyId: keyIdA, keyName, keyKind, calls: 1, costUsd: '0.100000' });
  for (const report of [{ data: [row('workspace', 'Build bot')] }, { data: [row('personal', 'workspace')] }]) assert.deepEqual(maskOutput(report), report);
  assert.deepEqual(maskOutput({ data: [row(secrets[2]!, 'Build bot')] }), { data: [{ ...row('', 'Build bot'), keyKind: maskedValue }] });
  for (const keyName of [secrets[0]!, `Bearer ${secrets[2]}`, 'workspace\n', ' workspace']) {
    assert.deepEqual(maskOutput({ row: { keyName }, echo: keyName }), { row: { keyName: maskedValue }, echo: maskedValue }, keyName);
  }
});

test('the response alias floor never limits short known bearers or recognized aa credentials', () => {
  assert.deepEqual(maskOutput({ echo: 'Q', public: 'visible' }, ['Q']), { echo: maskedValue, public: 'visible' });
  assert.deepEqual(maskOutput({ public: 'Bearer Z', echo: 'Z', family: 'tokedex_x_y' }),
    { public: maskedValue, echo: 'Z', family: maskedValue });
});

// Gateway tokens built from their own formats: the v2 grammar's 43 base62 secret characters and
// checksum, and the legacy tokedex_vk_ secret of 32 random bytes in base64url.
const synthetic = (seed: string, length: number) => createHash('sha512').update(seed).digest().subarray(0, length);
const v2Secret = Array.from(synthetic('synthetic-v2-secret', ACCESS_TOKEN_SECRET_LENGTH), (byte) => BASE62_ALPHABET[byte % BASE62_ALPHABET.length]).join('');
const vkSecret = synthetic('synthetic-vk-secret', SECRET_BYTES).toString('base64url');
// The bits a run of `length` body characters at `start` leaves hidden in the worst case, from each format's own
// constants: a v2 body character carries log2(62) bits and its CRC-32 checksum is taken as known, so 32 bits come
// off; a tokedex_vk_ body is 32 bytes in base64url, 6 bits per character but 4 in the last, with no checksum.
const crcBits = 32;
const v2Hidden = (start: number, length: number) =>
  (ACCESS_TOKEN_SECRET_LENGTH - Math.min(length, ACCESS_TOKEN_SECRET_LENGTH - start)) * Math.log2(BASE62_ALPHABET.length) - crcBits;
const vkBits = (index: number) => Math.min(6, SECRET_BYTES * 8 - 6 * index);
const vkHidden = (start: number, length: number) => SECRET_BYTES * 8 - Array.from({ length }, (_, index) => vkBits(start + index)).reduce((a, b) => a + b, 0);
// The longest run every placement of which leaves 128 bits hidden.
const longestRun = (bodyLength: number, hidden: (start: number, length: number) => number) => {
  let length = 0;
  while (Array.from({ length: bodyLength - length }, (_, start) => hidden(start, length + 1)).every((bits) => bits >= 128)) length++;
  return length;
};
const v2Limit = longestRun(ACCESS_TOKEN_SECRET_LENGTH, v2Hidden);
const vkLimit = longestRun(vkSecret.length, vkHidden);
const runs = (body: string, length: number) => Array.from({ length: body.length - length + 1 }, (_, start) => body.slice(start, start + length));
// The ruling's shortest counted fragment: runs shorter than this are not counted.
const fragmentLength = 8;
// How many body positions some [start, end) ranges cover together.
const covered = (...ranges: [number, number][]) => new Set(ranges.flatMap(([start, end]) => Array.from({ length: end - start }, (_, k) => start + k))).size;
// Each value masked in its own call, so no other value adds to the positions it shows.
const alone = (masker: ReturnType<typeof createMasker>, values: readonly string[]) => values.map((value) => (masker.mask({ value }) as { value: unknown }).value);
const base62Of = (seed: string) => Array.from(synthetic(seed, ACCESS_TOKEN_SECRET_LENGTH), (byte) => BASE62_ALPHABET[byte % BASE62_ALPHABET.length]).join('');

test('a value showing more body positions of a known or learned token than its format allows masks, with or without the checksum', () => {
  assert.deepEqual([v2Secret.length, vkSecret.length, v2Limit, vkLimit], [43, 43, 16, 21]);
  const v2 = ACCESS_TOKEN_TYPES.map((type) => formatAccessToken(type, keyIdA, v2Secret));
  const formats = [
    ...v2.map((token) => ({ token, id: keyIdA, body: v2Secret, checksum: token.slice(-6), limit: v2Limit })),
    // Without its checksum, a v2 token still carries its whole body.
    ...v2.map((token) => ({ token: token.slice(0, -6), id: keyIdA, body: v2Secret, checksum: token.slice(-6), limit: v2Limit })),
    { token: `${TOKEN_PREFIX}${keyIdB}_${vkSecret}`, id: keyIdB, body: vkSecret, checksum: '', limit: vkLimit }];
  for (const { token, id, body, checksum, limit } of formats) {
    const over = limit + 1;
    // Every run one past the limit, at every offset, alone and echoed, and the body's tail before the checksum.
    const hidden = [body, `${id}_${body}`, body.slice(1), ...runs(body, over), ...runs(body, over).map((run) => `see ${run} again`), `${body.slice(-over)}${checksum}`];
    // Every run at the limit prints, also when the checksum follows it or stands beside it: the checksum counts as known.
    const shown = [`${id} ${body.slice(0, limit)}`, ...runs(body, limit), `${body.slice(-limit)}${checksum}`, `${body.slice(0, limit)} ${checksum}`];
    // Known as the caller's bearer, or learned from the reply under a secret name or in free text.
    for (const [sources, known] of [[{}, [token]], [{ reply: { token } }, []], [{ reply: { note: `issued ${token}` } }, []]] as const) {
      const masker = createMasker({ ...sources }, known);
      const label = `${token.slice(0, 6)}${token.length} ${JSON.stringify(sources).slice(0, 14)}`;
      assert.deepEqual(alone(masker, [...shown, ...hidden]), [...shown, ...hidden.map(() => maskedValue)], label);
      const masked = masker.mask({ row: { keyName: body }, [body.slice(5, 5 + over)]: 1 }) as Record<string, unknown>;
      assert.deepEqual([masked.row, Object.keys(masked).at(-1)], [{ keyName: maskedValue }, maskedValue], label);
      assert.deepEqual([masker.echoes(`x${body.slice(3, 3 + over)}x`), masker.echoes(body.slice(3, 3 + limit)), masker.limit], [true, false, null], label);
    }
    // The token, a prefixed preview and the gateway's own preview still mask by their prefix.
    const prefix = token.slice(0, token.indexOf(id) + id.length);
    for (const keyName of [token, `${prefix}_${body.slice(0, limit)}`, `${prefix}_…`]) {
      assert.deepEqual(maskOutput({ row: { keyName } }), { row: { keyName: maskedValue } }, keyName.slice(0, 6));
    }
    // A body matching no known or learned token is opaque, so it prints.
    assert.deepEqual(maskOutput({ row: { keyName: body } }), { row: { keyName: body } });
  }
});

test('one masking call counts the unique body positions its whole output shows, in runs of the shortest counted fragment or more', () => {
  const token = formatAccessToken('ik', keyIdA, v2Secret);
  const other = base62Of('synthetic-other-body');
  for (const masker of [createMasker({}, [token, formatAccessToken('mk', keyIdB, other)]),
    createMasker({ reply: { notes: [`issued ${token}`, `issued ${formatAccessToken('mk', keyIdB, other)}`] } })]) {
    const body = v2Secret;
    const tail = body.length - v2Limit;
    // A head and a tail at the limit in one value show twice the limit.
    assert.ok(covered([0, v2Limit], [tail, body.length]) > v2Limit);
    assert.deepEqual(alone(masker, [`${body.slice(0, v2Limit)}…${body.slice(tail)}`]), [maskedValue]);
    // Two fragments of the shortest counted length show no more than the limit.
    assert.ok(covered([0, fragmentLength], [30, 30 + fragmentLength]) <= v2Limit);
    const pair = `${body.slice(0, fragmentLength)} … ${body.slice(30, 30 + fragmentLength)}`;
    assert.deepEqual(alone(masker, [pair]), [pair]);
    // Fragments one shorter are not counted: six of them print, in separate fields or reordered in one value.
    const pieces = Array.from({ length: 6 }, (_, k) => body.slice(k * (fragmentLength - 1), (k + 1) * (fragmentLength - 1)));
    const reordered = pieces.toReversed().join(' ');
    assert.deepEqual(masker.mask({ pieces, reordered }), { pieces, reordered });
    // Three fragments of the shortest counted length in separate fields add up past the limit, so all three mask.
    const three = [[0, fragmentLength], [15, 15 + fragmentLength], [30, 30 + fragmentLength]] as [number, number][];
    assert.ok(covered(...three) > v2Limit);
    assert.deepEqual(masker.mask({ three: three.map(([start, end]) => body.slice(start, end)) }), { three: three.map(() => maskedValue) });
    // Across fields, the earlier one included, while another token's fragment at its limit and neutral text print.
    const early: [number, number] = [0, 12];
    const late: [number, number] = [20, 32];
    assert.ok(covered(early, late) > v2Limit && covered(early) <= v2Limit && covered(late) <= v2Limit);
    assert.deepEqual(masker.mask({ first: { name: body.slice(...early) }, other: other.slice(0, v2Limit), note: 'Build bot', last: [`see ${body.slice(...late)}`] }),
      { first: { name: maskedValue }, other: other.slice(0, v2Limit), note: 'Build bot', last: [maskedValue] });
    // Repeated and overlapping copies of the same positions count once.
    const copies = [body.slice(3, 19), body.slice(5, 17), body.slice(3, 19), `copy ${body.slice(10, 19)}`];
    assert.ok(covered([3, 19], [5, 17], [10, 19]) === v2Limit);
    assert.deepEqual(masker.mask({ copies, again: copies[1] }), { copies, again: copies[1] });
    // Nothing carries over between calls of one masker or between maskers.
    assert.deepEqual([masker.mask({ name: body.slice(...early) }), masker.mask({ name: body.slice(...late) })],
      [{ name: body.slice(...early) }, { name: body.slice(...late) }]);
    assert.equal(masker.limit, null);
  }
  for (const range of [[0, 12], [20, 32]] as [number, number][]) {
    assert.deepEqual(maskOutput({ name: v2Secret.slice(...range) }, [token]), { name: v2Secret.slice(...range) });
  }
  // A tokedex_vk_ body is counted the same way against its own limit.
  const vkToken = `${TOKEN_PREFIX}${keyIdB}_${vkSecret}`;
  assert.ok(covered([0, 11], [20, 30]) === vkLimit && covered([0, 11], [20, 31]) === vkLimit + 1);
  assert.deepEqual(maskOutput({ a: vkSecret.slice(0, 11), b: vkSecret.slice(20, 30) }, [vkToken]), { a: vkSecret.slice(0, 11), b: vkSecret.slice(20, 30) });
  assert.deepEqual(maskOutput({ a: vkSecret.slice(0, 11), b: vkSecret.slice(20, 31) }, [vkToken]), { a: maskedValue, b: maskedValue });
});

test('tokens add one alias each, so a masker learns a thousand and still finds a run of each', () => {
  const tokens = Array.from({ length: 1000 }, (_, n) => formatAccessToken('ik', keyIdA, base62Of(`synthetic-many-${n}`)));
  const masker = createMasker({ notes: tokens.map((token) => `issued ${token}`) });
  const [first, last] = [tokens[0]!.slice(-49, -6), tokens[999]!.slice(-49, -6)];
  assert.deepEqual([masker.mask({ names: ['Build bot', `see ${first.slice(0, v2Limit + 1)}`, last.slice(20, 20 + v2Limit)] }), masker.limit],
    [{ names: ['Build bot', maskedValue, last.slice(20, 20 + v2Limit)] }, null]);
  assert.deepEqual([masker.mask({ names: [last.slice(20, 21 + v2Limit)] }), masker.limit], [{ names: [maskedValue] }, null]);
});

test('a re-spaced or regrouped copy of a token\'s body masks; a preview at the limit prints and a broken pair of runs at the limit masks', () => {
  const v2Token = formatAccessToken('mk', keyIdA, v2Secret);
  const vkToken = `${TOKEN_PREFIX}${keyIdB}_${vkSecret}`;
  for (const [token, id, body, limit, sources, known] of [[v2Token, keyIdA, v2Secret, v2Limit, {}, [v2Token]],
    [vkToken, keyIdB, vkSecret, vkLimit, { reply: { note: `issued ${vkToken}` } }, []]] as const) {
    const masker = createMasker(sources, known);
    const copies = [...[' ', '-', '%20', '_'].map((separator) => [body.slice(0, 21), body.slice(21, 42), body.slice(42)].join(separator)),
      body.match(/.{1,8}/gu)!.join(' '), `${body.slice(0, limit)} ${body.slice(limit, 2 * limit)}`,
      // Two runs at the limit either side of a dropped character show twice the limit together.
      `${body.slice(0, limit)} ${body.slice(limit + 1, 2 * limit + 1)}`];
    const hidden = copies.flatMap((copy) => [copy, `see ${copy} again`]);
    // A preview at the limit after the key id prints: the key id is not part of the body.
    const shown = [`ik_${id}_${body.slice(0, limit)}`, 'Build bot'];
    assert.deepEqual(alone(masker, [...hidden, ...shown]), [...hidden.map(() => maskedValue), ...shown], token.slice(0, 6));
    // With its tokedex_ prefix the preview still masks by that prefix, but the run check alone passes it.
    assert.deepEqual([masker.echoes(`${token.slice(0, token.indexOf(id) + id.length)}_${body.slice(0, limit)}`), masker.limit], [false, null]);
  }
});


test('a v2 run at the limit beside the token\'s checksum prints and one past it masks; the checksum alone is never learned', () => {
  const token = formatAccessToken('mk', keyIdA, v2Secret);
  const checksum = token.slice(-6);
  // The whole token is an alias, known or learned; its checksum alone is not.
  for (const masker of [createMasker({}, [token]), createMasker({ reply: { note: `issued ${token}` } })]) {
    const names = [`${v2Secret.slice(0, v2Limit)} ${checksum}`, checksum, `${v2Secret.slice(0, v2Limit + 1)} ${checksum}`, `see ${token} again`];
    assert.deepEqual([alone(masker, names), masker.limit], [[names[0], checksum, maskedValue, maskedValue], null]);
  }
});

test('a shared counted exposure masks every part of one output once the parts together show too much, the cursor included', () => {
  const token = formatAccessToken('mk', keyIdA, v2Secret);
  const [head, tail] = [v2Secret.slice(0, v2Limit), v2Secret.slice(43 - v2Limit)];
  assert.ok(covered([0, v2Limit], [43 - v2Limit, 43]) > v2Limit);
  const counted = () => createMasker({}, [token], { exposure: { mode: 'counted', bodies: new Map() } });
  // Counted once, then masked: both parts mask, the earlier one included.
  const masker = counted();
  for (const name of [head, tail]) masker.mask({ name });
  assert.deepEqual([masker.mask({ name: head }), masker.mask({ name: tail }), masker.limit], [{ name: maskedValue }, { name: maskedValue }, null]);
  // A cursor counts too: one that takes the body past the limit refuses, and masks what it pushed over.
  const paged = counted();
  paged.mask({ name: head });
  assert.equal(paged.echoes(tail), true);
  assert.deepEqual(paged.mask({ name: head }), { name: maskedValue });
  // Within the limit everything prints, and without a shared exposure each call counts alone.
  const within = counted();
  const [early, late] = [v2Secret.slice(0, fragmentLength), v2Secret.slice(30, 30 + fragmentLength)];
  for (const name of [early, late]) within.mask({ name });
  assert.deepEqual([within.mask({ name: early }), within.mask({ name: late }), within.echoes(late)], [{ name: early }, { name: late }, false]);
  const alone = createMasker({}, [token]);
  assert.deepEqual([alone.mask({ name: head }), alone.mask({ name: tail })], [{ name: head }, { name: tail }]);
});

test('a shared printed exposure keeps what earlier calls printed within the limit and never masks it after the fact', () => {
  const token = formatAccessToken('mk', keyIdA, v2Secret);
  const [head, tail] = [v2Secret.slice(0, v2Limit), v2Secret.slice(43 - v2Limit)];
  const bodies = new Map<string, { readonly limit: number; readonly shown: Uint8Array }>();
  // A fresh masker per frame, as a stream masks each frame with that frame's own aliases.
  const frame = (name: string) => createMasker({ frame: name }, [token], { exposure: { mode: 'printed', bodies } }).mask({ name });
  assert.deepEqual(frame(head), { name: head });
  assert.deepEqual(frame(tail), { name: maskedValue });
  // Positions already printed print again; masked ones were not recorded, so they still mask.
  assert.deepEqual([frame(head), frame(tail), frame(v2Secret.slice(2, 12))], [{ name: head }, { name: maskedValue }, { name: v2Secret.slice(2, 12) }]);
  // In one frame that does go past the limit, a repeat of printed positions still prints beside the value that masks.
  assert.deepEqual(createMasker({}, [token], { exposure: { mode: 'printed', bodies } }).mask({ again: head, next: tail }), { again: head, next: maskedValue });
  // Pieces shorter than the shortest counted fragment are never counted.
  const pieces = Array.from({ length: 6 }, (_, k) => v2Secret.slice(k * (fragmentLength - 1), (k + 1) * (fragmentLength - 1)));
  assert.deepEqual(pieces.map(frame), pieces.map((name) => ({ name })));
  assert.equal(covered([0, v2Limit]), [...bodies.get(v2Secret)!.shown].filter((on) => on === 1).length);
  // A body learned in one frame is still tracked in a later frame that does not carry it.
  const learned = base62Of('synthetic-stream-learned');
  const issued = formatAccessToken('ik', keyIdB, learned);
  assert.deepEqual(createMasker({ note: `issued ${issued}` }, [], { exposure: { mode: 'printed', bodies } }).mask({ name: learned.slice(0, v2Limit) }),
    { name: learned.slice(0, v2Limit) });
  assert.deepEqual(createMasker({}, [], { exposure: { mode: 'printed', bodies } }).mask({ name: learned.slice(43 - v2Limit) }), { name: maskedValue });
});

test('a shared exposure past the secret-count limit fails closed instead of forgetting a body', () => {
  const bodies = new Map<string, { readonly limit: number; readonly shown: Uint8Array }>();
  const batch = (from: number) => Array.from({ length: 600 }, (_, n) => `issued ${formatAccessToken('ik', keyIdA, base62Of(`synthetic-cap-${from + n}`))}`);
  const first = createMasker({ notes: batch(0) }, [], { exposure: { mode: 'printed', bodies } });
  assert.deepEqual([first.mask({ name: 'Build bot' }), first.limit, bodies.size], [{ name: 'Build bot' }, null, 600]);
  const kinds: string[] = [];
  const second = createMasker({ notes: batch(600) }, [], { exposure: { mode: 'printed', bodies }, onLimit: (kind) => kinds.push(kind) });
  assert.deepEqual([second.mask({ name: 'Build bot' }), kinds, bodies.size], [maskedValue, ['secret count'], 600]);
});

test('a 1 MiB reply and its projection, masked with a known v2 bearer and a learned token, stay within the work budget', () => {
  const bearer = formatAccessToken('mk', keyIdA, v2Secret);
  const learned = formatAccessToken('ik', keyIdB, base62Of('synthetic-large-learned'));
  const rows = Array.from({ length: 3400 }, (_, n) => ({ id: `row-${n}`, name: `Build bot ${n}`,
    description: `Nightly synthetic job ${n} ${'renders the weekly reports for the team, '.repeat(5)}` }));
  const request = { method: 'GET', path: '/control/v1/inference-keys' };
  const response = { object: 'list', data: rows, note: `issued ${learned}` };
  const size = Buffer.byteLength(JSON.stringify(response));
  assert.ok(size > 900 * 1024 && size <= 1024 * 1024, String(size));
  const kinds: string[] = [];
  const masked = maskOutput({ request, response, output: { rows } }, [bearer], { requestRoot: request, onLimit: (kind) => kinds.push(kind) });
  assert.deepEqual(kinds, []);
  // Compared as text: a diff of two 2 MiB objects would not fit in a failure message.
  assert.ok(JSON.stringify(masked) === JSON.stringify({ request, response: { ...response, note: maskedValue }, output: { rows } }));
});

test('a credential that names only a catalogue provider is public, and teaches no alias; any other credential still masks', () => {
  const masked = maskOutput({ customModels: [
    { publicModelId: 'team/server', credential: { provider: 'synthetic-provider' } },
    { publicModelId: 'team/hosted', provider: 'synthetic-provider' },
    { publicModelId: 'team/env', credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC' } },
    { publicModelId: 'team/odd', credential: { provider: 'Not A Provider Id!' } },
  ] }) as { customModels: Record<string, unknown>[] };
  assert.deepEqual(masked.customModels[0]!.credential, { provider: 'synthetic-provider' });
  assert.equal(masked.customModels[1]!.provider, 'synthetic-provider');
  assert.equal(masked.customModels[2]!.credential, maskedValue);
  assert.equal(masked.customModels[3]!.credential, maskedValue);
  // Beside any other name, the provider id is secret too, and masks wherever it shows.
  assert.deepEqual(maskOutput({ credential: { provider: 'synthetic-provider', environment: 'AA_OPERATOR_KEY_OTHER' }, provider: 'synthetic-provider' }),
    { credential: maskedValue, provider: maskedValue });
});
