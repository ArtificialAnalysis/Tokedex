// What a password must be, after NIST SP 800-63B: long enough, not one of the
// passwords every guessing list starts with, and not built from what an
// attacker already knows about the account. No composition rules and no
// expiry: those push people towards `Password1!` and a sticky note.
//
// The default minimum is 8 characters, NIST's floor for a password a person
// chooses; an Owner can raise it. The blocklist is local and short on purpose.
// Every entry is at least 8 characters, because shorter ones are refused by
// length already; it is the still-common patterns that length alone lets
// through. No password ever leaves the gateway to be checked against a breach
// service.

import { AccessApiError } from '../contract/index.js';

export const PASSWORD_MAX_LENGTH = 256;

/**
 * The advice a refusal ends with. It names no length: a refusal for length
 * already says the install's own minimum, and any other refusal is of a
 * password already long enough.
 */
const PASSWORD_ADVICE = 'A few unrelated words make a strong one.';

const COMMON_LONG_PASSWORDS: ReadonlySet<string> = new Set([
  // 8 to 11 characters: what the default minimum lets through.
  'password',
  'password1',
  'password12',
  'password123',
  'passw0rd',
  'p@ssw0rd',
  'p@ssword',
  'passpass',
  '12341234',
  '12121212',
  '123123123',
  '1q2w3e4r',
  '1q2w3e4r5t',
  '1qaz2wsx',
  'q1w2e3r4',
  'q1w2e3r4t5',
  'zaq12wsx',
  'qwertyui',
  'qwerty12',
  'qwerty123',
  'qwerty1234',
  'qwertyuiop',
  'qwe12345',
  'asdfghjk',
  'asdfghjkl',
  'zxcvbnm1',
  'abc12345',
  'abcd1234',
  'abc123456',
  'aa123456',
  'iloveyou',
  'iloveyou1',
  'iloveyou2',
  'sunshine',
  'sunshine1',
  'princess',
  'princess1',
  'football',
  'football1',
  'baseball',
  'baseball1',
  'superman',
  'superman1',
  'starwars',
  'whatever',
  'computer',
  'trustno1',
  'letmein1',
  'letmein123',
  'welcome1',
  'welcome123',
  'changeme',
  'changeme1',
  'admin123',
  'admin1234',
  'monkey123',
  'dragon123',
  'master123',
  'shadow123',
  'secret123',
  'hello123',
  'login123',
  // 12 and more: still common at any minimum an Owner might choose.
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456123456',
  '111111111111',
  '000000000000',
  'password1234',
  'password12345',
  'password123456',
  'passwordpassword',
  'password1password1',
  'qwertyuiop12',
  'qwertyuiop123',
  'qwertyuiopasdf',
  'qwerty123456',
  'qwertyqwerty',
  'asdfghjkl123',
  'asdfasdfasdf',
  'zxcvbnm12345',
  '1q2w3e4r5t6y',
  '1qaz2wsx3edc',
  'iloveyou1234',
  'iloveyouiloveyou',
  'letmein12345',
  'welcome12345',
  'welcomewelcome',
  'changeme1234',
  'administrator',
  'administrator1',
  'adminadminadmin',
  'trustno1trustno1',
  'football1234',
  'baseball1234',
  'superman1234',
  'princess1234',
  'sunshine1234',
  'monkey123456',
  'dragon123456',
  'abcdefghijkl',
  'abcdefgh1234',
  'abc123abc123',
  'correcthorsebatterystaple',
]);

function sequential(text: string): boolean {
  if (new Set(text).size <= 2) return true;
  let ascending = true;
  let descending = true;
  for (let index = 1; index < text.length; index += 1) {
    const step = text.charCodeAt(index) - text.charCodeAt(index - 1);
    if (step !== 1) ascending = false;
    if (step !== -1) descending = false;
  }
  return ascending || descending;
}

export interface PasswordPolicyContext {
  readonly minLength: number;
  readonly email?: string | null;
  readonly displayName?: string | null;
  /** The local list of common passwords; on unless an operator turned it off. */
  readonly blocklist?: boolean;
}

/** Why a password is refused, or undefined when it is acceptable. */
export function passwordProblem(password: string, context: PasswordPolicyContext): string | undefined {
  const text = password.normalize('NFKC');
  const length = [...text].length;
  if (length < context.minLength) return `a password needs at least ${context.minLength} characters`;
  if (length > PASSWORD_MAX_LENGTH) return `a password has at most ${PASSWORD_MAX_LENGTH} characters`;
  const lower = text.toLowerCase();
  const compact = lower.replace(/[\s._-]+/g, '');
  if (sequential(compact)) return 'that password is a simple run or repeat, such as 12345678 or abababab';
  if (context.blocklist !== false && (COMMON_LONG_PASSWORDS.has(lower) || COMMON_LONG_PASSWORDS.has(compact))) return 'that password is one of the first that attackers try';
  if (lower.includes('tokedex')) return 'a password must not contain the product name';
  const local = context.email?.slice(0, context.email.lastIndexOf('@')).toLowerCase();
  if (local !== undefined && local.length >= 3 && lower.includes(local)) return 'a password must not contain your email address';
  for (const part of (context.displayName ?? '').toLowerCase().split(/\s+/)) {
    if (part.length >= 3 && lower.includes(part)) return 'a password must not contain your name';
  }
  return undefined;
}

/**
 * The password, or a `weak_password` refusal whose message is one sentence
 * a person can act on: what is wrong, then the advice, except for a password
 * past the maximum, which no advice about words fixes.
 */
export function assertPasswordAcceptable(password: unknown, context: PasswordPolicyContext, param = 'password'): string {
  if (typeof password !== 'string') throw new AccessApiError('validation_failed', `${param} must be a string`, { param });
  const problem = passwordProblem(password, context);
  if (problem !== undefined) {
    const tooLong = [...password.normalize('NFKC')].length > PASSWORD_MAX_LENGTH;
    throw new AccessApiError('weak_password', tooLong ? problem : `${problem}. ${PASSWORD_ADVICE}`, { param });
  }
  return password;
}
