// What every control route shares, foundation and workspaces alike: reading a
// strict JSON body and query, and answering `no-store` JSON or a CSV download.
// A route that reveals a secret also gets `Pragma: no-cache`, from the gate,
// because its row says so.

import type { Context, TypedResponse } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { JSONParsed } from 'hono/utils/types';
import type { AccessJson } from '@tokedex/ports';
import { AccessApiError } from './errors.js';

export function invalid(param: string, message: string): AccessApiError {
  return new AccessApiError('validation_failed', message, { param });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A request's JSON object body; an empty body reads as `{}`. It is a plain
 * `object`, so no field of it can be read until `onlyFields` has refused the
 * ones its route doesn't take.
 */
export async function jsonBody(c: Context): Promise<object> {
  const text = await c.req.text();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw invalid('body', 'request body must be valid JSON');
  }
  if (!isRecord(parsed)) throw invalid('body', 'request body must be a JSON object');
  return parsed;
}

/**
 * Unknown fields are refused rather than ignored, so a misspelt restriction is
 * never silently dropped. `at` names a nested object's path, which prefixes
 * the refused field's `param` (`at.field`); absent or empty, it is the body.
 */
export function onlyFields(body: object, allowed: readonly string[], at = ''): asserts body is Record<string, unknown> {
  const stray = Object.keys(body).find((field) => !allowed.includes(field));
  if (stray !== undefined) throw invalid(at === '' ? stray : `${at}.${stray}`, `unknown field "${stray}"`);
}

/** A list's `limit` from the query: a whole number, at most `max`, or `fallback` when it isn't given. */
export function listLimit(raw: string | null, fallback: number, max: number): number {
  const limit = raw === null || raw === '' ? fallback : Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1) throw invalid('limit', 'limit must be a positive integer');
  return Math.min(max, limit);
}

type ObjectShape<Value> = { [Key in keyof Value as Key extends symbol ? never : Key]: JsonShape<Value[Key]> };
type ArrayElement<Value extends readonly unknown[]> = number extends Value['length'] ? JsonShape<Value[number]>
  : JsonShape<Value[number]> extends AccessJson ? AccessJson : JsonShape<Value[number]>;
type ArrayShape<Value extends readonly unknown[]> = Value extends unknown[] ? ArrayElement<Value>[] : readonly ArrayElement<Value>[];
// Interfaces need structural fields to match AccessJson's index signature.
// Stop at its existing recursive leaves; functions must remain non-JSON.
// Tuples need broad JSON elements: attached indices can extend their wire contents.
type JsonShape<Value> = [AccessJson] extends [Value] ? Value
  : Value extends Function ? Value
  : Value extends readonly unknown[] ? 'toJSON' extends keyof Value ? ObjectShape<Value> : ArrayShape<Value>
  : Value extends object ? ObjectShape<Value> : Value;
type ReplyBody<Body> = JsonShape<Body> extends AccessJson ? JsonShape<Body> : JSONParsed<Body>;

/** Keys, grants, principals and money are not for caches. */
export function send<const Body extends object>(c: Context, body: Body): Response & TypedResponse<ReplyBody<Body>, 200, 'json'>;
export function send<const Body extends object, Status extends ContentfulStatusCode>(c: Context, body: Body, status: Status): Response & TypedResponse<ReplyBody<Body>, Status, 'json'>;
export function send(c: Context, body: object, status: ContentfulStatusCode = 200): Response {
  c.header('Cache-Control', 'no-store');
  return c.json(body, status);
}

/** `?dryRun=true` answers what a change would do and writes nothing. */
export function dryRun(c: Context): boolean {
  const value = new URL(c.req.url).searchParams.get('dryRun');
  if (value !== null && value !== 'true' && value !== 'false') throw invalid('dryRun', 'dryRun is true or false');
  return value === 'true';
}

/** How far a cause chain is followed: a wrapper of a wrapper of the fault, and a little more. */
const CAUSE_DEPTH = 4;

/**
 * The messages of the errors behind `error` (its `cause`, that one's, and so
 * on), outermost first and bounded, skipping any a message before it already
 * carries (a wrapper that quotes its cause).
 */
export function errorCauses(error: unknown): readonly string[] {
  const causes: string[] = [];
  const seen = new Set<unknown>([error]);
  let told = error instanceof Error ? error.message : String(error);
  let next = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < CAUSE_DEPTH && next !== undefined && next !== null && !seen.has(next); depth += 1) {
    seen.add(next);
    const message = next instanceof Error ? next.message : String(next);
    if (message !== '' && !told.includes(message)) {
      causes.push(message);
      told += `: ${message}`;
    }
    next = next instanceof Error ? next.cause : undefined;
  }
  return causes;
}

/** A thrown value as an operator log line reads it: its message, then what caused it. */
export function describeError(error: unknown): string {
  return [error instanceof Error ? error.message : String(error), ...errorCauses(error)].join(': ');
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function isoOrNull(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : iso(ms);
}

// ── Reports ──────────────────────────────────────────────────────────────────

/** `?format=json|csv`, JSON when absent. */
export function reportFormat(c: Context): 'json' | 'csv' {
  const value = new URL(c.req.url).searchParams.get('format') ?? 'json';
  if (value !== 'json' && value !== 'csv') throw invalid('format', 'format is json or csv');
  return value;
}

/**
 * A download: never cached (it can hold another principal's amounts behind
 * the same URL) and never sniffed as anything but CSV. The caller builds or
 * checks `filename`, so the header cannot be split or spoofed.
 */
export function csvReply(c: Context, filename: string, body: string): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="${filename}"`);
  return c.body(body, 200);
}

const REPORT_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface ReportMonth {
  /** `YYYY-MM`. */
  readonly label: string;
  readonly start: number;
  /** Exclusive: the first of the next month. */
  readonly end: number;
}

export interface ReportMonthQuery {
  /** The month an absent value means. */
  readonly fallback: 'current' | 'previous';
  /** How a malformed value is refused: each route names its own parameter. */
  readonly param: string;
  readonly message: string;
}

/** A report period `YYYY-MM`, a calendar month in UTC. */
export function reportMonth(raw: string | null, now: number, query: ReportMonthQuery): ReportMonth {
  let year: number;
  let month: number;
  if (raw === null) {
    const today = new Date(now);
    year = today.getUTCFullYear();
    month = today.getUTCMonth() - (query.fallback === 'previous' ? 1 : 0);
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  } else {
    const match = REPORT_MONTH.exec(raw);
    if (match === null) throw invalid(query.param, query.message);
    year = Number(match[1]);
    month = Number(match[2]) - 1;
  }
  return { label: `${year}-${String(month + 1).padStart(2, '0')}`, start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
}
