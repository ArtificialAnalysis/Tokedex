import { GatewayError } from '@tokedex/engine';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export function clampLimit(limit: number): number {
  if (!Number.isFinite(limit) || Number.isNaN(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

// Parse a `limit` query param: absent → default; non-integer/≤0 → 400.
export function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new GatewayError('BadRequest', 'limit must be a positive integer');
  }
  return clampLimit(value);
}
