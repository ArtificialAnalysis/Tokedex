// The request and reply primitives `client.ts` and the user-management
// modules share: the request specs their builders start from, and the
// tolerant narrowing their parsers read `unknown` JSON with. PURE and a leaf:
// no DOM, no fetch, no Node modules and no runtime imports, so any pure
// module may import it.

import type { RequestSpec } from './client.js';

export const JSON_HEADERS: Readonly<Record<string, string>> = { 'Content-Type': 'application/json' };

export function get(url: string): RequestSpec {
  return { url, method: 'GET', headers: {} };
}

/** What a read the dashboard repeats on its own says, on the rows the gateway lets it. */
export const PASSIVE_HEADER = 'X-TOKEDEX-Passive';

/**
 * A read repeated on its own, not asked for (a page left open, read again at
 * a check): the gateway reads the session without counting it as activity,
 * so the page still signs out when idle. Only a read: anything else is
 * returned unchanged.
 */
export function passiveRead(spec: RequestSpec): RequestSpec {
  return spec.method === 'GET' ? { ...spec, headers: { ...spec.headers, [PASSIVE_HEADER]: '1' } } : spec;
}

/** `?name=value&…` of the parameters that are set, or nothing: a request carries only the filters chosen. */
export function queryString(params: Readonly<Record<string, string | undefined>>): string {
  const parts = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '')
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

export function stableGatewayVersion(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(value)
    && value.split('.').every((part) => Number.isSafeInteger(Number(part)));
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The strings of an array, skipping anything else; nothing for a non-array. */
export function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
