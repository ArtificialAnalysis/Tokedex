import { SaxesParser } from 'saxes';
import type { AwsCredentials } from './aws-sigv4.js';
import { CredentialExchangeError, type CredentialExchangeErrorReader } from './oauth2-jwt-bearer.js';

const STS = 'https://sts.amazonaws.com/doc/2011-06-15/';
const RESULT = 'AssumeRoleWithWebIdentityResponse/AssumeRoleWithWebIdentityResult/Credentials';

function malformed(): never {
  throw new CredentialExchangeError('malformed-response');
}

// postTokenRequest already limits success to 64 KiB and errors to 4 KiB.
// No DTD, custom entities, nested field content or ambiguous duplicate paths.
// Ignore the other fields STS returns, including AssumedRoleUser and metadata.
function fields(xml: string, parent: string, names: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  const path: string[] = [];
  const seen = new Set<string>();
  let field: string | undefined;
  const append = (text: string) => {
    if (field !== undefined) values.set(field, values.get(field)! + text);
  };
  try {
    const parser = new SaxesParser({ xmlns: true });
    parser.on('doctype', malformed);
    parser.on('opentag', ({ local, uri }) => {
      if (path.length >= 16 || field !== undefined || (uri !== '' && uri !== STS)) malformed();
      if (path.join('/') === parent && names.includes(local)) {
        if (values.has(local)) malformed();
        field = local;
        values.set(local, '');
      }
      path.push(local);
      const key = path.join('/');
      if (key === parent || parent.startsWith(key + '/')) {
        if (seen.has(key)) malformed();
        seen.add(key);
      }
    });
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('closetag', () => { path.pop(); field = undefined; });
    parser.write(xml).close();
  } catch { malformed(); }
  if (values.size !== names.length) malformed();
  return values;
}

/** Reads the temporary signing credentials and their absolute UTC expiry in milliseconds. */
export function stsCredentials(xml: string): { readonly credentials: Required<AwsCredentials>; readonly expiry: number } {
  const result = fields(xml, RESULT, ['AccessKeyId', 'SecretAccessKey', 'SessionToken', 'Expiration']);
  const accessKeyId = result.get('AccessKeyId')!;
  const secretAccessKey = result.get('SecretAccessKey')!;
  const sessionToken = result.get('SessionToken')!;
  const expiration = result.get('Expiration')!;
  if (!/^[A-Z0-9]{4,128}$/u.test(accessKeyId) || !/^[\x21-\x7e]{1,4096}$/u.test(secretAccessKey)
    || !/^[\x21-\x7e]{1,8192}$/u.test(sessionToken)
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(expiration)) malformed();
  const expiry = Date.parse(expiration);
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString().slice(0, 19) !== expiration.slice(0, 19)) malformed();
  return { credentials: Object.freeze({ accessKeyId, secretAccessKey, sessionToken }), expiry };
}

// STS Query API errors may report throttling with HTTP 400.
const THROTTLED = new Set(['Throttling', 'ThrottlingException', 'ThrottledException', 'RequestThrottledException',
  'RequestThrottled', 'TooManyRequestsException', 'RequestLimitExceeded', 'SlowDown', 'ProvisionedThroughputExceededException',
  'BandwidthLimitExceeded', 'LimitExceededException', 'PriorRequestNotComplete', 'EC2ThrottledException']);

/** Classifies a bounded STS error envelope without disclosing its message. */
export const stsErrorCode: CredentialExchangeErrorReader = (_status, xml) => {
  try {
    const code = fields(xml, 'ErrorResponse/Error', ['Code']).get('Code')!;
    if (THROTTLED.has(code)) return 'throttled';
    if (code === 'IDPCommunicationError' || code === 'InvalidIdentityToken') return 'temporarily-unavailable';
  } catch { /* keep the HTTP status */ }
  return undefined;
};
