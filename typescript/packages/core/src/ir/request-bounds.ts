import type { core } from 'zod';
import { RequestBoundsError, requestBoundsMessage, type RequestBoundsReason } from './errors.js';

/** Deepest nesting a request may have. */
export const REQUEST_MAX_DEPTH = 256;
/** Most keys one object in a request may have. */
export const REQUEST_OBJECT_MAX_KEYS = 100_000;
/**
 * All lists outside opaque JSON and token ids, summed over one request. A
 * decoder can forward lists nested in repeated items (such as each Responses
 * tool's allowed callers) without checking their elements, and Zod builds an
 * issue for each failing element. Item, tool and part schemas are chosen by
 * type, so each failing element costs only the issues of its own branch.
 */
export const REQUEST_LIST_TOTAL_MAX_ITEMS = 100_000;
/** Controls the canonical schema parses element by element with no decoder check first. */
export const REQUEST_CONTROL_MAX_ITEMS = 4_096;
/**
 * One token prompt. The walk checks each id as the schema does (a non-negative
 * safe integer), so no id can fail the schema.
 */
export const REQUEST_TOKEN_IDS_MAX_LENGTH = 1_048_576;

/** The array limit at one request position, and the positions below it. */
interface Bounds {
  readonly maxItems?: number;
  /** Token ids are checked one by one, so they are not counted in the total. */
  readonly tokenIds?: true;
  readonly elements?: Bounds;
  readonly fields?: Readonly<Record<string, Bounds>>;
}

// Opaque JSON (matched by identity) has no list limit and is not counted in
// the total: once every number is finite, no element can fail a JSON value
// schema, so a long list costs one linear pass.
const JSON_PAYLOAD: Bounds = {};
const LIST: Bounds = {};
const CONTROL: Bounds = { maxItems: REQUEST_CONTROL_MAX_ITEMS };
const CONTROL_OF_JSON: Bounds = { maxItems: REQUEST_CONTROL_MAX_ITEMS, elements: JSON_PAYLOAD };
const TOKEN_INPUT: Bounds = { fields: { tokenIds: { maxItems: REQUEST_TOKEN_IDS_MAX_LENGTH, tokenIds: true } } };

const CANONICAL_REQUEST: Bounds = {
  fields: {
    input: { fields: { ...TOKEN_INPUT.fields, prompts: { elements: TOKEN_INPUT } } },
    tools: { elements: { fields: { parameters: JSON_PAYLOAD, outputSchema: JSON_PAYLOAD, format: JSON_PAYLOAD } } },
    text: { fields: { format: { fields: { schema: JSON_PAYLOAD } } } },
    include: CONTROL,
    stop: CONTROL,
    modalities: CONTROL,
    contextManagement: CONTROL_OF_JSON,
    providerOptions: {
      fields: {
        anthropic: { fields: { betas: CONTROL, mcpServers: CONTROL } },
        google: { fields: { safetySettings: CONTROL_OF_JSON } },
      },
    },
  },
};

function elementBounds(bounds: Bounds): Bounds {
  return bounds === JSON_PAYLOAD ? JSON_PAYLOAD : bounds.elements ?? LIST;
}

function fieldBounds(bounds: Bounds, key: string): Bounds {
  if (bounds === JSON_PAYLOAD) return JSON_PAYLOAD;
  if (bounds.fields !== undefined && Object.hasOwn(bounds.fields, key)) return bounds.fields[key]!;
  return key === 'extensions' ? JSON_PAYLOAD : LIST;
}

interface Frame {
  readonly value: object;
  readonly key: string | number | undefined;
  readonly parent: Frame | undefined;
  readonly depth: number;
  readonly bounds: Bounds;
  entered: boolean;
}

interface Violation {
  readonly path: (string | number)[];
  readonly reason: RequestBoundsReason;
  readonly maximum: number;
}

function violation(frame: Frame | undefined, key: string | number | undefined, reason: RequestBoundsReason, maximum: number): Violation {
  // Paths share parent frames while walking and are built only for a refusal.
  const path: (string | number)[] = key === undefined ? [] : [key];
  for (let segment = frame; segment?.key !== undefined; segment = segment.parent) path.push(segment.key);
  return { path: path.reverse(), reason, maximum };
}

// SDK values such as `Uint8Array` media are not JSON; their own schemas check them.
function walkable(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function nonFinite(value: unknown): boolean {
  return typeof value === 'number' && !Number.isFinite(value);
}

function tokenId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

interface ListTotal {
  items: number;
}

/** Depth, length and the request's list total, before any element is read. */
function admissionViolation(frame: Frame, total: ListTotal): Violation | undefined {
  if (frame.depth > REQUEST_MAX_DEPTH) return violation(frame, undefined, 'depth', REQUEST_MAX_DEPTH);
  if (!Array.isArray(frame.value) || frame.bounds === JSON_PAYLOAD) return undefined;
  const { maxItems } = frame.bounds;
  if (maxItems !== undefined && frame.value.length > maxItems) return violation(frame, undefined, 'items', maxItems);
  if (frame.bounds.tokenIds === true) return undefined;
  total.items += frame.value.length;
  return total.items > REQUEST_LIST_TOTAL_MAX_ITEMS ? violation(frame, undefined, 'total', REQUEST_LIST_TOTAL_MAX_ITEMS) : undefined;
}

// Children are pushed last to first so they are visited in order. The first
// non-finite number, or the first invalid token id, is refused.
function pushElements(stack: Frame[], frame: Frame, array: readonly unknown[]): Violation | undefined {
  if (frame.bounds.tokenIds === true) {
    const invalid = array.findIndex((value) => !tokenId(value));
    return invalid === -1 ? undefined : violation(frame, invalid, 'token', 0);
  }
  const bounds = elementBounds(frame.bounds);
  let first: number | undefined;
  for (let index = array.length - 1; index >= 0; index--) {
    const child: unknown = array[index];
    if (nonFinite(child)) first = index;
    else if (walkable(child)) stack.push({ value: child, key: index, parent: frame, depth: frame.depth + 1, bounds, entered: false });
  }
  return first === undefined ? undefined : violation(frame, first, 'number', 0);
}

function pushFields(stack: Frame[], frame: Frame, object: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined {
  let first: string | undefined;
  for (let index = keys.length - 1; index >= 0; index--) {
    const key = keys[index]!;
    const child = object[key];
    if (nonFinite(child)) first = key;
    else if (walkable(child)) stack.push({ value: child, key, parent: frame, depth: frame.depth + 1, bounds: fieldBounds(frame.bounds, key), entered: false });
  }
  return first;
}

function childrenViolation(stack: Frame[], frame: Frame): Violation | undefined {
  const current = frame.value;
  if (Array.isArray(current)) return pushElements(stack, frame, current);
  const keys = Object.keys(current);
  if (keys.length > REQUEST_OBJECT_MAX_KEYS) return violation(frame, undefined, 'keys', REQUEST_OBJECT_MAX_KEYS);
  const first = pushFields(stack, frame, current as Record<string, unknown>, keys);
  return first === undefined ? undefined : violation(frame, first, 'number', 0);
}

function boundsViolation(value: unknown, root: Bounds): Violation | undefined {
  if (nonFinite(value)) return violation(undefined, undefined, 'number', 0);
  if (!walkable(value)) return undefined;
  const stack: Frame[] = [{ value, key: undefined, parent: undefined, depth: 1, bounds: root, entered: false }];
  const ancestors = new Set<object>();
  const total: ListTotal = { items: 0 };
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.entered) {
      stack.pop();
      ancestors.delete(frame.value);
      continue;
    }
    const refused = admissionViolation(frame, total);
    if (refused !== undefined) return refused;
    // Only cycles are skipped. An alias at another position takes that position's limits.
    if (ancestors.has(frame.value)) {
      stack.pop();
      continue;
    }
    ancestors.add(frame.value);
    frame.entered = true;
    const found = childrenViolation(stack, frame);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Appends path segments to a base JSON path, using dot access for identifier keys and brackets otherwise. */
export function appendPath(base: string, segments: readonly PropertyKey[]): string {
  return segments.reduce<string>((path, segment) => {
    if (typeof segment === 'number') return `${path}[${segment}]`;
    const key = String(segment);
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
      ? `${path}.${key}`
      : `${path}[${JSON.stringify(key)}]`;
  }, base);
}

const REFUSAL_PATH_SEGMENTS = 8;
const REFUSAL_KEY_CHARS = 40;

// A refusal echoes a short path: caller keys can be as long as the body.
function refusalPath(base: string, segments: readonly PropertyKey[]): string {
  const shown = segments.slice(0, REFUSAL_PATH_SEGMENTS).map((segment) =>
    typeof segment === 'string' && segment.length > REFUSAL_KEY_CHARS ? `${segment.slice(0, REFUSAL_KEY_CHARS)}…` : segment);
  return appendPath(base, shown) + (segments.length > REFUSAL_PATH_SEGMENTS ? '…' : '');
}

function throwViolation(found: Violation | undefined, base: string): void {
  if (found !== undefined) throw new RequestBoundsError(refusalPath(base, found.path), found.reason, found.maximum);
}

/** Nesting, key-count and finite-number limits for any JSON-like value; lists are not bounded. */
export function assertJsonStructureBounds(value: unknown, path = '$'): void {
  throwViolation(boundsViolation(value, JSON_PAYLOAD), path);
}

/** The structure limits plus the per-field and total list limits of a canonical request. */
export function assertCanonicalRequestBounds(request: unknown): void {
  throwViolation(boundsViolation(request, CANONICAL_REQUEST), '$');
}

/** Returns a Zod issue for the first request bound the request exceeds, or undefined when within bounds. */
export function canonicalRequestBoundsIssue(request: unknown): core.$ZodRawIssue<core.$ZodIssueCustom> | undefined {
  const found = boundsViolation(request, CANONICAL_REQUEST);
  if (found === undefined) return undefined;
  return {
    code: 'custom', path: found.path, input: request, continue: false,
    message: requestBoundsMessage(found.reason, found.maximum),
    params: { requestBounds: { reason: found.reason, maximum: found.maximum } },
  };
}

/** Converts a Zod issue raised by the request bounds back into a RequestBoundsError; undefined for other issues. */
export function requestBoundsErrorOf(issue: core.$ZodIssue, base: string): RequestBoundsError | undefined {
  if (issue.code !== 'custom') return undefined;
  const bounds = (issue.params as { requestBounds?: { reason: RequestBoundsReason; maximum: number } } | undefined)?.requestBounds;
  return bounds === undefined ? undefined : new RequestBoundsError(refusalPath(base, issue.path), bounds.reason, bounds.maximum);
}
