// AWS Signature Version 4 for provider requests: WebCrypto only, so it runs
// wherever the engine runs (Node, Workers, browsers). It covers what a JSON
// API call needs: header signing of a buffered body. Query-string presigning,
// unsigned or chunked payloads and S3's single-encoding rules are out of scope.
//
// Reference: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
// The shared vectors in conformance/vectors/aws-sigv4/ come from AWS's published suite.

const ALGORITHM = 'AWS4-HMAC-SHA256';

/** An AWS access key, and the session token of temporary credentials. */
export interface AwsCredentials {
  /** The access key id, which the authorization header names in the clear. */
  readonly accessKeyId: string;
  /** The secret access key; it only derives the signing key and is never sent. */
  readonly secretAccessKey: string;
  /** The session token of temporary credentials, sent as `x-amz-security-token`. */
  readonly sessionToken?: string;
}

/** One request to sign. `url` is the URL exactly as it will be sent. */
export interface AwsSigV4Request {
  /** The key that signs. */
  readonly credentials: AwsCredentials;
  /** The AWS region in the credential scope, such as `us-east-1`. */
  readonly region: string;
  /** The signing name of the service, such as `bedrock`. */
  readonly service: string;
  /** HTTP method. */
  readonly method: string;
  /** The full request URL. */
  readonly url: string;
  /** The headers set before signing. */
  readonly headers: Readonly<Record<string, string>>;
  /** The request body text, whose hash is signed. */
  readonly body: string;
  /** Signing time; defaults to now. */
  readonly now?: Date;
}

/** The signature and the headers to send with the unchanged request. */
export interface AwsSigV4Result {
  /** Every header to send, with the caller's own. `host` is signed but not returned: fetch derives it from the URL. */
  readonly headers: Readonly<Record<string, string>>;
  /** The hex signature, for registering as a sensitive value. */
  readonly signature: string;
}

// Headers a transport may add, drop or rewrite after signing. Signing one would
// make the signature depend on the runtime, so these are sent but not signed.
const UNSIGNED_HEADERS = new Set([
  'authorization', 'connection', 'content-length', 'expect', 'keep-alive', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'user-agent', 'x-amzn-trace-id',
]);

/** Signs a request with SigV4 and returns the headers to send. */
export async function signAwsRequest(request: AwsSigV4Request): Promise<AwsSigV4Result> {
  const amzDate = (request.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/gu, '');
  const dateStamp = amzDate.slice(0, 8);
  const url = new URL(request.url);

  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    // The signer owns these; a caller's copy is replaced, never merged.
    if (lower === 'host' || lower === 'x-amz-date' || lower === 'x-amz-security-token' || lower === 'authorization') continue;
    sent[lower] = value;
  }
  sent['x-amz-date'] = amzDate;
  if (request.credentials.sessionToken !== undefined) sent['x-amz-security-token'] = request.credentials.sessionToken;

  const signed: Record<string, string> = { host: url.host };
  for (const [name, value] of Object.entries(sent)) if (!UNSIGNED_HEADERS.has(name)) signed[name] = value;
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((name) => `${name}:${signed[name]!.trim().replace(/\s+/gu, ' ')}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.search),
    canonicalHeaders,
    signedHeaders,
    await sha256Hex(request.body),
  ].join('\n');
  const scope = `${dateStamp}/${request.region}/${request.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');

  let key = await hmac(utf8(`AWS4${request.credentials.secretAccessKey}`), dateStamp);
  for (const part of [request.region, request.service, 'aws4_request']) key = await hmac(key, part);
  const signature = toHex(await hmac(key, stringToSign));

  sent['authorization'] = `${ALGORITHM} Credential=${request.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers: sent, signature };
}

// Every service but S3 normalizes the path and encodes each segment of the
// path as sent once more, so an encoded `%3A` is signed as `%253A`.
function canonicalUri(pathname: string): string {
  const segments: string[] = [];
  for (const segment of pathname.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  const trailing = segments.length > 0 && pathname.endsWith('/') ? '/' : '';
  return `/${segments.map(encodeRfc3986).join('/')}${trailing}`;
}

// Parameters are sorted by encoded name, then value. Each is decoded once and
// re-encoded, so the sent spelling of a reserved character does not matter.
function canonicalQuery(search: string): string {
  if (search.length <= 1) return '';
  const pairs = search.slice(1).split('&').filter((pair) => pair !== '').map((pair) => {
    const index = pair.indexOf('=');
    const name = index === -1 ? pair : pair.slice(0, index);
    const value = index === -1 ? '' : pair.slice(index + 1);
    return [encodeRfc3986(decode(name)), encodeRfc3986(decode(value))] as const;
  });
  pairs.sort((left, right) => compare(left[0], right[0]) || compare(left[1], right[1]));
  return pairs.map(([name, value]) => `${name}=${value}`).join('&');
}

function decode(component: string): string {
  try { return decodeURIComponent(component); } catch { return component; }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** RFC 3986 unreserved characters stay; everything else is percent-encoded. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

const encoder = new TextEncoder();

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text);
}

async function hmac(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, utf8(message)));
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text))));
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
