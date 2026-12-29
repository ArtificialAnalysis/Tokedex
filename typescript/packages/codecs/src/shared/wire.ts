// Wire-shape primitives shared by the provider canonical codecs.
//
// Not for `responses/public/`: its guards throw `WireParseError`
// with different message text on the public-ingress path.
import type { JsonValue } from '@tokedex/core/ir';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function object(value: unknown, path: string): Record<string, unknown> {
  if (!isObject(value)) throw new TypeError(`${path}: expected object`);
  return value;
}

export function string(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected string`);
  return value;
}

export function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Base64 of the text's UTF-8 bytes. */
export function base64FromUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** Strict UTF-8 text from base64; throws on malformed base64 or UTF-8. */
export function utf8FromBase64(data: string): string {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function snake(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function camel(key: string): string {
  return key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

/**
 * An object's own fields under their wire names, where a name with an underscore
 * is one already. What a field holds is copied as it is: a schema, a shell action
 * or an environment is spelled by whoever made it.
 */
export function ownFieldsToWire(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.includes('_') ? key : snake(key), entry]));
}

/** The Messages fields that hold JSON in the caller's own names, under their wire names. */
const CALLER_JSON: ReadonlySet<string> = new Set(['input', 'input_schema', 'input_examples', 'schema', 'configs']);

/** The Messages settings that hold names the API defines, at every depth but in that JSON. */
const MESSAGES_SETTINGS: ReadonlySet<string> = new Set([
  'system', 'tools', 'tool_choice', 'thinking', 'output_config', 'metadata', 'context_management', 'cache_control', 'container', 'mcp_servers', 'fallbacks',
]);

function settingToWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settingToWire);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(ownFieldsToWire(value)).map(([key, entry]) => [key, CALLER_JSON.has(key) ? entry : settingToWire(entry)]));
}

/** Raw Messages fields under their wire names. What one the API doesn't define holds is copied as it is. */
export function messagesFieldsToWire(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(ownFieldsToWire(value)).map(([key, entry]) => [key, MESSAGES_SETTINGS.has(key) ? settingToWire(entry) : entry]));
}

/** Renames at every depth, so only for a value whose every name the API defines. */
export function toWire(value: JsonValue): unknown {
  if (Array.isArray(value)) return value.map(toWire);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [snake(key), toWire(entry)]));
}

export function createFromWire(invalidMessage: string): (value: unknown) => JsonValue {
  return function fromWire(value: unknown): JsonValue {
    if (Array.isArray(value)) return value.map(fromWire);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [camel(key), fromWire(entry)]));
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
    throw new TypeError(invalidMessage);
  };
}
