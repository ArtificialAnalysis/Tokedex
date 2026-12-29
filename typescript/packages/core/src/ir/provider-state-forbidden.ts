/**
 * Replay state is deliberately attached only to the canonical carriers that
 * name it below.  Keeping forbidden locations as `never` means a structural
 * value cannot silently grow a new carrier (including `undefined` with
 * `exactOptionalPropertyTypes`) while still making direct reads on a canonical
 * union safe.
 */
export interface ProviderStateForbidden {
  /** Never present: this item or part cannot carry provider state. */
  readonly providerState?: never;
}
