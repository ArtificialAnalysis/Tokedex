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

function scanSecretFreeArtifact(value: JsonValue, path: string, identifierContext: boolean): void {
  if (typeof value === 'string') {
    if (SECRET_VALUE.test(value) || (!identifierContext && looksLikeOpaqueCredential(value))) {
      throw new Error(`Secret-like value rejected at ${path}`);
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanSecretFreeArtifact(entry, `${path}[${String(index)}]`, identifierContext));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.replaceAll(/[^a-z0-9]/giu, '').toLowerCase();
    if (SECRET_KEY_NAMES.has(normalizedKey)) throw new Error(`Secret-bearing key rejected at ${path}.${key}`);
    scanSecretFreeArtifact(child, `${path}.${key}`, permitsOpaquePortableValue(key));
  }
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
  scanSecretFreeArtifact(value, path, false);
}
