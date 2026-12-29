import { canonicalJson, type JsonValue } from '../canonical-json.js';

export function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function exactJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
}

export function indexUnique<T>(items: readonly T[], id: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const key = id(item);
    if (result.has(key)) throw new Error(`Duplicate ${label} ${key}`);
    result.set(key, item);
  }
  return result;
}

export function manifestKey(reference: { readonly adapterId: string; readonly adapterVersion: string }): string {
  return `${reference.adapterId}@${reference.adapterVersion}`;
}

export function projectionContractKey(reference: { readonly projectionContractId: string; readonly projectionContractVersion: string }): string {
  return `${reference.projectionContractId}@${reference.projectionContractVersion}`;
}

export function modelGroupStrategyKey(reference: { readonly modelGroupStrategyId: string; readonly modelGroupStrategyVersion: string }): string {
  return `${reference.modelGroupStrategyId}@${reference.modelGroupStrategyVersion}`;
}

export function routingStrategyKey(reference: { readonly routingStrategyId: string; readonly routingStrategyVersion: string }): string {
  return `${reference.routingStrategyId}@${reference.routingStrategyVersion}`;
}
