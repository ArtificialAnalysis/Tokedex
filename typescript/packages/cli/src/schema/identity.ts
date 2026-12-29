import { namespace, command, fixedHttp, field, option, sessionOnly, example } from './builders.js';
import { maskedRead, publicRequestSafety, maskedWrite, write } from './presets.js';
import { commandName } from '../command-name.js';

const ssoMeaning = 'SSO providers are the OIDC identity providers people sign in through, configured in the file TOKEDEX_OIDC_PROVIDERS_FILE names; they are unrelated to the provider credentials that providers keys manages.';

export const identityValues = 'Every reply value, including booleans, integers, sync and discovery.state, is masked; only the CLI constant source (always file) is added back afterwards. Values are masked under neutral CLI names and printed under the gateway\'s field names, so passwordLogin, minPasswordLength and allowLocalPasswordForSsoUsers are not erased by name and normally print real values; a number that echoes a secret elsewhere in the reply prints as █.';

const ssoReason = 'discovery.reason is the gateway\'s free error text from its last identity-provider fetch, or why discovery is disabled: untrusted, and masked like any string; a reason that is empty, longer than 4096 UTF-16 code units, contains C0/DEL/C1 controls (U+0000–001F, U+007F–009F), bidi marks (U+061C, U+200E, U+200F), embeddings/overrides (U+202A–202E), isolates (U+2066–2069) or echoes the bearer prints as █ without refusing the reply in human and JSON output. Other provider text with those controls or bidi characters is invalid: list refuses it with INVALID_RESPONSE; check reports CHANGE_APPLIED_RESPONSE_INVALID after the gateway accepted the write. Printable neighbors and ordinary multilingual text remain valid. Public configuration names such as TOKEDEX_PUBLIC_URL remain visible; registered credential prefixes still trigger masking.';

const ssoProviderOutput = 'id, displayName, source, issuerHost, redirectUri, enabled, jit, authoritative, allowedEmailDomains, sync, trustedClaims and discovery (state, with checkedAt, retryAt and reason where the gateway sends them); never a client secret';

const identityDashboardOnly = (route: string, rule: string) => `Unavailable to this bearer-only CLI: ${route} ${rule} Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read.`;

const identityManage = 'is session-only: the gateway serves it only to an interactive dashboard sign-in holding install-wide identity.manage, with a recent sign-in (step-up) every time.';

export const ssoProviders = namespace('sso-providers', 'Inspect SSO (OIDC sign-in) providers', [
  command('sso-providers list', 'List SSO providers and their discovery status', [], {
    description: `Requires install-wide identity.read. Read every SSO provider the SSO providers file (TOKEDEX_OIDC_PROVIDERS_FILE) configures, with its discovery status. The client secret is never sent. --dry-run still performs this read. ${ssoMeaning} ${ssoReason} ${maskedRead} ${identityValues} ${publicRequestSafety}`,
    operation: { id: 'sso-providers.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/sso-providers') },
    output: { version: 1, fields: [field('ssoProviders', 'public-sso-provider[]', `Each SSO provider's ${ssoProviderOutput}`)] },
  }),
  command('sso-providers check', 'Make the gateway rediscover an SSO provider now', [option('id', 'SSO provider id from sso-providers list; never a credential', 'string', true)], {
    description: `Requires install-wide identity.read. The gateway fetches this SSO provider's OIDC discovery document now, ignoring its retry backoff: an outbound request from the gateway to the identity provider, so this is classified as a write and jq filters are preflighted before dispatch. A completed failing discovery is reported in discovery, not as an error; an unknown id is not found. The gateway waits up to 5 seconds for the identity provider. This command allows a bounded 6-second whole request, including reading the reply, to leave time for that fetch and response overhead, or --timeout when that is longer. If the deadline expires before response headers are received, check fails with REQUEST_TIMEOUT (exit 7, outcome unknown): the gateway may still record the result. If success headers were received but the reply body stalls past the deadline, check fails with CHANGE_APPLIED_RESPONSE_INVALID (exit 1): the gateway accepted the change, but its reply could not be read safely. In either case, inspect it afterwards with sso-providers list before repeating the check. No automatic retry is made. Dry-run reads no profile or credential, sends no request and creates no files; the gateway has not checked its preview. ${ssoMeaning} ${ssoReason} ${publicRequestSafety} ${maskedWrite} ${identityValues}`,
    operation: { id: 'sso-providers.check', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/sso-providers/:providerId/check') },
    output: { version: 1, fields: [field('ssoProvider', 'public-sso-provider', `The checked SSO provider's ${ssoProviderOutput}`),
      field('preview', 'write-preview|null', 'Requested check, unchecked by the gateway; null after execution')] },
  }),
  sessionOnly('sso-providers test-result', 'Read an SSO test result (dashboard only)', 'GET /control/v1/sso-providers/test-results/:resultId',
    identityDashboardOnly('GET /control/v1/sso-providers/test-results/:resultId', 'is session-bound: a test result belongs to the interactive dashboard session that ran the SSO test. The route admits bearers with install-wide identity.read, but the gateway answers not found to every other caller, so a bearer can never read a result; this command is session-only.')),
  namespace('sso-providers scim', 'Inspect what an SSO provider provisions over SCIM', [
    command('sso-providers scim list', 'List the SCIM users waiting, removed or in conflict, and the people SCIM does not manage', [option('id', 'SSO provider id from sso-providers list; never a credential', 'string', true)], {
      description: `Requires install-wide users.read. Read one SSO provider's SCIM inventory: waiting lists pushed users joined to no person yet (the person's next sign-in through the provider joins them); removed lists users the provider deleted or you offboarded, each refused until you allow provisioning again; unmanaged lists people who sign in through the provider but are not provisioned by it, so its deactivation does not reach them; conflicts lists users joined to one person while another signs in as that identity, whose status changes the gateway refuses until reconciled; linksWithoutDirectoryId counts, at an oid provider, people whose link has no object id yet, whom a push cannot find until they sign in once. A provider without SCIM is not found. Check it before assigning people at the identity provider. --dry-run still performs this read. ${maskedRead} ${publicRequestSafety}`,
      operation: { id: 'sso-providers.scim.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/sso-providers/:providerId/scim') },
      examples: example('sso-providers scim list', '--id <provider-id> --json', 'List what the provider has pushed and who it cannot reach'),
      output: { version: 1, fields: [field('scim', 'public-scim-inventory', 'The provider id; waiting, removed and conflicts as SCIM users (id, userName, externalId and the person each is joined to, or null; conflicts add signsInAs); unmanaged people (id, display name, email, status); linksWithoutDirectoryId')] },
    }),
    command('sso-providers scim allow-again', 'Allow a removed SCIM user to be provisioned again (dashboard only)', [option('id', 'SSO provider id from sso-providers list; never a credential', 'string', true),
      option('record-id', 'SCIM user id from sso-providers scim list removed; never a credential', 'string', true)], {
      description: identityDashboardOnly('DELETE /control/v1/sso-providers/:providerId/scim-users/:recordId', 'is session-only: clearing a removed SCIM user can undo an offboarding, so the gateway serves it only to an interactive dashboard sign-in holding install-wide users.manage, with a recent sign-in (step-up) every time. In the dashboard it is Allow provisioning again, on the person\'s Profile tab or on the provider\'s card under Members, Sign-in.'),
      operation: { id: 'sso-providers.scim.allow-again', effect: 'write', target: 'http', availability: 'session-only', http: fixedHttp('DELETE /control/v1/sso-providers/:providerId/scim-users/:recordId') },
    }),
  ], { description: 'SCIM provisioning for one SSO provider. list works with a bearer holding install-wide users.read; allow-again is dashboard-only (session-only with step-up).' }),
], {
  description: `${ssoMeaning} list and check work with a bearer holding install-wide identity.read, and scim list with users.read. test-result and scim allow-again are dashboard-only: results belong to the dashboard session that ran the SSO test, and allowing provisioning again needs a fresh dashboard sign-in. SSO providers are configured in the SSO providers file (TOKEDEX_OIDC_PROVIDERS_FILE), not through this CLI.`,
  examples: [
    { command: `${commandName} sso-providers list --json`, description: 'List SSO providers and their discovery status' },
    { command: `${commandName} sso-providers check --id <provider-id> --json`, description: 'Make the gateway rediscover one SSO provider now' },
    { command: `${commandName} sso-providers check --id <provider-id> --dry-run --json`, description: 'Preview a check without any request' },
    { command: `${commandName} sso-providers scim list --id <provider-id> --json`, description: 'Check who a provider\'s SCIM pushes can find' },
  ], related: ['identity-settings --help', 'providers --help', 'auth status --help'],
});

export const identitySettings = namespace('identity-settings', 'Inspect sign-in and session settings', [
  command('identity-settings show', 'Read identity settings', [], {
    description: `Requires install-wide identity.read. Read password login, single sign-on requirement, password length, session lifetimes, the sign-out epoch, whether SSO users may keep a local password, the number of configured SSO providers and the gateway's warnings. --dry-run still performs this read. ${maskedRead} ${identityValues} ${publicRequestSafety}`,
    operation: { id: 'identity-settings.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/identity-settings') },
    output: { version: 1, fields: [field('identitySettings', 'public-identity-settings',
      'passwordLogin, ssoRequired, minPasswordLength, sessionIdleMinutes, sessionAbsoluteHours, sessionEpoch, allowLocalPasswordForSsoUsers, providers (configured SSO provider count) and warnings; every value masked under neutral names, so settings normally print real values')] },
  }),
  sessionOnly('identity-settings set', 'Change identity settings (dashboard only)', 'PUT /control/v1/identity-settings',
    identityDashboardOnly('PUT /control/v1/identity-settings', identityManage)),
  sessionOnly('identity-settings sign-out-everyone', 'Sign everyone out (dashboard only)', 'POST /control/v1/identity-settings/sign-out-everyone',
    identityDashboardOnly('POST /control/v1/identity-settings/sign-out-everyone', `${identityManage} It ends every session and signs the asking session back in.`)),
], {
  description: 'Sign-in and session settings. show works with a bearer holding install-wide identity.read; set and sign-out-everyone are dashboard-only (session-only with step-up). SSO providers are the OIDC identity providers people sign in through, in the separate sso-providers namespace, unrelated to the provider credentials that providers keys manages.',
  examples: [
    { command: `${commandName} identity-settings show --json`, description: 'Read identity settings' },
    { command: `${commandName} identity-settings show --json --jq .data.identitySettings.ssoRequired`, description: 'Check whether single sign-on is required' },
  ], related: ['sso-providers --help', 'auth status --help'],
});
