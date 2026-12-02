// AWS Signature Version 4 — the minimum correct implementation for KMS.
//
// WHY HAND-ROLLED. The whole point of the credential-envelope packages is that
// they carry no dependencies into a Worker: `aws4fetch` would be a small one,
// but it is also a supply-chain surface sitting directly on the code path that
// unwraps customer credentials, and the algorithm here is ~120 lines of HMAC
// against a spec that has not changed since 2012. For KMS specifically the job
// is narrow — one region, one service, POST with a JSON body, no query signing,
// no chunked uploads, no presigned URLs — so the parts of SigV4 that are genuinely
// fiddly never come up.
//
// Deliberately NOT implemented: query-string signing, unsigned payloads,
// multi-chunk streaming, S3's payload-hash quirks. If a caller ever needs those,
// take the dependency rather than growing this file.
//
// Reference: "Signature Version 4 signing process" (AWS General Reference).

const ALGORITHM = 'AWS4-HMAC-SHA256';

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Present for STS/assumed-role credentials; adds the security-token header. */
  readonly sessionToken?: string;
}

export interface SignedRequestInit {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface SignRequestOptions {
  readonly credentials: AwsCredentials;
  readonly region: string;
  readonly service: string;
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  /** Injectable for deterministic tests; defaults to now. */
  readonly now?: Date;
}

/**
 * Sign a request, returning the headers to send. The returned object includes
 * every header that was signed, so the caller must send exactly these.
 */
export async function signRequest(options: SignRequestOptions): Promise<Record<string, string>> {
  const now = options.now ?? new Date();
  const amzDate = toAmzDate(now); // 20260803T101530Z
  const dateStamp = amzDate.slice(0, 8); // 20260803
  const url = new URL(options.url);

  const headers: Record<string, string> = {
    ...lowercaseKeys(options.headers),
    host: url.host,
    'x-amz-date': amzDate,
  };
  if (options.credentials.sessionToken !== undefined) {
    headers['x-amz-security-token'] = options.credentials.sessionToken;
  }

  // The payload hash goes into the canonical request, but NOT into a header:
  // `x-amz-content-sha256` is an S3 requirement, and adding it everywhere would
  // put this signer out of step with the published SigV4 test vectors (which
  // the tests check against). KMS neither needs nor minds it.
  const payloadHash = await sha256Hex(options.body);

  const sortedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedHeaderNames.map((name) => `${name}:${collapseWhitespace(headers[name] ?? '')}\n`).join('');
  const signedHeaders = sortedHeaderNames.join(';');

  const canonicalRequest = [
    options.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, credentialScope, await sha256Hex(canonicalRequest)].join('\n');

  const signingKey = await deriveSigningKey(options.credentials.secretAccessKey, dateStamp, options.region, options.service);
  const signature = toHex(await hmac(signingKey, stringToSign));

  headers['authorization'] =
    `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

/**
 * kSecret → kDate → kRegion → kService → kSigning. Each step HMACs the previous
 * key, which is what makes a leaked signing key useful only for one day, one
 * region, and one service.
 */
async function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Promise<Uint8Array> {
  const kDate = await hmac(utf8(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

async function hmac(key: Uint8Array, message: string): Promise<Uint8Array> {
  const cryptoKey = await subtle().importKey('raw', asBufferSource(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', cryptoKey, asBufferSource(utf8(message))));
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await subtle().digest('SHA-256', asBufferSource(utf8(text)))));
}

// --- canonicalization helpers ------------------------------------------------

/** KMS paths are always "/", but percent-encode defensively per the spec. */
function canonicalUri(pathname: string): string {
  if (pathname === '' || pathname === '/') return '/';
  return pathname
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function canonicalQuery(params: URLSearchParams): string {
  // `forEach` rather than `entries()`: the iterator lives in DOM.Iterable, and
  // this package deliberately compiles without the DOM iterable lib so that it
  // cannot drift into browser-only APIs.
  const entries: Array<readonly [string, string]> = [];
  params.forEach((value, key) => entries.push([encodeRfc3986(key), encodeRfc3986(value)] as const));
  entries.sort((left, right) => (left[0] === right[0] ? compare(left[1], right[1]) : compare(left[0], right[0])));
  return entries.map(([key, value]) => `${key}=${value}`).join('&');
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** `encodeURIComponent` leaves !'()* alone; SigV4 wants them encoded. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function lowercaseKeys(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
  return out;
}

function toAmzDate(date: Date): string {
  return `${date.toISOString().replace(/[:-]|\.\d{3}/g, '')}`;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

const encoder = new TextEncoder();

function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

function subtle(): SubtleCrypto {
  const candidate = (globalThis as { crypto?: Crypto }).crypto;
  if (candidate?.subtle === undefined) throw new Error('WebCrypto is unavailable; cannot sign AWS requests.');
  return candidate.subtle;
}

function asBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}
