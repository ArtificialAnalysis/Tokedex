const immutableAuthorities = new WeakSet<object>();

/** Private registration: only the factory that owns frozen lookup state may use it. */
export function registerImmutableUpstreamCapabilityAuthority(authority: object): void {
  immutableAuthorities.add(authority);
}

export function hasImmutableUpstreamCapabilityAuthority(authority: object): boolean {
  return immutableAuthorities.has(authority);
}
