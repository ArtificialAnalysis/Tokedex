// WebCrypto access — the ONLY source of randomness and crypto in this package.
//
// Nothing here may reach for a Node built-in: the same bytes have to run in a
// Cloudflare Worker (the BYOK spike) and under `node --test` on Node 20+.
// Both expose `globalThis.crypto` (Node has done so since 19), so a single
// accessor covers both runtimes.

/** Thrown when the runtime has no WebCrypto — fail closed, never silently degrade. */
export class WebCryptoUnavailableError extends Error {
  constructor() {
    super('WebCrypto (globalThis.crypto.subtle) is unavailable; credential envelopes cannot be sealed or opened.');
    this.name = 'WebCryptoUnavailableError';
  }
}

export function webcrypto(): Crypto {
  const candidate = (globalThis as { crypto?: Crypto }).crypto;
  if (candidate === undefined || candidate.subtle === undefined) throw new WebCryptoUnavailableError();
  return candidate;
}

export function subtle(): SubtleCrypto {
  return webcrypto().subtle;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  webcrypto().getRandomValues(bytes);
  return bytes;
}

/**
 * Best-effort erasure of key material.
 *
 * HONEST LIMITS — this overwrites ONE buffer we hold a reference to. A managed
 * runtime can and does keep copies we cannot reach: a moving GC may have already
 * relocated the bytes, `CryptoKey` material lives inside the crypto
 * implementation with no JS-visible handle, and neither runtime offers locked or
 * non-swappable pages. Treat this as shortening the window, not closing it; the
 * real containment is that plaintext key material exists only inside one call.
 */
export function zeroize(bytes: Uint8Array | undefined): void {
  bytes?.fill(0);
}

/**
 * WebCrypto's TypeScript signatures take `BufferSource`, i.e. a view over a
 * plain `ArrayBuffer`, while a bare `Uint8Array` is typed over `ArrayBufferLike`
 * — it might in principle view a `SharedArrayBuffer`. Every byte array this
 * package hands to WebCrypto is allocated here over an ordinary ArrayBuffer, so
 * the difference is a type-level formality. Doing the widening in ONE named
 * place beats scattering casts across every crypto call, and keeps the public
 * API accepting a plain `Uint8Array` like any normal caller would pass.
 */
export function asBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

export function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

const utf8Encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return utf8Encoder.encode(text);
}
