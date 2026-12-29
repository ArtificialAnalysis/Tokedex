import { canonicalJson, canonicalJsonOfMembers, contentDigestOfCanonicalJson, type JsonValue } from '@tokedex/provider-configuration';
import type { StoreState } from '../config/store-state.js';
import type { CompiledGatewayAuthority } from './from-store.js';

/**
 * Reuse the last resolved authority while the state's authority inputs are
 * unchanged. A credential write, or a replica adopting one, changes sealed
 * keys only, yet verifying, recompiling and admitting the inputs again took
 * most of each such write. `resolve` must read nothing else from the state.
 *
 * The key digests the inputs' content, never a digest the state carries, so
 * changed or altered inputs always resolve in full. A failed resolution is
 * not remembered.
 */
export function reuseAuthorityForUnchangedInputs(
  resolve: (state: StoreState) => CompiledGatewayAuthority,
): (state: StoreState) => CompiledGatewayAuthority {
  let last: { readonly key: string; readonly authority: CompiledGatewayAuthority } | undefined;
  return (state) => {
    const key = authorityInputsKey(state);
    if (key !== undefined && key === last?.key) return last.authority;
    const authority = resolve(state);
    if (key !== undefined) last = { key, authority };
    return authority;
  };
}

// Inputs that are not canonical JSON resolve in full every time, as before.
function authorityInputsKey(state: StoreState): string | undefined {
  try {
    return contentDigestOfCanonicalJson('gateway.compiled-authority-inputs', canonicalJsonOfMembers({
      adminConfiguration: canonicalJson((state.adminConfiguration ?? null) as unknown as JsonValue),
      compiledAuthoring: canonicalJson((state.compiledAuthoring ?? null) as unknown as JsonValue),
    }));
  } catch {
    return undefined;
  }
}
