import { WireParseError } from '../../shared/errors.js';
import type { JsonValue, JsonObject } from '@tokedex/core/ir';

export type ResponsesPublicWireRequest = Readonly<Record<string, unknown>>;

export type ResponsesPublicWireResponse = Readonly<Record<string, unknown>>;

export type ResponsesPublicWireEvent = Readonly<Record<string, unknown>>;

export function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WireParseError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new WireParseError(`${path}: expected a string`);
  return value;
}

export function finite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new WireParseError(`${path}: expected a finite number`);
  return value;
}

export function enumString<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  path: string,
): Values[number] {
  if (typeof value !== 'string' || !values.includes(value)) {
    throw new WireParseError(`${path}: expected one of ${values.join(', ')}`);
  }
  return value;
}

export function optionalEnumString<const Values extends readonly string[]>(
  source: Record<string, unknown>,
  key: string,
  values: Values,
  path: string,
  nullable = false,
): Values[number] | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return undefined;
  if (nullable && source[key] === null) return null;
  return enumString(source[key], values, path);
}

/** Validate JSON without rewriting caller-owned keys. */
export function exactJson(value: unknown, path = '$'): JsonValue {
  if (Array.isArray(value)) return value.map((entry, index) => exactJson(entry, `${path}[${index}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, exactJson(entry, `${path}.${key}`)]));
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new WireParseError(`${path}: expected finite JSON`);
}

export function exactObject(value: unknown, path: string): JsonObject {
  return exactJson(object(value, path), path) as JsonObject;
}

export function mapKnownKeys(
  value: Record<string, unknown>,
  mappings: Readonly<Record<string, string>>,
  path: string,
): JsonObject {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [mappings[key] ?? key, exactJson(entry, `${path}.${key}`)]));
}

export function mapKnownKeysToWire(
  value: Readonly<Record<string, unknown>>,
  mappings: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [mappings[key] ?? key, entry]));
}
