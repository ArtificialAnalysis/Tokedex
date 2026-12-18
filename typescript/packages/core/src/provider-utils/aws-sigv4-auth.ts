import { ConfigurationError } from '../errors.js';
import { signAwsRequest, type AwsCredentials } from './aws-sigv4.js';
import type { RequestAuthorizer } from './request-authorization.js';
import type { CredentialCandidate, CredentialScope } from './request-authorizers.js';
import { workloadIdentityUse } from './workload-identity.js';

/**
 * AWS Signature Version 4 with an IAM access key. The deployment's credential
 * reference holds the secret access key; the access key id and an optional
 * session token are read from the companion references the profile names.
 * A profile may also name a Bedrock API key, sent as a bearer token when the
 * key pair is not set; the key pair is used whenever it is.
 */
export interface AwsSigV4AuthProfile {
  /** The auth profile kind. */
  readonly type: 'aws-sigv4';
  /** The service's signing name, such as `bedrock` or `bedrock-mantle`. */
  readonly service: string;
  /** The environment name that holds the access key id. */
  readonly accessKeyIdReference: string;
  /** The environment name that holds a session token, for temporary credentials. */
  readonly sessionTokenReference?: string | undefined;
  /** The environment name that holds a Bedrock API key, sent as `Authorization: Bearer` when the key pair is not set. */
  readonly bearerTokenReference?: string | undefined;
}

/**
 * The names AWS SDKs and the gateway's KMS custody read. A provider's signer
 * never reads them, so a host's own AWS identity is never a provider credential.
 */
export const AMBIENT_AWS_CREDENTIAL_NAMES: readonly string[] = Object.freeze(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']);

// The name AWS SDKs read a Bedrock API key from. A provider profile names its own,
// so a host's own AWS clients never pick up a provider's key.
const AMBIENT_BEDROCK_API_KEY = 'AWS_BEARER_TOKEN_BEDROCK';

const REFERENCE = /^[A-Z][A-Z0-9_]{2,127}$/u;
const SERVICE = /^[a-z][a-z0-9-]{0,62}$/u;
// `us-east-1`, `eu-central-2`, `us-gov-west-1`, `ap-southeast-5`.
const REGION = /^[a-z]{2}(?:-[a-z]+){1,2}-\d{1,2}$/u;
const ACCESS_KEY_ID = /^[A-Z0-9]{4,128}$/u;

function configuration(message: string): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

function reference(value: unknown): value is string {
  return typeof value === 'string' && REFERENCE.test(value) && !value.startsWith('AA_ROUTER_') && !value.startsWith('TOKEDEX_')
    && !AMBIENT_AWS_CREDENTIAL_NAMES.includes(value) && value !== AMBIENT_BEDROCK_API_KEY;
}

/** The profile as installed, or a configuration error before any credential is read. */
export function checkedAwsSigV4Profile(profile: AwsSigV4AuthProfile): AwsSigV4AuthProfile {
  if (profile.type !== 'aws-sigv4' || typeof profile.service !== 'string' || !SERVICE.test(profile.service)
    || !reference(profile.accessKeyIdReference)
    || (profile.sessionTokenReference !== undefined && (!reference(profile.sessionTokenReference) || profile.sessionTokenReference === profile.accessKeyIdReference))
    || (profile.bearerTokenReference !== undefined && (!reference(profile.bearerTokenReference)
      || profile.bearerTokenReference === profile.accessKeyIdReference || profile.bearerTokenReference === profile.sessionTokenReference))) {
    configuration('AWS SigV4 profile is invalid');
  }
  return Object.freeze({
    type: profile.type, service: profile.service, accessKeyIdReference: profile.accessKeyIdReference,
    ...(profile.sessionTokenReference === undefined ? {} : { sessionTokenReference: profile.sessionTokenReference }),
    ...(profile.bearerTokenReference === undefined ? {} : { bearerTokenReference: profile.bearerTokenReference }),
  });
}

function refused(): never {
  configuration('Request authorization is unavailable');
}

/** Set at all: a blank value counts as unset. */
function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

function usable(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

// The region is the second DNS label of every reviewed AWS endpoint:
// `bedrock-runtime.{region}.amazonaws.com`, `bedrock-mantle.{region}.api.aws`.
function regionOf(url: string): string {
  let host: string;
  try { host = new URL(url).hostname; } catch { refused(); }
  const region = host.split('.')[1];
  if (region === undefined || !REGION.test(region)) refused();
  return region;
}

/**
 * Signs the final request. The profile is checked before any read; a missing
 * or malformed credential is a configuration refusal, and the secret key and
 * session token are registered as sensitive before signing.
 */
export function awsSigV4Authorizer(input: AwsSigV4AuthProfile, scope: CredentialScope, candidate: CredentialCandidate, now: () => number,
  session?: (region: string, context: Parameters<RequestAuthorizer>[1]) => Promise<Required<AwsCredentials> | undefined>): RequestAuthorizer {
  const profile = checkedAwsSigV4Profile(input);
  // The secret's own name is held to the same rule as its companions.
  if (!reference(scope.reference) || scope.reference === profile.accessKeyIdReference || scope.reference === profile.sessionTokenReference
    || scope.reference === profile.bearerTokenReference) {
    configuration('AWS SigV4 credential reference is invalid');
  }
  const companion = candidate.readCompanion;
  if (typeof companion !== 'function') configuration('AWS SigV4 needs a host that reads companion credentials');
  return async (request, context) => {
    const region = regionOf(request.url);
    const sign = async (credentials: AwsCredentials) => {
      const { headers, signature } = await signAwsRequest({
        credentials, region, service: profile.service, method: request.method, url: request.url, headers: request.headers, body: request.body,
        now: new Date(now()),
      });
      context.registerSensitiveValues(signature);
      return headers;
    };
    if (session !== undefined) {
      const url = new URL(request.url);
      const expected = profile.service === 'bedrock' ? 'https://bedrock-runtime.' + region + '.amazonaws.com'
        : profile.service === 'bedrock-mantle' ? 'https://bedrock-mantle.' + region + '.api.aws' : undefined;
      if (url.origin !== expected || url.username || url.password) refused();
      const credentials = await session(region, context);
      if (credentials !== undefined) return sign(credentials);
    }
    let secretAccessKey: string | undefined, accessKeyId: string | undefined, sessionToken: string | undefined;
    // Both halves of the key pair set: it signs. A half that fails to read is a
    // custody fault and refuses, never switching to the Bedrock API key, which
    // may be another AWS principal's. A half that is simply not set leaves the
    // pair incomplete, and the API key is sent if it is set. The secret is read
    // only once the key id is set, so an unused secret is never consulted.
    try {
      accessKeyId = await companion.call(candidate, profile.accessKeyIdReference);
      if (present(accessKeyId)) {
        // Without readIfSet a host cannot report an unset secret apart from a fault, so any failure refuses.
        secretAccessKey = profile.bearerTokenReference !== undefined && typeof candidate.readIfSet === 'function'
          ? await candidate.readIfSet()
          : await candidate.read();
      }
    } catch { refused(); }
    if (profile.bearerTokenReference !== undefined && (!present(accessKeyId) || !present(secretAccessKey))) {
      return bearer(request, context, await companionOrRefuse(companion, candidate, profile.bearerTokenReference));
    }
    try {
      sessionToken = profile.sessionTokenReference === undefined ? undefined : await companion.call(candidate, profile.sessionTokenReference);
    } catch { refused(); }
    if (!usable(secretAccessKey) || !usable(accessKeyId)) refused();
    if (!ACCESS_KEY_ID.test(accessKeyId) || (sessionToken !== undefined && sessionToken !== '' && !usable(sessionToken))) refused();
    const token = sessionToken === undefined || sessionToken === '' ? undefined : sessionToken;
    context.registerSensitiveValues(secretAccessKey, ...(token === undefined ? [] : [token]));
    return sign({ accessKeyId, secretAccessKey, ...(token === undefined ? {} : { sessionToken: token }) });
  };
}

async function companionOrRefuse(companion: NonNullable<CredentialCandidate['readCompanion']>, candidate: CredentialCandidate, name: string): Promise<string> {
  let value: string | undefined;
  try { value = await companion.call(candidate, name); } catch { refused(); }
  // A JSON document (a principal or a key file) is never sent as an API key.
  if (!usable(value) || /\s/u.test(value) || value.startsWith('{')) refused();
  return value;
}

// A Bedrock API key replaces the signature: no X-Amz-* header is sent with it.
function bearer(request: Parameters<RequestAuthorizer>[0], context: Parameters<RequestAuthorizer>[1], token: string): Readonly<Record<string, string>> {
  context.registerSensitiveValues(token);
  const headers = { ...request.headers };
  for (const name of Object.keys(headers)) if (name.toLowerCase() === 'authorization' || name.toLowerCase().startsWith('x-amz-')) delete headers[name];
  headers['authorization'] = `Bearer ${token}`;
  return headers;
}

/**
 * Whether a profile can authorize with what is set: its credential and every
 * required companion, or, for a SigV4 profile that names one, a Bedrock API key alone.
 * With a first-party workload identity, a principal that is set decides alone:
 * ready where this host mints for it, and the key beside it is ignored.
 */
export function authorizationReady(profile: { readonly type: string }, credentialSet: boolean, companionSet: (name: string) => boolean,
  workloadIdentity?: { readonly principalSet: boolean; readonly admits: () => boolean }): boolean {
  if (workloadIdentity !== undefined && workloadIdentityUse(workloadIdentity.principalSet, credentialSet).principal) return workloadIdentity.admits();
  const bearerToken = profile.type === 'aws-sigv4' ? (profile as AwsSigV4AuthProfile).bearerTokenReference : undefined;
  // The key pair complete, or else the profile's Bedrock API key.
  return (credentialSet && companionReferences(profile).required.every(companionSet)) || (bearerToken !== undefined && companionSet(bearerToken));
}

/** The companion names a profile reads beside its credential reference: the required ones, then the optional ones. */
export function companionReferences(profile: { readonly type: string }): { readonly required: readonly string[]; readonly optional: readonly string[] } {
  // A Snowflake key-pair profile reads its user beside the key.
  if (profile.type === 'snowflake-keypair-jwt') return { required: [(profile as unknown as { readonly userReference: string }).userReference], optional: [] };
  if (profile.type !== 'aws-sigv4') return { required: [], optional: [] };
  const aws = profile as AwsSigV4AuthProfile;
  return {
    required: [aws.accessKeyIdReference],
    optional: [aws.sessionTokenReference, aws.bearerTokenReference].filter((name): name is string => name !== undefined),
  };
}
