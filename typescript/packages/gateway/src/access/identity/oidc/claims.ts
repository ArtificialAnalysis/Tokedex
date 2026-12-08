// A validated ID token's claims, reduced to what the gateway acts on
// (`NormalizedClaims`). Raw claims are never stored or logged: this is the
// only view of them anything downstream sees.
//
// Groups cross only while the provider declares `groups` trusted
// (`trustedClaims`, the default). A user can often edit their own profile
// fields at the provider; they cannot edit their groups.
// An absent groups claim is `null`, "unknown", never "in no groups", so a
// trimmed token or an Entra group overage never reads as removal from every
// group. Nor does it vouch for the roles someone holds: where groups decide
// them, that sign-in is refused (`provision.ts`). An overage is recognised and
// reported, so the refusal can say why.

import type { IDToken } from 'oauth4webapi';
import type { NormalizedClaims } from '../../contract/index.js';
import { normalizeEmail } from '../records.js';
import type { OidcProvider } from './config.js';

export const MAX_GROUPS = 500;
const MAX_CLAIM_LENGTH = 256;

function readPath(claims: Readonly<Record<string, unknown>>, path: string): unknown {
  let value: unknown = claims;
  for (const segment of path.split('.')) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function shortString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CLAIM_LENGTH ? value : undefined;
}

export interface ClaimsView {
  readonly claims: NormalizedClaims;
  /** Entra could not fit the user's groups in the token; `groups` is null. */
  readonly groupsOverage: boolean;
  /** The provider says (or is declared to vouch) that the email is the user's. */
  readonly emailVerified: boolean;
  /** Google's `hd`: the Workspace organisation the account belongs to, lower-cased; null when the token has none. */
  readonly hostedDomain: string | null;
  /**
   * Why an email claim the token did carry was set aside (`email` is then
   * null), for the log: an identity with no address is refused as outside
   * the domain rules, which would otherwise be all an operator sees. Never
   * the address itself.
   */
  readonly emailProblem: string | null;
}

export function normalizeClaims(provider: OidcProvider, token: IDToken): ClaimsView {
  const claims = token as unknown as Readonly<Record<string, unknown>>;
  let email: string | null = null;
  let emailProblem: string | null = null;
  if (claims['email'] !== undefined && claims['email'] !== null) {
    try {
      email = normalizeEmail(claims['email']);
    } catch (error) {
      emailProblem = `its email claim is not an address the gateway accepts (${error instanceof Error ? error.message : 'unreadable'})`;
    }
  }
  const emailVerified = email !== null && (provider.emailVerification === 'provider' || claims['email_verified'] === true);
  const trustsGroups = provider.trustedClaims.includes('groups');
  const rawGroups = trustsGroups ? readPath(claims, provider.claims.groups) : undefined;
  // Entra's overage: `_claim_names.groups` points at a Graph call instead of listing them.
  const namesGroups = typeof claims['_claim_names'] === 'object' && claims['_claim_names'] !== null && 'groups' in (claims['_claim_names'] as object);
  const groupsOverage = trustsGroups && rawGroups === undefined && (namesGroups || claims['hasgroups'] === true);
  let groups: readonly string[] | null = null;
  if (typeof rawGroups === 'string') groups = [rawGroups];
  else if (Array.isArray(rawGroups)) groups = rawGroups.map(shortString).filter((group): group is string => group !== undefined).slice(0, MAX_GROUPS);
  const name = shortString(claims['name']) ?? null;
  const authTime = typeof claims['auth_time'] === 'number' ? claims['auth_time'] * 1000 : undefined;
  const hd = claims['hd'];
  const hostedDomain = typeof hd === 'string' && hd.length > 0 && hd.length <= 253 ? hd.toLowerCase() : null;
  const directoryId = provider.scim?.linkClaim === 'oid' ? shortString(claims['oid']) : undefined;
  return {
    claims: {
      providerId: provider.id,
      issuer: token.iss,
      subject: token.sub,
      email,
      emailVerified,
      name,
      groups,
      ...(authTime === undefined ? {} : { authTime }),
      ...(directoryId === undefined ? {} : { directoryId }),
    },
    groupsOverage,
    emailVerified,
    hostedDomain,
    emailProblem,
  };
}

/**
 * Whether the provider may bring this identity in: its address is proven, and
 * the provider's domain rules admit it. Either rule alone restricts:
 * `hostedDomain` needs the token's `hd` to equal it, whatever the address's
 * domain; `allowedEmailDomains` needs the address's domain in the list. Set
 * together, both must hold. A provider with neither admits nobody this way.
 */
export function emailDomainAllowed(provider: OidcProvider, view: ClaimsView): boolean {
  const email = view.claims.email;
  if (email === null || !view.emailVerified) return false;
  const { allowedEmailDomains, hostedDomain } = provider;
  if (hostedDomain === null && allowedEmailDomains.length === 0) return false;
  if (hostedDomain !== null && view.hostedDomain !== hostedDomain) return false;
  return allowedEmailDomains.length === 0 || allowedEmailDomains.includes(email.slice(email.lastIndexOf('@') + 1));
}
