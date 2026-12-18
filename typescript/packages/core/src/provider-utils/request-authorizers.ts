import { ConfigurationError } from '../errors.js';
import { awsSigV4Authorizer, type AwsSigV4AuthProfile } from './aws-sigv4-auth.js';
import { createOAuth2JwtBearerExchanger, type OAuth2JwtBearerAuthProfile, type OAuth2JwtBearerExchanger } from './oauth2-jwt-bearer.js';
import { createSnowflakeKeyPairJwtSigner, type SnowflakeKeyPairJwtAuthProfile, type SnowflakeKeyPairJwtSigner } from './snowflake-keypair-jwt.js';
import { staticRequestAuthorizer, type RequestAuthorizer, type RequestAuthorizationContext, type StaticAuthProfile } from './request-authorization.js';
import { workloadIdentityPrincipalSet, workloadIdentityUse, type WorkloadIdentityMinter, type WorkloadIdentityProfile } from './workload-identity.js';

export type { OAuth2JwtBearerAuthProfile } from './oauth2-jwt-bearer.js';
export type { AwsSigV4AuthProfile } from './aws-sigv4-auth.js';
export type { SnowflakeKeyPairJwtAuthProfile } from './snowflake-keypair-jwt.js';

/** Whose credential an authorizer reads: a token cache never crosses these. */
export interface CredentialScope {
  /** The serving tenant. */
  readonly tenantId: string;
  /** The provider account the deployment bills to. */
  readonly providerTenantId: string;
  /** The name of the secret reference the credential is read from. */
  readonly reference: string;
}

/** One readable credential for a scope. It is read again on every request. */
export interface CredentialCandidate {
  /** Opaque; tells candidates for one scope apart and is never a secret. */
  readonly candidateId: string;
  /** Reads the credential's current value. */
  read(): string | Promise<string>;
  /**
   * Reads the credential's current value, undefined when it is not set. It
   * throws only on a custody fault, so a caller can tell an unset credential
   * from one that failed to read. A host that serves no AWS SigV4 profile with
   * a Bedrock API key may leave it out; such a profile then refuses on any
   * unreadable secret.
   */
  readIfSet?(): string | undefined | Promise<string | undefined>;
  /**
   * Reads another value of the same credential, by a name the profile gives,
   * such as an AWS access key id beside its secret. Undefined when it is not set.
   * A host that serves no profile with companions may leave it out.
   */
  readCompanion?(reference: string): string | undefined | Promise<string | undefined>;
}

/** Every request authorization profile a host can install. */
export type AuthProfile = StaticAuthProfile | OAuth2JwtBearerAuthProfile | AwsSigV4AuthProfile | SnowflakeKeyPairJwtAuthProfile;

/** A family of profiles a host installs as one: `static-header` covers `bearer` and `api-key`. */
export type AuthProfileKind = 'static-header' | 'oauth2-jwt-bearer' | 'aws-sigv4' | 'snowflake-keypair-jwt';

/** What a host builds its registry with. */
export interface RequestAuthorizerRegistryOptions {
  /** The kinds this host installs; a profile of any other kind is never ready. */
  readonly kinds: readonly AuthProfileKind[];
  /** The transport a token exchange uses; required when `oauth2-jwt-bearer` is installed. */
  readonly fetch?: typeof fetch;
  /** Milliseconds since the epoch, for token expiry and signing time; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * The process's workload identity minter. Without one, a deployment whose
   * principal is set is never ready and never authorized here.
   */
  readonly workloadIdentity?: WorkloadIdentityMinter;
}

/** The request authorizers one host installs, sharing one token cache. */
export interface RequestAuthorizerRegistry {
  /** Whether this host installs the profile's kind. Readiness asks this before any credential lookup. */
  supports(profile: { readonly type: string }): boolean;
  /** Whether this host mints for this principal: it parses and names a source bound to its binding. Reads no token. */
  admitsWorkloadIdentity(profile: WorkloadIdentityProfile, principal: string): boolean;
  /**
   * An authorizer for one scope and candidate; an uninstalled kind is refused here, before any read.
   * A first-party profile can also accept a reviewed workload identity. A configured principal
   * mints a bearer or a signing session. Only its absence selects the ordinary credential.
   */
  authorizer(profile: AuthProfile, scope: CredentialScope, candidate: CredentialCandidate, workloadIdentity?: WorkloadIdentityProfile): RequestAuthorizer;
}

const KINDS: readonly AuthProfileKind[] = ['static-header', 'oauth2-jwt-bearer', 'aws-sigv4', 'snowflake-keypair-jwt'];

function configuration(message: string): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

function kindOf(type: unknown): AuthProfileKind | undefined {
  if (type === 'bearer' || type === 'api-key') return 'static-header';
  if (type === 'oauth2-jwt-bearer') return 'oauth2-jwt-bearer';
  if (type === 'aws-sigv4') return 'aws-sigv4';
  if (type === 'snowflake-keypair-jwt') return 'snowflake-keypair-jwt';
  return undefined;
}

/** Builds the registry a host composes once and hands every deployment's authentication through. */
export function createRequestAuthorizerRegistry(options: RequestAuthorizerRegistryOptions): RequestAuthorizerRegistry {
  if (!Array.isArray(options.kinds) || options.kinds.some((kind) => !KINDS.includes(kind))) configuration('request authorization kinds are invalid');
  const installed = new Set(options.kinds);
  const now = options.now ?? Date.now;
  let exchanger: OAuth2JwtBearerExchanger | undefined;
  if (installed.has('oauth2-jwt-bearer')) {
    if (typeof options.fetch !== 'function') configuration('request authorization kind oauth2-jwt-bearer requires a fetch');
    exchanger = createOAuth2JwtBearerExchanger({ fetch: options.fetch, now });
  }
  const snowflake: SnowflakeKeyPairJwtSigner | undefined = installed.has('snowflake-keypair-jwt') ? createSnowflakeKeyPairJwtSigner({ now }) : undefined;
  const supports = (profile: { readonly type: string }) => {
    const kind = kindOf(profile.type);
    return kind !== undefined && installed.has(kind);
  };
  const minter = options.workloadIdentity;
  return {
    supports,
    admitsWorkloadIdentity: (profile, principal) => minter !== undefined && minter.admits(profile, principal),
    authorizer(profile, scope, candidate, workloadIdentity) {
      if (!supports(profile)) {
        const kind = kindOf(profile.type) ?? 'unknown';
        configuration(`request authorization kind ${kind} is not installed on this host`);
      }
      if (profile.type === 'aws-sigv4') {
        if (workloadIdentity === undefined) return awsSigV4Authorizer(profile, scope, candidate, now);
        if (workloadIdentity.exchange !== 'aws-web-identity' || workloadIdentity.reference !== 'AWS_BEDROCK_WORKLOAD_IDENTITY'
          || workloadIdentity.tokenEndpoint !== 'https://sts.{region}.amazonaws.com/') refused();
        return awsSigV4Authorizer(profile, scope, candidate, now, async (region, context) => {
          const principal = await principalOf(candidate, workloadIdentity, context);
          if (principal === undefined) return undefined;
          if (minter === undefined) refused();
          return minter.aws(workloadIdentity, region, scope, candidate.candidateId, principal, context);
        });
      }
      if (workloadIdentity?.exchange === 'aws-web-identity') refused();
      if (profile.type === 'snowflake-keypair-jwt') {
        if (workloadIdentity !== undefined) refused();
        return snowflake!.authorizer(profile, scope, candidate);
      }
      const fixed = profile.type === 'oauth2-jwt-bearer' ? exchanger!.authorizer(profile, scope, candidate) : staticRequestAuthorizer(profile, () => candidate.read());
      return workloadIdentity === undefined ? fixed : workloadIdentityAuthorizer(profile, fixed, workloadIdentity, scope, candidate, minter);
    },
  };
}

function refused(): never {
  configuration('Request authorization is unavailable');
}

async function principalOf(candidate: CredentialCandidate, identity: WorkloadIdentityProfile, context: RequestAuthorizationContext): Promise<string | undefined> {
  let principal: string | undefined;
  try { principal = await candidate.readCompanion?.(identity.reference); } catch { refused(); }
  if (!workloadIdentityUse(workloadIdentityPrincipalSet(principal)).principal || principal === undefined) return undefined;
  context.registerSensitiveValues(principal);
  return principal;
}

// A principal set in the binding mints a token, sent as `Authorization: Bearer`
// in place of the profile's key header. Without a principal the key is used. A
// key set beside a principal is ignored: a principal that fails never falls back to it.
function workloadIdentityAuthorizer(profile: StaticAuthProfile | OAuth2JwtBearerAuthProfile, fixed: RequestAuthorizer, workloadIdentity: WorkloadIdentityProfile, scope: CredentialScope, candidate: CredentialCandidate, minter: WorkloadIdentityMinter | undefined): RequestAuthorizer {
  return async (request, context) => {
    const principal = await principalOf(candidate, workloadIdentity, context);
    if (principal === undefined) return fixed(request, context);
    if (minter === undefined) configuration('request authorization kind workload-identity is not installed on this host');
    const token = await minter.token(workloadIdentity, scope, candidate.candidateId, principal, context);
    const headers = { ...request.headers };
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      if (lower === 'authorization' || lower === profile.header.toLowerCase()) delete headers[name];
    }
    headers['authorization'] = `Bearer ${token}`;
    if (workloadIdentity.exchange === 'anthropic-jwt-bearer') {
      const name = Object.keys(headers).find((key) => key.toLowerCase() === 'anthropic-beta');
      const betas = name === undefined ? [] : headers[name]!.split(',').map((beta) => beta.trim()).filter(Boolean);
      if (name !== undefined) delete headers[name];
      headers['anthropic-beta'] = [...betas.filter((beta) => beta !== workloadIdentity.anthropicBeta), workloadIdentity.anthropicBeta].join(',');
    }
    return headers;
  };
}
