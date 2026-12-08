export type JsonPrimitive = boolean | null | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

// Unicode mode treats a valid surrogate pair as one scalar outside this range.
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

function assertUnicodeScalarString(value: string, path: string): void {
  if (UNPAIRED_SURROGATE.test(value)) {
    throw new TypeError(`Canonical JSON rejects an unpaired surrogate at ${path}`);
  }
}

/**
 * This is the single runtime-JavaScript trust boundary for canonical encoding.
 * Zod validates parsed artefacts, but direct callers can still supply sparse,
 * cyclic, accessor-backed, or otherwise non-JSON objects.
 */
function validateJsonValue(value: unknown, path: string, ancestors: WeakSet<object>): asserts value is JsonValue {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    assertUnicodeScalarString(value, path);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`Canonical JSON cannot encode non-finite numbers at ${path}`);
    return;
  }
  if (typeof value !== 'object') throw new TypeError(`Canonical JSON cannot encode ${typeof value} at ${path}`);
  if (ancestors.has(value)) throw new TypeError(`Canonical JSON rejects cycles at ${path}`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const ownNames = Object.getOwnPropertyNames(value);
      if (ownNames.some((key) => key !== 'length' && (!/^(?:0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length))) {
        throw new TypeError(`Canonical JSON rejects array properties at ${path}`);
      }
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new TypeError(`Canonical JSON rejects sparse arrays at ${path}`);
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
          throw new TypeError(`Canonical JSON rejects accessors or hidden properties at ${path}[${String(index)}]`);
        }
        validateJsonValue(value[index], `${path}[${String(index)}]`, ancestors);
      }
      return;
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`Canonical JSON requires a plain object at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError(`Canonical JSON rejects symbol keys at ${path}`);
    }
    const enumerableKeys = Object.keys(value);
    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length !== enumerableKeys.length) {
      throw new TypeError(`Canonical JSON rejects hidden properties at ${path}`);
    }
    for (const key of enumerableKeys) {
      assertUnicodeScalarString(key, `${path} key`);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
        throw new TypeError(`Canonical JSON rejects accessors or hidden properties at ${path}.${key}`);
      }
      validateJsonValue(descriptor.value, `${path}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

function canonicalizeValidated(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeValidated).join(',')}]`;
  const object = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalizeValidated(object[key] as JsonValue)}`)
    .join(',')}}`;
}

/** RFC 8785/JCS canonical semantic bytes. Packaging whitespace is deliberately separate. */
export function canonicalJson(value: JsonValue): string {
  validateJsonValue(value, '$', new WeakSet());
  return canonicalizeValidated(value);
}

/**
 * The canonical JSON of an object, given the canonical JSON of each of its
 * members: canonicalJson of the object, without encoding a member again. The
 * caller vouches that each text is canonicalJson's output for that member.
 */
export function canonicalJsonOfMembers(memberJson: Readonly<Record<string, string>>): string {
  return `{${Object.keys(memberJson)
    .sort()
    .map((key) => {
      assertUnicodeScalarString(key, '$ key');
      return `${JSON.stringify(key)}:${memberJson[key] as string}`;
    })
    .join(',')}}`;
}

export function deterministicJson(value: JsonValue): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(value)), null, 2)}\n`;
}
