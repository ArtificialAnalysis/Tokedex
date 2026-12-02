// RFC 3492 punycode decoding for one DNS label, Web-portable and shared by the tenant
// slot grammar. This is a structural A-label check, not an IDNA profile: it
// refuses labels no profile accepts, and leaves content rules to the parser
// that builds the final request URL.

const BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700, INITIAL_BIAS = 72, INITIAL_N = 128, MAX = 0x7fffffff;

function adapt(delta: number, points: number, first: boolean): number {
  let d = first ? Math.floor(delta / DAMP) : Math.floor(delta / 2);
  d += Math.floor(d / points);
  let k = 0;
  while (d > ((BASE - TMIN) * TMAX) >> 1) { d = Math.floor(d / (BASE - TMIN)); k += BASE; }
  return k + Math.floor(((BASE - TMIN + 1) * d) / (d + SKEW));
}

function digitValue(code: number): number | undefined {
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61;
  return undefined;
}

const threshold = (k: number, bias: number): number => (k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias);

/** Decode a lowercase punycode body to code points, or undefined when it is malformed. */
export function decodePunycode(body: string): number[] | undefined {
  const delimiter = body.lastIndexOf('-');
  const output = delimiter < 0 ? [] : [...body.slice(0, delimiter)].map((char) => char.codePointAt(0)!);
  if (output.some((code) => code >= 0x80)) return undefined;
  let n = INITIAL_N, i = 0, bias = INITIAL_BIAS;
  for (let at = delimiter < 0 ? 0 : delimiter + 1; at < body.length;) {
    const old = i;
    for (let w = 1, k = BASE; ; k += BASE) {
      if (at >= body.length) return undefined;
      const digit = digitValue(body.charCodeAt(at++));
      if (digit === undefined || digit > Math.floor((MAX - i) / w)) return undefined;
      i += digit * w;
      const t = threshold(k, bias);
      if (digit < t) break;
      if (w > Math.floor(MAX / (BASE - t))) return undefined;
      w *= BASE - t;
    }
    bias = adapt(i - old, output.length + 1, old === 0);
    if (Math.floor(i / (output.length + 1)) > MAX - n) return undefined;
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return undefined;
    output.splice(i++, 0, n);
  }
  return output;
}

/**
 * A structurally valid A-label: an `xn--` label whose punycode decodes to
 * non-ASCII text with no control characters and no ASCII uppercase. Decoding
 * only moves forward, so a body that decodes is canonical but for an empty
 * basic part (`xn---4ca`), which WHATWG keeps as written; so no round trip.
 */
export function structuralALabel(label: string): boolean {
  if (!label.startsWith('xn--')) return false;
  const decoded = decodePunycode(label.slice(4));
  if (decoded === undefined) return false;
  return decoded.some((code) => code > 0x7f)
    && !decoded.some((code) => code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0x41 && code <= 0x5a));
}
