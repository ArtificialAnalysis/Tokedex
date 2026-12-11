import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import type { PrecomputedCompiledGroups, PrecomputedInstalledRouters } from '@tokedex/engine/internal/build-validated-groups';

export interface WorkerArtifactData {
  readonly runtime: CatalogueRuntime;
  readonly groups: PrecomputedCompiledGroups;
  /** Present when the build shipped installed router authority with the catalogue. */
  readonly routers?: PrecomputedInstalledRouters;
}

type Primitive = string | number | boolean | null;
type Reference = readonly [number];
type Value = Primitive | Reference;
type Node = readonly Value[] | { readonly [key: string]: Value };
export interface PackedWorkerArtifact {
  readonly schemaVersion: 'worker-catalogue.v1';
  readonly root: Reference;
  readonly nodes: readonly Node[];
  readonly modelMetadata?: CatalogueRuntime['modelMetadata'];
}

/** Deduplicate repeated catalogue objects offline, retaining a directly restorable data graph. */
export function packWorkerArtifact(data: WorkerArtifactData): PackedWorkerArtifact {
  const nodes: Node[] = [];
  const interned = new Map<string, Reference>();
  const encode = (input: unknown): Value => {
    if (input === null || typeof input !== 'object') return input as Primitive;
    const key = JSON.stringify(input);
    const existing = interned.get(key);
    if (existing !== undefined) return existing;
    const node = Array.isArray(input) ? input.map(encode)
      : Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => [key, encode(value)]));
    const ref = [nodes.length] as const;
    nodes.push(node);
    interned.set(key, ref);
    return ref;
  };
  // Keep published prices as the single, visible sealed artifact so the
  // independent bundle metadata guard can still count every price object.
  const { modelMetadata, ...runtime } = data.runtime;
  return { schemaVersion: 'worker-catalogue.v1', root: encode({ ...data, runtime }) as Reference, nodes,
    ...(modelMetadata === undefined ? {} : { modelMetadata }) };
}

/** Release-proven bytes only: no parsing, hashing, scanning, or semantic derivation. */
export function restoreWorkerArtifact(data: PackedWorkerArtifact): WorkerArtifactData {
  const restored = new Map<number, object>();
  const decode = (input: Value): unknown => {
    if (!Array.isArray(input)) return input;
    const offset = input[0]!;
    const existing = restored.get(offset);
    if (existing !== undefined) return existing;
    const node = data.nodes[offset]!;
    const value = Array.isArray(node) ? node.map(decode)
      : Object.fromEntries(Object.entries(node).map(([key, value]) => [key, decode(value)]));
    restored.set(offset, value);
    return value;
  };
  const restoredData = decode(data.root) as WorkerArtifactData;
  return { ...restoredData, runtime: { ...restoredData.runtime,
    ...(data.modelMetadata === undefined ? {} : { modelMetadata: data.modelMetadata }) } };
}
