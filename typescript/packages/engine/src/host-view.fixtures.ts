import assert from 'node:assert/strict';
import type { ModelGroupOrigin } from './groups/model-group-scope.js';

type Callable = (this: unknown, ...args: unknown[]) => unknown;

/** Host objects whose every call is recorded: the `this` it was called on and each argument. */
export function recordingHost() {
  const received: unknown[] = [];
  const watch = <Host extends object>(host: Host): Host => Object.fromEntries(Object.entries(host).map(([name, value]) => [name,
    typeof value === 'function' ? function (this: unknown, ...args: unknown[]): unknown {
      received.push(this, ...args);
      return (value as Callable).apply(this, args);
    } : typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype ? watch(value) : value,
  ])) as Host;
  return { received, watch };
}

const platform = (constructor: unknown): boolean => typeof constructor === 'function' && (globalThis as Record<string, unknown>)[constructor.name] === constructor;

/** The classes a host may see an instance of. A new one fails here until it is judged safe to hand out. */
const HOST_CLASSES = new Set(['CompiledPublicGroup', 'CompiledPublicModelGroup', 'SensitiveString']);
const ORIGIN_KEYS = ['leases', 'receiptTarget', 'bindFileReferences', 'reachableCredentials'] as const satisfies readonly (keyof ModelGroupOrigin)[];

/**
 * Fails when anything reachable from `roots` is a working part of the engine.
 * Follows own keys of every kind, prototype accessors, and Map and Set entries.
 * `built` holds the engines and configurations the host made itself: they are
 * walked too, and one the host was handed instead still fails.
 */
export function assertNoEngineParts(received: readonly unknown[], built: readonly unknown[] = []): void {
  const seen = new Set<unknown>();
  const parts = new Set<string>();
  const pending: { readonly value: unknown; readonly path: string }[] = [...received, ...built].map((value, index) => ({ value, path: `[${index}]` }));
  while (pending.length > 0) {
    const { value, path } = pending.pop()!;
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null || value === globalThis || seen.has(value)) continue;
    seen.add(value);
    if ('namespace' in value && 'continuationStore' in value) parts.add(`${path}: where a router keeps its leases`);
    if (ORIGIN_KEYS.some((key) => key in value)) parts.add(`${path}: a router's origin`);
    const follow = (owner: object) => {
      for (const key of Reflect.ownKeys(owner)) {
        // A strict function's `caller` and `arguments` throw when read.
        try { pending.push({ value: Reflect.get(owner, key, value), path: `${path}.${String(key)}` }); } catch { /* holds nothing readable */ }
      }
    };
    const prototype = Object.getPrototypeOf(value) as object | null;
    const constructor = typeof value === 'function' ? Function : prototype?.constructor;
    if (value instanceof Map || value instanceof Set) for (const entry of value) pending.push({ value: entry, path: `${path}<entry>` });
    if (typeof constructor !== 'function' || platform(constructor)) {
      // A platform object such as a Response holds the platform's own state.
      if (typeof value === 'function' || Array.isArray(value) || value instanceof Error || prototype === Object.prototype || prototype === null) follow(value);
      continue;
    }
    if (!(value instanceof Error) && !HOST_CLASSES.has(constructor.name) && !built.includes(value)) parts.add(`${path}: ${constructor.name}`);
    follow(value);
    for (let link = prototype; link !== null && link !== Object.prototype && !platform(link.constructor); link = Object.getPrototypeOf(link) as object | null) follow(link);
  }
  assert.deepEqual([...parts].slice(0, 10), []);
}
