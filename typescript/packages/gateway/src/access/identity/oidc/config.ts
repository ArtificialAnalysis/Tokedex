// The identity providers an install trusts, read once at boot from the file
// `TOKEDEX_OIDC_PROVIDERS_FILE` names, and from nowhere else: no API, no
// store record and no bearer credential can add or rebind a provider, so
// who may sign in is decided by whoever controls the deployment.
//
// The schema is strict: an unknown field refuses the boot, because a
// misspelt `allowedEmailDomains` silently dropped would turn a closed
// sign-up into an open one. Which groups map to which org role sits in
// `roleMapping.orgRoles`; workspace roles are bound on each workspace.
//
// Hardening the file itself enforces:
//   - `clientSecretEnv` must name an `TOKEDEX_OIDC_*` variable, so the file
//     cannot send, say, the master key to a token endpoint;
//   - multi-tenant issuers (Entra `common`, `organizations`, `consumers`) are
//     refused: anyone with any tenant could sign in;
//   - JIT needs an email-domain allow-list or a hosted domain;
//   - groups are read only while `groups` is declared trusted
//     (`trustedClaims`, default `groups`, and the only claim it may name);
//   - a file that could never take effect is refused rather than read: an
//     `owner` mapping without `allowSuperRole`, or org roles or JIT without
//     the groups claim trusted;
//   - the issuer passes the SSRF policy (`network.ts`);
//   - a `scim` block's tokens are `TOKEDEX_OIDC_*` variables that are set, at
//     least 43 characters (a typo guard: the docs generate 32 random bytes),
//     and never reused: not as each other, not at another provider and not as
//     the provider's client secret. Only their digests are kept.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import * as z from 'zod';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { IDENTITY_PROVIDER_ID_PATTERN } from '../../contract/index.js';
import { parseOrgRoleMapping, type OrgRoleMapping } from '../../workspaces/index.js';
import { endpointProblem, type EndpointPolicy } from './network.js';

export const OIDC_PROVIDERS_FILE_ENV = 'TOKEDEX_OIDC_PROVIDERS_FILE';

const SECRET_ENV = /^TOKEDEX_OIDC_[A-Z0-9_]+$/;
const CLAIM_PATH = /^[A-Za-z_][A-Za-z0-9_:-]*(?:\.[A-Za-z_][A-Za-z0-9_:-]*)*$/;

/** ID token signatures the gateway accepts, intersected with what discovery advertises. */
export const ID_TOKEN_ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA'] as const;

export interface OidcProvider extends EndpointPolicy {
  readonly id: string;
  readonly displayName: string;
  /** Exactly as the provider's tokens carry it. */
  readonly issuer: string;
  readonly clientId: string;
  /** Resolved from `clientSecretEnv` at boot; null for a public client. */
  readonly clientSecret: string | null;
  readonly tokenEndpointAuth: 'client_secret_basic' | 'client_secret_post' | 'none';
  readonly scopes: readonly string[];
  /** Lower-cased. When set, an address is admitted only if its domain is listed. */
  readonly allowedEmailDomains: readonly string[];
  /**
   * Lower-cased. When set, an identity is admitted only if its ID token's
   * `hd` equals it, whatever the address's domain (Google Workspace). Either
   * rule alone restricts; set together, both must hold.
   */
  readonly hostedDomain: string | null;
  /**
   * `claim`: an email counts as proven only with `email_verified: true`.
   * `provider`: the provider only ever issues addresses it verified (Entra
   * with verified domains, which never sends the claim); allowed only with
   * an email-domain allow-list.
   */
  readonly emailVerification: 'claim' | 'provider';
  readonly jit: boolean;
  /** Its links cannot be self-unlinked, and only its sign-ins keep a token-holder fresh. */
  readonly authoritative: boolean;
  readonly trustedClaims: readonly string[];
  readonly claims: {
    readonly groups: string;
  };
  readonly roleMapping: {
    readonly sync: 'on_login' | 'initial';
    readonly allowSuperRole: boolean;
    /** The groups that map to each org role, as `parseOrgRoleMapping` read them. */
    readonly orgRoles: OrgRoleMapping;
  };
  readonly stepUp: 'require_auth_time' | 'accept_fresh_login';
  readonly idTokenAlgorithms: readonly string[];
  /** Provisioning over SCIM at `/scim/v2/<id>`; null when the provider pushes nothing. */
  readonly scim: ScimProviderConfig | null;
}

export interface ScimProviderConfig {
  /**
   * Which ID-token claim carries the value the provider sends as a SCIM
   * `externalId`: `sub` (Okta's user id) or `oid` (Entra's object id). Only
   * an equal claim in a signed sign-in joins a SCIM record to a person.
   */
  readonly linkClaim: 'sub' | 'oid';
  /** SHA-256 of each bearer token accepted: the current one and, during a rotation, the next. */
  readonly tokenDigests: readonly Buffer[];
  /**
   * When set, the groups the provider pushes decide the roles of the people it
   * provisions, in place of their token's groups. `key` is the group attribute
   * the workspace bindings and `roleMapping.orgRoles` name, as the token's
   * groups claim carries it: `externalId` (Entra's object ids) or
   * `displayName` (Okta's names).
   */
  readonly groups: { readonly key: 'displayName' | 'externalId' } | null;
}

/** The shortest SCIM token accepted: `openssl rand -base64 32` gives 44 characters. */
const SCIM_TOKEN_MIN_LENGTH = 43;

export function scimTokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** One provider entry. docs/user-management/README.md §5.1 restates it field by field; config-reference.test.ts holds the two together. */
export const providerSchema = z.object({
  id: z.string().regex(IDENTITY_PROVIDER_ID_PATTERN),
  displayName: z.string().min(1).max(64),
  issuer: z.string().url(),
  clientId: z.string().min(1).max(256),
  clientSecretEnv: z.string().regex(SECRET_ENV, 'must name an TOKEDEX_OIDC_* variable').optional(),
  tokenEndpointAuth: z.enum(['client_secret_basic', 'client_secret_post', 'none']).default('client_secret_basic'),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/)).min(1).max(16).default(['openid', 'email', 'profile', 'groups']),
  allowedEmailDomains: z.array(z.string().min(1).max(253)).max(64).default([]),
  hostedDomain: z.string().trim().min(1).max(253).optional(),
  emailVerification: z.enum(['claim', 'provider']).default('claim'),
  jit: z.boolean().default(false),
  authoritative: z.boolean().default(true),
  // Group mapping is the only claim sync, so `groups` is the only claim to trust.
  trustedClaims: z.array(z.literal('groups', { error: 'the only trusted claim is groups' })).max(1).default(['groups']),
  claims: z.object({
    groups: z.string().regex(CLAIM_PATH).default('groups'),
  }).strict().prefault({}),
  roleMapping: z.object({
    sync: z.enum(['on_login', 'initial']).default('on_login'),
    allowSuperRole: z.boolean().default(false),
    // Checked by `parseOrgRoleMapping`, which names what is wrong with it.
    orgRoles: z.unknown().default({}),
  }).strict().prefault({}),
  stepUp: z.enum(['require_auth_time', 'accept_fresh_login']).default('require_auth_time'),
  idTokenAlgorithms: z.array(z.enum(ID_TOKEN_ALGORITHMS)).min(1).default([...ID_TOKEN_ALGORITHMS]),
  allowInsecureHttp: z.boolean().default(false),
  allowPrivateNetwork: z.boolean().default(false),
  scim: z.object({
    tokenEnv: z.string().regex(SECRET_ENV, 'must name an TOKEDEX_OIDC_* variable'),
    nextTokenEnv: z.string().regex(SECRET_ENV, 'must name an TOKEDEX_OIDC_* variable').optional(),
    linkClaim: z.enum(['sub', 'oid']),
    groups: z.object({ key: z.enum(['displayName', 'externalId']) }).strict().optional(),
  }).strict().optional(),
}).strict();

const fileSchema = z.object({ providers: z.array(z.unknown()).max(16) }).strict();

function refuse(where: string, why: string): never {
  throw new GatewayError('Configuration', `${OIDC_PROVIDERS_FILE_ENV} ${where}: ${why}`);
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

const MULTI_TENANT = /^\/(common|organizations|consumers)(\/|$)/i;
const GOOGLE_ISSUER = 'https://accounts.google.com';

export interface ProviderParseContext {
  readonly env: EnvSource;
  /** Where a provider that boots but may admit nobody is reported; `console.warn` when omitted. */
  readonly warn?: (message: string) => void;
}

function scimConfig(where: string, spec: z.infer<typeof providerSchema>, clientSecret: string | null, env: EnvSource): ScimProviderConfig | null {
  if (spec.scim === undefined) return null;
  const names = [spec.scim.tokenEnv, ...(spec.scim.nextTokenEnv === undefined ? [] : [spec.scim.nextTokenEnv])];
  const tokens = names.map((name) => {
    const token = env[name] ?? '';
    if (token === '') refuse(where, `scim: ${name} is not set`);
    if (token.length < SCIM_TOKEN_MIN_LENGTH) refuse(where, `scim: ${name} is shorter than ${SCIM_TOKEN_MIN_LENGTH} characters; generate one with openssl rand -base64 32`);
    if (clientSecret !== null && token === clientSecret) refuse(where, `scim: ${name} is the provider's client secret; a SCIM token is its own secret`);
    return token;
  });
  if (tokens.length === 2 && tokens[0] === tokens[1]) refuse(where, 'scim: tokenEnv and nextTokenEnv hold the same token');
  if (spec.scim.linkClaim === 'oid' && !spec.scopes.includes('profile')) refuse(where, 'scim: linkClaim oid needs the profile scope, which is what puts oid in the ID token');
  // Pushed groups keep roles current between sign-ins; an initial-only mapping would have nothing to keep current.
  if (spec.scim.groups !== undefined && spec.roleMapping.sync === 'initial') refuse(where, 'scim: groups decide roles as they change, which roleMapping.sync initial does not; use on_login');
  return { linkClaim: spec.scim.linkClaim, tokenDigests: tokens.map(scimTokenDigest), groups: spec.scim.groups ?? null };
}

export function parseProviders(raw: unknown, source: string, context: ProviderParseContext): readonly OidcProvider[] {
  const warn = context.warn ?? ((message: string) => console.warn(message));
  const file = fileSchema.safeParse(raw);
  if (!file.success) refuse(source, describeIssues(file.error));
  const providers: OidcProvider[] = [];
  for (const [index, entry] of file.data.providers.entries()) {
    const where = `${source} providers[${index}]`;
    const parsed = providerSchema.safeParse(entry);
    if (!parsed.success) refuse(where, describeIssues(parsed.error));
    const spec = parsed.data;
    if (providers.some((provider) => provider.id === spec.id)) refuse(where, `provider id ${spec.id} is used twice`);
    const issuer = new URL(spec.issuer);
    const problem = endpointProblem(spec.issuer, spec);
    if (problem !== undefined) refuse(where, `issuer ${issuer.origin} is refused: ${problem}`);
    if (issuer.hostname.toLowerCase() === 'login.microsoftonline.com' && MULTI_TENANT.test(issuer.pathname)) {
      refuse(where, 'a multi-tenant Entra issuer (common, organizations, consumers) lets any tenant sign in; use your tenant\'s issuer');
    }
    if (spec.tokenEndpointAuth !== 'none' && spec.clientSecretEnv === undefined) refuse(where, 'a confidential client names its secret with clientSecretEnv, or sets tokenEndpointAuth: none');
    const clientSecret = spec.clientSecretEnv === undefined ? null : (context.env[spec.clientSecretEnv] ?? '');
    if (clientSecret === '') refuse(where, `${spec.clientSecretEnv} is not set`);
    if (!spec.scopes.includes('openid')) refuse(where, 'scopes must include openid');
    const domains = spec.allowedEmailDomains.map((domain) => domain.trim().toLowerCase());
    const hostedDomain = spec.hostedDomain?.toLowerCase() ?? null;
    if (spec.jit && domains.length === 0 && hostedDomain === null) refuse(where, 'jit: true needs allowedEmailDomains or hostedDomain, or anyone the provider knows could create an account');
    if (spec.emailVerification === 'provider' && domains.length === 0) refuse(where, 'emailVerification: provider needs allowedEmailDomains');
    const orgRoles = parseOrgRoleMapping(spec.roleMapping.orgRoles, `${where}.roleMapping.orgRoles`);
    // A mapping that could never take effect is refused, not silently ignored.
    if ((orgRoles.owner?.length ?? 0) > 0 && !spec.roleMapping.allowSuperRole) refuse(where, 'roleMapping.orgRoles.owner can only be granted with roleMapping.allowSuperRole: true');
    if (!spec.trustedClaims.includes('groups')) {
      if (Object.values(orgRoles).some((groups) => groups.length > 0)) refuse(where, 'roleMapping.orgRoles maps groups, so trustedClaims must include groups');
      if (spec.jit) refuse(where, 'jit: true gives a new account the role its groups map to, so trustedClaims must include groups');
    }
    const scim = scimConfig(where, spec, clientSecret, context.env);
    for (const digest of scim?.tokenDigests ?? []) {
      const other = providers.find((provider) => provider.scim?.tokenDigests.some((held) => held.equals(digest)));
      if (other !== undefined) refuse(where, `scim: its token is also ${other.id}'s; each provider has its own, so one leaked token reaches one provider's people`);
    }
    if (hostedDomain !== null && issuer.origin !== GOOGLE_ISSUER) {
      warn(`[tokedex] ${OIDC_PROVIDERS_FILE_ENV} ${where}: hostedDomain is matched against the ID token's hd claim, which only Google (${GOOGLE_ISSUER}) sends; unless ${spec.id} sends a matching hd, nobody new gets in through it (no JIT account, no invite taken up at sign-in, no link)`);
    }
    providers.push({
      id: spec.id,
      displayName: spec.displayName,
      issuer: spec.issuer,
      clientId: spec.clientId,
      clientSecret,
      tokenEndpointAuth: spec.tokenEndpointAuth,
      scopes: spec.scopes,
      allowedEmailDomains: domains,
      hostedDomain,
      emailVerification: spec.emailVerification,
      jit: spec.jit,
      authoritative: spec.authoritative,
      trustedClaims: spec.trustedClaims,
      claims: { groups: spec.claims.groups },
      roleMapping: { sync: spec.roleMapping.sync, allowSuperRole: spec.roleMapping.allowSuperRole, orgRoles },
      stepUp: spec.stepUp,
      idTokenAlgorithms: spec.idTokenAlgorithms,
      allowInsecureHttp: spec.allowInsecureHttp,
      allowPrivateNetwork: spec.allowPrivateNetwork,
      scim,
    });
  }
  // Once every provider is read: a SCIM token that is any provider's client secret is refused too.
  for (const provider of providers) {
    const other = providers.find((candidate) => candidate.clientSecret !== null && provider.scim?.tokenDigests.some((held) => held.equals(scimTokenDigest(candidate.clientSecret!))));
    if (other !== undefined) refuse(`${source} providers[${providers.indexOf(provider)}]`, `scim: its token is ${other.id}'s client secret; a SCIM token is its own secret`);
  }
  return providers;
}

/** The providers the env names, or none when it names no file. */
export function loadProviders(context: ProviderParseContext): readonly OidcProvider[] {
  const path = context.env[OIDC_PROVIDERS_FILE_ENV];
  if (path === undefined || path.trim() === '') return [];
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return refuse(path, 'the file cannot be read');
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return refuse(path, `the file is neither YAML nor JSON (${error instanceof Error ? error.message.split('\n')[0] : 'parse error'})`);
  }
  return parseProviders(raw, path, context);
}
