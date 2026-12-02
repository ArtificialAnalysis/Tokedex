/** One trusted provider allowlist, retaining the authority that imposed it. */
export interface ProviderConfinementLayer {
  readonly source: string;
  readonly providers: readonly string[];
}

/** All authority layers must permit a provider; an empty layer denies everything. */
export function providerAllowed(layers: readonly ProviderConfinementLayer[] | undefined, providerId: string): boolean {
  return layers === undefined || layers.every((layer) => layer.providers.includes(providerId));
}

/** Validate and detach authority from mutable host-owned objects before any await. */
export function snapshotProviderConfinement(value: unknown): readonly ProviderConfinementLayer[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError('providerConfinement must be a list of authority layers');
  return Object.freeze(Array.from(value as unknown[]).map((entry) => {
    if (entry === null || typeof entry !== 'object') throw new TypeError('invalid provider confinement layer');
    const { source, providers } = entry as Partial<ProviderConfinementLayer>;
    const copy: unknown[] | undefined = Array.isArray(providers) ? Array.from(providers as unknown[]) : undefined;
    if (typeof source !== 'string' || source.length === 0 || copy === undefined || !copy.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new TypeError('provider confinement requires a source and a list of provider ids');
    }
    return Object.freeze({ source, providers: Object.freeze([...new Set(copy as string[])]) });
  }));
}
