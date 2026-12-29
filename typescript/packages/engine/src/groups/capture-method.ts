import { CompiledGroupError } from './compiled-group-errors.js';

export function captureMethod<Args extends unknown[], Result>(
  receiver: object,
  method: ((...args: Args) => Result) | undefined,
  name: string,
): (...args: Args) => Result {
  if (typeof method !== 'function') throw new CompiledGroupError(`${name} must be a callable trusted composition method`);
  return Object.freeze((...args: Args) => Reflect.apply(method, receiver, args));
}
