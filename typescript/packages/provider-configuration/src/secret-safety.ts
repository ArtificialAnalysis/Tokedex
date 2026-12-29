import type { JsonValue } from './canonical-json.js';

const SECRET_KEY_NAMES = new Set([
  'apikey',
  'authorization',
  'password',
  'secret',
  'token',
  'credentialvalue',
  'accesstoken',
  'secretaccesskey',
  'privatekey',
]);
const SECRET_VALUE = /(?:^|\s)(?:bearer|basic)\s+\S+|\b(?:sk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{12,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/iu;

function looksLikeOpaqueCredential(value: string): boolean {
  if (value.length < 32 || /\s/u.test(value)) return false;
  return /[a-z]/u.test(value) && /[A-Z]/u.test(value) && /[0-9]/u.test(value) && /[-_+/=]/u.test(value);
}

function permitsOpaquePortableValue(key: string): boolean {
  const normalized = key.replaceAll(/[^a-z0-9]/giu, '').toLowerCase();
  return normalized.endsWith('id') ||
    normalized.endsWith('ids') ||
    normalized.endsWith('identity') ||
    normalized.endsWith('path') ||
    normalized.endsWith('url') ||
    normalized === 'sourceurls' ||
    normalized === 'pathtemplate' ||
    normalized === 'origin';
}

type StringVerdict = 'clean' | 'opaque' | 'secret';
type KeyVerdict = 'plain' | 'identifier' | 'secret';

function judgeString(value: string): StringVerdict {
  return SECRET_VALUE.test(value) ? 'secret' : looksLikeOpaqueCredential(value) ? 'opaque' : 'clean';
}

function judgeKey(key: string): KeyVerdict {
  if (SECRET_KEY_NAMES.has(key.replaceAll(/[^a-z0-9]/giu, '').toLowerCase())) return 'secret';
  return permitsOpaquePortableValue(key) ? 'identifier' : 'plain';
}

interface SecretFinding {
  readonly message: string;
  readonly path: string;
}

/**
 * The first secret in document order. A document repeats a few thousand
 * strings and a few hundred keys many times over, so one scan judges each
 * distinct one once, and builds a path only for what it finds.
 */
function findSecret(root: JsonValue): SecretFinding | undefined {
  const strings = new Map<string, StringVerdict>();
  const keys = new Map<string, KeyVerdict>();
  const find = (value: JsonValue, identifierContext: boolean): SecretFinding | undefined => {
    if (typeof value === 'string') {
      let verdict = strings.get(value);
      if (verdict === undefined) strings.set(value, verdict = judgeString(value));
      return verdict === 'secret' || (verdict === 'opaque' && !identifierContext)
        ? { message: 'Secret-like value rejected', path: '' } : undefined;
    }
    if (value === null || typeof value !== 'object') return undefined;
    if (Array.isArray(value)) {
      for (const [index, entry] of (value as readonly JsonValue[]).entries()) {
        const found = find(entry, identifierContext);
        if (found !== undefined) return { ...found, path: `[${String(index)}]${found.path}` };
      }
      return undefined;
    }
    for (const [key, child] of Object.entries(value)) {
      let verdict = keys.get(key);
      if (verdict === undefined) keys.set(key, verdict = judgeKey(key));
      const found = verdict === 'secret' ? { message: 'Secret-bearing key rejected', path: '' } : find(child, verdict === 'identifier');
      if (found !== undefined) return { ...found, path: `.${key}${found.path}` };
    }
    return undefined;
  };
  return find(root, false);
}

/**
 * The explicit credential patterns alone (bearer, sk-, AKIA, AIza, eyJ and the rest), for a value
 * whose opaque shape a caller judges itself; it never relaxes assertSecretFreeArtifact.
 */
export function assertNoExplicitSecretToken(value: string, path: string): void {
  if (SECRET_VALUE.test(value)) throw new Error(`Secret-like value rejected at ${path}`);
}

/** Final build/runtime defence: portable artefacts may contain references, never credential values. */
export function assertSecretFreeArtifact(value: JsonValue, path = '$'): void {
  const found = findSecret(value);
  if (found !== undefined) throw new Error(`${found.message} at ${path}${found.path}`);
}
