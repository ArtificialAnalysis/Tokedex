import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { commandName } from './command-name.js';
import { configuredHost, environmentBearerHost, selectedProfile } from './connection.js';
import type { Environment } from './connection.js';
import { usageError } from './errors.js';
import { bearerConnection, requestResponse, requestUrl } from './http.js';
import { maskOutput, maskedValue } from './output-mask.js';
import type { MaskLimit } from './output-mask.js';
import type { ParsedCommand } from './parser.js';

const limit = 1024 * 1024;
const inputError = () => usageError('Request input must be bounded UTF-8 data.',
  'Use a regular file or redirected stdin (-); each input is limited to 1 MiB and stdin to 3 seconds. No input details are displayed.');

export async function readInput(path: string): Promise<string> {
  let bytes: Buffer;
  if (path === '-') {
    if (process.stdin.isTTY || process.stdin.readableEnded || process.stdin.destroyed) throw inputError();
    bytes = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []; let size = 0;
      const cleanup = () => {
        clearTimeout(timer); process.stdin.pause();
        process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('error', error);
      };
      const error = () => { cleanup(); reject(inputError()); };
      const data = (chunk: Buffer | string) => {
        size += Buffer.byteLength(chunk);
        if (size > limit) error(); else chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      };
      const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      const timer = setTimeout(error, 3000);
      process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', error);
      process.stdin.resume();
    });
  } else {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > limit) throw inputError();
        const buffer = Buffer.alloc(limit + 1);
        let size = 0;
        for (;;) {
          const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
          size += bytesRead;
          if (size > limit) throw inputError();
          if (bytesRead === 0) break;
        }
        bytes = buffer.subarray(0, size);
      } finally { await file.close(); }
    } catch { throw inputError(); }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw inputError(); }
}

function fieldParts(raw: string): { key: string; parts: string[]; value: string } {
  const equal = raw.indexOf('=');
  const key = raw.slice(0, equal);
  if (equal < 1 || !/^[A-Za-z_][A-Za-z0-9_-]*(?:\[[A-Za-z_][A-Za-z0-9_-]*\])*(?:\[\])?$/u.test(key)) {
    throw usageError('Fields require key=value with optional nested [key] or final [] array notation.');
  }
  const parts = key.replaceAll(']', '').split('[');
  if (parts.length > 8 || parts.some((part) => ['__proto__', 'constructor', 'prototype'].includes(part))) throw usageError('Invalid field key.');
  return { key, parts, value: raw.slice(equal + 1) };
}

async function fieldValue(value: string): Promise<unknown> {
  if (value.startsWith('@')) return readInput(value.slice(1));
  if (['true', 'false', 'null'].includes(value)) return JSON.parse(value) as unknown;
  if (/^-?(?:0|[1-9]\d*)$/u.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return value;
}

function assignField(target: Record<string, unknown>, parts: string[], value: unknown): void {
  const key = parts[0]!;
  if (parts.length === 1) { target[key] = value; return; }
  if (parts.length === 2 && parts[1] === '') {
    const previous = target[key];
    if (previous !== undefined && !Array.isArray(previous)) throw usageError('Conflicting field shapes.');
    target[key] = [...(Array.isArray(previous) ? previous as unknown[] : []), value];
    return;
  }
  const previous = target[key];
  if (previous !== undefined && (previous === null || typeof previous !== 'object' || Array.isArray(previous))) throw usageError('Conflicting field shapes.');
  const nested = (previous ?? {}) as Record<string, unknown>;
  target[key] = nested;
  assignField(nested, parts.slice(1), value);
}

/** Generic dispatch masks JSON before every public output path, including previews and jq. */
export async function api(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const method = parsed.arguments[0]!;
  const path = parsed.arguments[1]!;
  requestUrl('https://origin.invalid', path);
  const input = parsed.values.get('input');
  const fields = (parsed.values.get('field') ?? []) as readonly string[];
  const entries = fields.map(fieldParts);
  const read = ['GET', 'HEAD'].includes(method);
  const queryFields = read || typeof input === 'string';
  const bodyPresent = typeof input === 'string' || (!read && fields.length > 0);
  const dryRun = parsed.values.get('dry-run') === true;
  if (read && typeof input === 'string') throw usageError('GET and HEAD do not accept an input body.', 'Use --field for query parameters.');
  // A preview resolves only requested connection metadata, never saved custody.
  const connection = dryRun ? undefined : bearerConnection(parsed, env);
  let source: Record<string, unknown>;
  if (dryRun) {
    selectedProfile(parsed, env);
    const host = env.TOKEDEX_TOKEN !== undefined ? environmentBearerHost(parsed, env) : configuredHost(parsed, env);
    source = { origin: host?.origin ?? null };
  } else source = connection!.source;
  const known = [connection?.token ?? env.TOKEDEX_TOKEN ?? ''];
  let body: unknown;
  if (typeof input === 'string') {
    const text = await readInput(input);
    try { body = JSON.parse(text) as unknown; } catch { throw usageError('The input body must be JSON.'); }
  }
  const url = requestUrl(connection?.source.origin ?? 'https://origin.invalid', path);
  const object: Record<string, unknown> = {};
  for (const entry of entries) {
    const value = await fieldValue(entry.value);
    if (queryFields) url.searchParams.append(entry.key, value === null ? 'null' : String(value));
    else assignField(object, entry.parts, value);
  }
  if (!queryFields && entries.length > 0) body = object;
  if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > limit) throw usageError('The request body exceeds 1 MiB.');
  const route = `${url.pathname}${url.search}`;
  const request = { method, path: route, body: body ?? null, bodyPresent };
  let maskNotice: string | null = null;
  const onLimit = (kind: MaskLimit) => { maskNotice = `Output masked because the ${kind} limit was reached.`; };
  // Provenance is a CLI-owned envelope, not a source of response secret aliases.
  const safeSource = maskOutput(source, known, { knownOnly: true, onLimit });
  if (dryRun) {
    const masked = maskOutput({ request }, known, { requestRoot: request, onLimit });
    const output = masked !== null && typeof masked === 'object' ? masked as Record<string, unknown> : null;
    return { request: output?.request ?? maskedValue, response: null, source: safeSource,
      preview: { applied: false, authoritative: false, basis: 'unavailable',
        limitations: ['No HTTP request or saved-credential lookup was performed. Explicit input files/stdin were read. Authentication and gateway acceptance are unverified.',
          ...(maskNotice === null ? [] : [maskNotice])] } };
  }
  const response = await requestResponse(connection!, route, { method, ...(body === undefined ? {} : { body }) });
  // Collect named secrets from both sides before scrubbing either: an echoed
  // request secret must not escape under an innocent response field name.
  const masked = maskOutput({ request, response: response.body }, known, { requestRoot: request, onLimit });
  const output = masked !== null && typeof masked === 'object' ? masked as Record<string, unknown> : null;
  const safeRequest = output?.request;
  let notice: string | null = response.bodyFormat === 'withheld'
    ? 'Non-JSON or unreadable response body withheld; no response headers are displayed.' : null;
  if (maskNotice !== null) notice = maskNotice;
  const revealingRoute = /^\/control\/v1\/(?:inference-keys(?:\/[^/]+\/(?:rotate|pickup))?|management-keys(?:\/[^/]+\/rotate)?|playground-keys|users\/[^/]+\/(?:deprovision|password-reset)|invites(?:\/[^/]+\/regenerate)?)$/u;
  if (method === 'POST' && revealingRoute.test(url.pathname) && response.bodyFormat === 'json' &&
    JSON.stringify(response.body) !== JSON.stringify(output?.response)) {
    const delivery = url.pathname === '/control/v1/inference-keys'
      ? `Use ${commandName} api-keys create --token-file <new-file> or --secretless for credential delivery; ` : '';
    notice = `${notice === null ? '' : `${notice} `}Credentials are masked. ${delivery}This output cannot recover the credential; do not repeat an accepted write to recover it.`;
  }
  return {
    request: safeRequest !== null && typeof safeRequest === 'object'
      ? { ...safeRequest, body: null, bodyWithheld: bodyPresent } : maskedValue,
    response: {
      status: response.status,
      body: output !== null && Object.hasOwn(output, 'response')
        ? output.response : (response.bodyFormat === 'json' ? maskedValue : null),
      bodyWithheld: response.bodyFormat === 'withheld', notice,
    },
    source: safeSource, preview: null,
  };
}
