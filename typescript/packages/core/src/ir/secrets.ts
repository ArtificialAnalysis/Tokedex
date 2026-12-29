import { SensitiveValueError } from './errors.js';
import type { SensitiveReference } from './values.js';
import type { SensitiveValueRegistry } from './ingress.js';

const sensitiveReferenceBrand: unique symbol = Symbol('tokedex.sensitive-reference');

/** Holds secret strings for one invocation behind references, so the values never enter canonical data. */
export interface InvocationSecretRegistry extends SensitiveValueRegistry {
  /** Stores a secret and returns a transient reference to it; throws once the registry is disposed. */
  store(cleartext: string): SensitiveReference;
  /** @deprecated Use store(). */
  reference(cleartext: string): SensitiveReference;
  /** Returns the secret a reference from this registry points to; throws for foreign or disposed references. */
  resolve(reference: SensitiveReference): string;
  /** Discards every stored secret and makes the registry refuse further use. */
  dispose(): void;
  /** True once `dispose` has been called. */
  readonly disposed: boolean;
}

/** True when the value is a sensitive reference issued by an invocation secret registry. */
export function isSensitiveReference(value: unknown): value is SensitiveReference {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<SensitiveReference>;
  return (
    Object.isFrozen(value) &&
    Object.keys(value).length === 3 &&
    candidate.type === 'sensitive_reference' &&
    candidate.persistence === 'transient' &&
    typeof candidate.handle === 'string' &&
    candidate.handle.length > 0 &&
    (value as { readonly [sensitiveReferenceBrand]?: true })[sensitiveReferenceBrand] === true
  );
}

/** Creates a registry for one invocation; `randomUuid` can be replaced to make handles deterministic. */
export function createInvocationSecretRegistry(
  randomUuid: () => string = () => crypto.randomUUID(),
): InvocationSecretRegistry {
  const values = new Map<string, string>();
  const issued = new WeakSet<object>();
  let disposed = false;

  const ensureActive = (): void => {
    if (disposed) throw new SensitiveValueError('$', 'invocation secret registry has been disposed');
  };

  const store = (cleartext: string): SensitiveReference => {
    ensureActive();
    if (typeof cleartext !== 'string') {
      throw new SensitiveValueError('$', 'secret cleartext must be a string');
    }
    const base = `secret_${randomUuid().replaceAll('-', '')}`;
    let handle = base;
    let suffix = 0;
    while (values.has(handle)) {
      suffix += 1;
      handle = `${base}_${suffix}`;
    }
    values.set(handle, cleartext);
    const reference = {
      type: 'sensitive_reference',
      handle,
      persistence: 'transient',
    };
    Object.defineProperty(reference, sensitiveReferenceBrand, { value: true });
    Object.freeze(reference);
    issued.add(reference);
    return reference as SensitiveReference;
  };

  return {
    get disposed() {
      return disposed;
    },
    store,
    reference: store,
    resolve(reference) {
      ensureActive();
      if (!isSensitiveReference(reference)) {
        throw new SensitiveValueError('$', 'value is not a sensitive reference');
      }
      if (!issued.has(reference)) {
        throw new SensitiveValueError('$', 'secret reference does not belong to this invocation');
      }
      const cleartext = values.get(reference.handle);
      if (cleartext === undefined) {
        throw new SensitiveValueError('$', 'secret reference does not belong to this invocation');
      }
      return cleartext;
    },
    dispose() {
      values.clear();
      disposed = true;
    },
  };
}
