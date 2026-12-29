import { namespace, command, fixedHttp, field } from './builders.js';
import { commandName } from '../command-name.js';
import { gatewayInfoMasking, gatewayInfoExamples } from './presets.js';

const gatewayAccountNotLocal = `This is your gateway account profile, not the local connection profile that the global --profile flag or TOKEDEX_PROFILE selects and auth login/logout manage; --profile only chooses which saved local credential is used for the read.`;

export const config = namespace('config', 'Inspect compiled gateway configuration', [
  command('config show', 'Read the compiled providers and routers', [], {
    description: `Requires install-wide status.read. Reads GET /control/status: the compiled providers and routers. Stored provider credential binding names are never printed, even when the gateway includes them for credentials.read; use ${commandName} providers keys list for binding names. Those names remain in the masking context, so a printed id containing one prints as █. ${gatewayInfoMasking('')}`,
    operation: { id: 'config.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/status') },
    output: { version: 1, fields: [
      field('providers', 'compiled-provider[]', 'Compiled providers: groupId, clientDialectId, publicModelId, enabled and listed'),
      field('routers', 'compiled-router[]', 'Compiled routers: modelGroupId and publicModelId'),
    ] },
    examples: gatewayInfoExamples('config show', 'providers'),
    related: ['providers keys list --help', 'audit status --help'],
  }),
], {
  description: `Read compiled gateway configuration (status.read). Provider credential binding names are never printed here; use ${commandName} providers keys list.`,
  examples: [
    { command: `${commandName} config show --json`, description: 'Read the compiled providers and routers' },
  ], related: ['audit status --help', 'observability status --help', 'providers keys list --help'],
});

export const authMethods = command('auth methods', 'Read the public sign-in configuration', [], {
  description: `Reads the public GET /auth/v1/config, which needs no credential: the sign-in methods the gateway offers, whether single sign-on is required, whether this is a first run, browser session settings and the issued credential prefixes. No Authorization header or credential is sent. Host: --host, TOKEDEX_HOST, otherwise the selected local connection profile's saved origin; that profile's credential is used only to mask output, never sent. Without --host or TOKEDEX_HOST the selected profile's file-safety checks apply (an unsafe profile refuses with PROFILE_UNSAFE); --host or TOKEDEX_HOST skips any profile read. A 401 or 403 keeps its usual code and exit but says no credential was sent. Renamed for name safety: session.cookie is session.browserBound, session.csrfHeader is session.antiForgeryHeader and tokenPrefixes is issuedPrefixes. ${gatewayInfoMasking('Each method type (oidc, password or bearer) is printed as the CLI\'s own validated literal.')}`,
  operation: { id: 'auth.methods', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /auth/v1/config') },
  output: { version: 1, fields: [
    field('methods', 'auth-method[]', 'type oidc with id and displayName; type password with breakGlassOnly and minLength; type bearer with accepts'),
    field('ssoRequired', 'boolean', 'Whether single sign-on is required'),
    field('firstRun', 'boolean', 'Whether no gateway account exists yet'),
    field('session', 'auth-session', 'browserBound: sessions ride a browser cookie; antiForgeryHeader: the request header name the dashboard sends'),
    field('issuedPrefixes', 'issued-prefixes', 'Public prefixes of issued inference and management credentials'),
  ] },
  examples: gatewayInfoExamples('auth methods --host https://gateway.example.test', 'methods,ssoRequired'),
  related: ['auth login --help', 'profile show --help'],
});

const accountSessionOnly = (path: string, summary: string, route: string, who: string) => command(path, summary, [], {
  description: `Unavailable to this bearer-only CLI: ${route} is session-only: ${who}. Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read. ${gatewayAccountNotLocal}`,
  operation: { id: path.replaceAll(' ', '.'), effect: 'write', target: 'http', availability: 'session-only', http: fixedHttp(route) },
  related: ['profile show --help', 'open --help'],
});

export const profile = namespace('profile', 'Your own gateway account profile (not a local connection profile)', [
  command('profile show', 'Read your gateway account profile', [], {
    description: `Reads GET /control/v1/profile for the credential in use; any authenticated principal may read its own. kind is master, management_key or user. master: accountsExist and breakGlass. management_key: id. user: id, the user view (as users show reads it), localSignInSet (the gateway's hasPassword: whether a local sign-in secret is set), localSignInAllowed (the gateway's mayHoldPassword), lastSsoSignInAt and stepUpUntil (null for a bearer, which has no sign-in session). Fields that do not apply to kind are null. ${gatewayAccountNotLocal} ${gatewayInfoMasking('kind is printed as the CLI\'s own validated literal.')}`,
    operation: { id: 'profile.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/profile') },
    output: { version: 1, fields: [
      field('kind', 'string', 'master, management_key or user'),
      field('id', 'string|null', 'Admin key id or user id; null for master'),
      field('accountsExist', 'boolean|null', 'master: whether any gateway account exists'),
      field('breakGlass', 'boolean|null', 'master: whether this credential is break-glass'),
      field('user', 'public-user|null', 'user: id, names, email, status, origin, creator, manageability, role assignments, last sign-in and linked identities'),
      field('localSignInSet', 'boolean|null', 'user: whether a local sign-in secret is set'),
      field('localSignInAllowed', 'boolean|null', 'user: whether this account may hold a local sign-in secret'),
      field('lastSsoSignInAt', 'string|null', 'user: last single sign-on time'),
      field('stepUpUntil', 'string|null', 'user: end of the recent sign-in window; null without a session'),
    ] },
    examples: gatewayInfoExamples('profile show', 'kind,id'),
    related: ['profile identities --help', 'auth status --help'],
  }),
  command('profile identities', 'List single sign-on identities linked to your account', [], {
    description: `Reads GET /control/v1/profile/identities: the linked single sign-on identities of your own gateway account. Only a person has identities: a user principal, including a personal access token. The gateway refuses master keys and admin keys (FORBIDDEN, exit 4). ${gatewayAccountNotLocal} ${gatewayInfoMasking('')}`,
    operation: { id: 'profile.identities', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/profile/identities') },
    output: { version: 1, fields: [field('identities', 'linked-identity[]', 'Id, provider id and display name, issuer host, link time and whether the provider is authoritative')] },
    examples: gatewayInfoExamples('profile identities', 'identities'),
    related: ['profile show --help'],
  }),
  accountSessionOnly('profile create', 'Create the first gateway account (dashboard only)', 'POST /control/v1/profile',
    'the gateway creates the first account only from the master key\'s own interactive dashboard session'),
  accountSessionOnly('profile edit', 'Change your gateway account display name (dashboard only)', 'PATCH /control/v1/profile',
    'only a person\'s own interactive dashboard session may change their profile'),
  accountSessionOnly('profile password', 'Set or change your local sign-in secret (dashboard only)', 'POST /control/v1/profile/password',
    'only a person\'s own interactive dashboard session may set it, and secrets are never accepted as command input'),
], {
  description: `Read your own gateway account profile and its linked identities with a bearer. ${gatewayAccountNotLocal} Creating the first account, editing the profile and setting a local sign-in secret are session-only and refuse with SESSION_REQUIRED before any request or read; use the gateway dashboard.`,
  examples: [
    { command: `${commandName} profile show --json`, description: 'Read the gateway account behind the credential in use' },
    { command: `${commandName} --profile staging profile show --json`, description: 'Read it with the saved local connection profile named staging' },
  ], related: ['auth status --help', 'auth login --help'],
});
