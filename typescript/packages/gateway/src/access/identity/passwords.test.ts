// Password hashing, its pepper's custody and the password policy, as units.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { AccessApiError } from '../contract/index.js';
import { PASSWORD_PEPPER_FILE, ensurePepperIn, parsePepperRing, passwordPepper } from './password-pepper.js';
import { assertPasswordAcceptable, passwordProblem } from './password-policy.js';
import { PASSWORD_SCRYPT_PARAMS, createPasswordHasher, parsePhc } from './passwords.js';

const CHEAP = { ln: 4, r: 8, p: 1 } as const;
const ONE = parsePepperRing('1:' + 'c'.repeat(64), 'test');

describe('password hashing', () => {
  it('stores scrypt in PHC form, naming the pepper version and parameters', async () => {
    const hasher = createPasswordHasher({ pepper: ONE, params: CHEAP, forTests: true });
    const { phc, pepperVersion } = await hasher.hash('a long enough passphrase');
    assert.equal(pepperVersion, 1);
    assert.match(phc, /^\$scrypt\$v=1\$ln=4,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    assert.equal(await hasher.verify('a long enough passphrase', phc), true);
    assert.equal(await hasher.verify('a long enough passphrasE', phc), false);
    // NFKC: the same password typed as compatibility characters.
    const fullWidth = await hasher.hash('ｐａｓｓｐｈｒａｓｅ　ｗｉｄｅ');
    assert.equal(await hasher.verify('passphrase wide', fullWidth.phc), true);
  });

  it('defaults to ln=16, r=8, p=2, and refuses anything weaker outside tests', async () => {
    assert.deepEqual(PASSWORD_SCRYPT_PARAMS, { ln: 16, r: 8, p: 2 });
    assert.throws(() => createPasswordHasher({ pepper: ONE, params: CHEAP }), /below the floor/);
    const production = createPasswordHasher({ pepper: ONE });
    // A stored hash cannot talk the gateway down to cheap work.
    const weak = await createPasswordHasher({ pepper: ONE, params: CHEAP, forTests: true }).hash('a long enough passphrase');
    assert.equal(parsePhc(weak.phc, 16), undefined);
    assert.equal(await production.verify('a long enough passphrase', weak.phc), false);
    assert.equal(production.needsRehash(weak.phc), true);
  });

  it('keys every hash with the pepper, and moves to a newer pepper at the next sign-in', async () => {
    const old = createPasswordHasher({ pepper: ONE, params: CHEAP, forTests: true });
    const { phc } = await old.hash('rotate me later please');
    const otherPepper = createPasswordHasher({ pepper: parsePepperRing('1:' + 'd'.repeat(64), 'test'), params: CHEAP, forTests: true });
    assert.equal(await otherPepper.verify('rotate me later please', phc), false, 'without the pepper the hash is useless');
    const rotated = createPasswordHasher({ pepper: parsePepperRing(`1:${'c'.repeat(64)}\n2:${'e'.repeat(64)}`, 'test'), params: CHEAP, forTests: true });
    assert.equal(await rotated.verify('rotate me later please', phc), true);
    assert.equal(rotated.needsRehash(phc), true);
    const renewed = await rotated.hash('rotate me later please');
    assert.match(renewed.phc, /^\$scrypt\$v=2\$/);
    assert.equal(rotated.needsRehash(renewed.phc), false);
  });

  it('costs an absent password what a wrong one costs, and never verifies it', async () => {
    const hasher = createPasswordHasher({ pepper: ONE, params: CHEAP, forTests: true });
    assert.equal(await hasher.verify('anything at all here', null), false);
    assert.equal(await hasher.verify('anything at all here', 'not a phc string'), false);
  });

  it('runs at most two hashes at once and refuses beyond its queue with 503 busy', async () => {
    const hasher = createPasswordHasher({ pepper: ONE, params: { ln: 10, r: 8, p: 1 }, forTests: true, maxConcurrent: 2, maxQueued: 3 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => hasher.hash('queue up behind me please')));
    const busy = results.filter((result) => result.status === 'rejected');
    assert.equal(busy.length, 3);
    for (const result of busy) {
      const reason = (result as PromiseRejectedResult).reason as AccessApiError;
      assert.equal(reason.code, 'busy');
      assert.equal(reason.status, 503);
    }
  });

  it('hasher-lanes: guesses at made-up addresses take no place from real ones, and known people are served first', async () => {
    const slept: number[] = [];
    const hasher = createPasswordHasher({ pepper: ONE, params: { ln: 10, r: 8, p: 1 }, forTests: true, maxConcurrent: 2, maxQueued: 3, sleep: async (ms) => { slept.push(ms); } });
    const { phc } = await hasher.hash('correct horse staple lantern');
    // 66 sign-ins as nobody: one dummy hash at a time, the rest wait a hash's time, and none is refused.
    const flood = Array.from({ length: 66 }, (_, index) => hasher.verify(`bogus-${index}`, null));
    assert.equal(await hasher.verify('correct horse staple lantern', phc), true, 'the owner is not turned away');
    assert.deepEqual(await Promise.all(flood), Array.from({ length: 66 }, () => false));
    assert.equal(slept.length, 65, 'every dummy attempt but the one running waited instead of queueing');
    assert.ok(slept.every((ms) => ms > 0));

    // Wrong guesses at a real account fill the unknown lane; a known person still goes first.
    const serial = createPasswordHasher({ pepper: ONE, params: { ln: 10, r: 8, p: 1 }, forTests: true, maxConcurrent: 1, maxQueued: 3 });
    const finished: string[] = [];
    const guesses = Array.from({ length: 4 }, (_, index) => serial.verify(`guess-${index}`, phc).then(() => finished.push(`guess-${index}`)));
    const overflow = await serial.verify('one guess too many', phc).then(() => 'ran', (error: unknown) => (error as AccessApiError).code);
    assert.equal(overflow, 'busy');
    const owner = serial.verify('correct horse staple lantern', phc, { lane: 'known' }).then((ok) => finished.push(`owner:${String(ok)}`));
    await Promise.all([...guesses, owner]);
    assert.deepEqual(finished, ['guess-0', 'owner:true', 'guess-1', 'guess-2', 'guess-3'], 'served as soon as the running hash ended, ahead of the queued guesses');
  });
});

describe('the password pepper\'s custody', () => {
  it('is its own file, created 0600 once and reused, never derived from the verifier root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-'));
    try {
      const first = ensurePepperIn(join(dir, 'auth'));
      const path = join(dir, 'auth', PASSWORD_PEPPER_FILE);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, 'auth')).mode & 0o777, 0o700);
      assert.match(readFileSync(path, 'utf8'), /^1:[0-9a-f]{64}\n$/);
      const again = ensurePepperIn(join(dir, 'auth'));
      assert.equal(again.current, 1);
      assert.deepEqual(again.key(1), first.key(1));
      // A root that changes does not change the pepper.
      const viaEnv = passwordPepper({ TOKEDEX_VERIFIER_ROOT_DIR: join(dir, 'auth'), TOKEDEX_VERIFIER_ROOT: 'f'.repeat(64) });
      assert.deepEqual(viaEnv.key(1), first.key(1));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses malformed material instead of replacing it, and never echoes it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-'));
    try {
      writeFileSync(join(dir, PASSWORD_PEPPER_FILE), 'not-a-pepper-secret-value\n', { mode: 0o600 });
      assert.throws(() => ensurePepperIn(dir), (error: unknown) => error instanceof Error && !error.message.includes('not-a-pepper-secret-value') && /pepper/.test(error.message));
      assert.throws(() => passwordPepper({ TOKEDEX_PASSWORD_PEPPER: 'short' }), /TOKEDEX_PASSWORD_PEPPER/);
      assert.throws(() => parsePepperRing(`1:${'a'.repeat(64)},1:${'b'.repeat(64)}`, 'test'), /twice/);
      assert.equal(passwordPepper({ TOKEDEX_PASSWORD_PEPPER: 'a'.repeat(64) }).current, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says why its directory could not be made, not only that it could not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-'));
    try {
      const blocker = join(dir, 'not-a-directory');
      writeFileSync(blocker, 'x');
      assert.throws(() => ensurePepperIn(join(blocker, 'auth')), (error: unknown) => {
        assert.ok(error instanceof Error && error.cause instanceof Error);
        assert.match(error.message, /^Could not create .*auth: .+\. The password pepper keys every stored password/);
        assert.ok(error.message.includes(error.cause.message), 'the cause is in the message');
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the password policy', () => {
  const context = { minLength: 8, email: 'sam.rivera@example.test', displayName: 'Sam Rivera' };
  it('asks for length, not composition', () => {
    assert.equal(passwordProblem('four random words here', context), undefined);
    assert.equal(passwordProblem('blue fox', context), undefined, 'eight characters are enough by default');
    assert.match(passwordProblem('bluefox', context) ?? '', /at least 8/);
    assert.match(passwordProblem('x'.repeat(257), context) ?? '', /at most 256/);
    assert.equal(passwordProblem('ｗｉｄｅ ｗｏｒｄｓ ｏｎｌｙ', context), undefined, 'counted after NFKC');
  });

  it('refuses the passwords every list starts with, and what the account gives away', () => {
    for (const weak of ['password', 'Password1', 'qwerty123', 'iloveyou', '12345678', '87654321', '11111111', 'p@ssw0rd', 'pass-pass', 'password1234', 'qwertyuiop123', '111111111111', 'abcdefghijklm', 'aaaaaaaaaaaaaa', 'sam.rivera is my password', 'rivera-rivera-rivera', 'my Tokedex secret']) {
      assert.notEqual(passwordProblem(weak, context), undefined, weak);
    }
    assert.equal(passwordProblem('password1234', { ...context, blocklist: false }), undefined, 'the list can be turned off');
    assert.throws(() => assertPasswordAcceptable('password1234', context), (error: unknown) => error instanceof AccessApiError && error.code === 'weak_password');
  });

  it('refuses the Tokedex name regardless of case or Unicode width', () => {
    for (const password of ['my tokedex secret', 'my ToKeDeX secret', 'my ｔｏｋｅｄｅｘ secret']) {
      assert.equal(passwordProblem(password, context), 'a password must not contain the product name');
    }
  });


  it('says the install\'s own minimum, never the default one, once an Owner raises it', () => {
    const raised = { ...context, minLength: 16 };
    assert.throws(() => assertPasswordAcceptable('river-lamp-oak', raised), (error: unknown) => {
      assert.ok(error instanceof AccessApiError && error.code === 'weak_password');
      assert.equal(error.message, 'a password needs at least 16 characters. A few unrelated words make a strong one.');
      return true;
    });
    assert.throws(() => assertPasswordAcceptable('sam.rivera is my password', raised), (error: unknown) => {
      assert.ok(error instanceof AccessApiError && error.code === 'weak_password');
      assert.doesNotMatch(error.message, /\d/, 'a password long enough is not told a length');
      return true;
    });
  });

  it('refuses with one sentence of what is wrong and what helps, naming the field', () => {
    const refusal = (password: string, param?: string): AccessApiError => {
      try {
        assertPasswordAcceptable(password, context, param);
      } catch (error) {
        assert.ok(error instanceof AccessApiError);
        return error;
      }
      assert.fail(`${password} was accepted`);
    };
    assert.equal(refusal('bluefox').message, 'a password needs at least 8 characters. A few unrelated words make a strong one.', 'the length is said once');
    assert.equal(refusal('abababab').message, 'that password is a simple run or repeat, such as 12345678 or abababab. A few unrelated words make a strong one.');
    assert.equal(refusal('password1234').message, 'that password is one of the first that attackers try. A few unrelated words make a strong one.');
    assert.equal(refusal('x'.repeat(257)).message, 'a password has at most 256 characters', 'no advice about words fixes a password that is too long');
    assert.equal(refusal('bluefox', 'newPassword').details.param, 'newPassword');
  });
});
