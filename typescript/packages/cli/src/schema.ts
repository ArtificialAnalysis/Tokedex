import { commandName } from './command-name.js';
import { namespace, command, enumeration, option, fixedHttp, field, noHttp, id, globalOptions, globalConstraints } from './schema/builders.js';
import { safeInput, write, safeInputConstraint, maskedRead, notPolicyMasked, peopleSafety, maskedWrite, publicRequestSafety } from './schema/presets.js';
import { authMethods, config, profile } from './schema/gateway.js';
import { providerKeys, apiKeys } from './schema/keys.js';
import { budgets, usage, spend, limits } from './schema/spend.js';
import { peopleOutput, inviteDelivery, inviteSafety, inviteConstraints } from './schema/people.js';
import { catalogueCommands, catalogueRead, catalogueWrite, publication } from './schema/catalogue.js';
import { alerts, alertChannels, alertOutputSafety } from './schema/alerts.js';
import { ssoProviders, identitySettings, identityValues } from './schema/identity.js';
import { workspaces, idpBindings, stagedChanges, workspaceRead, workspaceWrite, stagedApproval } from './schema/workspaces.js';
import { observability, observedSafety, tooLongNote } from './schema/observability.js';
import { audit, eventSafety } from './schema/audit.js';
import type { CommandNode, OptionSpec } from './schema/types.js';

const root = namespace(commandName, 'manage your Tokedex gateway', [
  namespace('auth', 'Sign in with the browser or a token, and manage saved profiles', [
    command('auth login', 'Sign in with the browser or save a token', [
      enumeration('method', 'browser (the default when no token is supplied) or token', ['browser', 'token']),
      option('name', 'Browser sign-in: the token\'s name in Account → Access tokens (default: <command> on <hostname>)'),
      enumeration('expires-in', 'Browser sign-in: how long the token lasts (default 30d)', ['1d', '7d', '30d', '90d']),
      option('no-browser', 'Browser sign-in: print the sign-in page\'s address instead of opening it', 'boolean'),
      ...safeInput,
    ], {
      operation: { id: 'auth.login', ...write, target: 'profile', availability: 'implemented', http: fixedHttp('POST /control/v1/cli-sign-in/start', 'POST /control/v1/cli-sign-in/redeem', 'GET /control/v1/me', 'POST /control/v1/me/revoke') },
      constraints: [safeInputConstraint],
      description: `Browser sign-in (--method browser, the default when no token is supplied): prints a code, opens the gateway's /cli-sign-in page, and waits while you approve the code there from your own dashboard sign-in, confirming it's you if you signed in more than ten minutes ago (through single sign-on: signed in at your identity provider more than ten minutes ago, or the provider does not say when). Only enter a code your own terminal shows you. The gateway then issues a personal access token that acts as you, with what you may do at each use and never more, minus the dashboard-only actions; it ends when it expires (--expires-in, default 30d, at most 90d), when you sign out everywhere or change your password, and when it is revoked under Account → Access tokens or by auth logout. Uses --host, TOKEDEX_HOST or the selected profile's saved origin, in that order. With a terminal on stderr and no configured host, explicit profile or saved origin, it announces and uses http://localhost:4000. It never retries another address. This local default requires a direct connection and keeps the browser on http://localhost:4000. If you use an HTTP proxy, add localhost to your existing NO_PROXY list or pass --host explicitly. For single sign-on, pass the trusted public gateway address with --host. Browser sign-in refuses TOKEDEX_TOKEN, --value-file and --value-stdin. Without --method and with no terminal on stderr, nothing is started: pass --method browser or supply a token. The request expires after ten minutes. A denial or an expiry exits 3 (SIGN_IN_DENIED, SIGN_IN_EXPIRED). If the CLI cannot confirm token delivery, it exits 7 (SIGN_IN_DELIVERY_UNCONFIRMED) and keeps the profile as it was. Revoke any token issued by that sign-in under Account → Access tokens before trying again. The token is saved to the selected profile like a token login's, and signing in again into that profile revokes the token its previous browser sign-in issued. Token login (--method token): supply exactly one of --value-file, --value-stdin or TOKEDEX_TOKEN; existing credentials are never login inputs. File/stdin accept one UTF-8 token and at most one final newline (8194 bytes); stdin is limited to 3 seconds. Files must be owner-owned mode 0600 regular files with no symlinks or unsafe writable ancestors. Validate with GET /control/v1/me before saving or replacing the selected bearer profile. An explicit supplied token may intentionally rebind that profile to a new origin; the old saved credential survives a failed validation or a save that fails before it commits. TOKEDEX_TOKEN requires --host or TOKEDEX_HOST and never uses a saved profile origin. File/stdin host: --host, TOKEDEX_HOST, selected profile origin; profile: --profile, TOKEDEX_PROFILE, default. No remote default. XDG_CONFIG_HOME must already exist; it and its ancestors are never created. When unset, HOME must already exist; only HOME/.config (0700) and the profile files below it may be created. Missing required roots fail without creating a partial tree; create the root manually or set XDG_CONFIG_HOME to an existing directory. Profiles use owner-owned POSIX directory 0700 and files 0600 under the profile root, with exclusive nonsecret per-profile locks and atomic replacement. Every default-root write syncs HOME, then .config and the profile files before publication, even when .config already exists; nothing above HOME is synced. Explicit-root writes sync only from XDG_CONFIG_HOME down to the profile files, never its ancestors or a separate HOME. Required pre-publication sync failures refuse the write; post-publication failures report committed-but-uncertain durability, not rollback. Insecure existing state is refused, not repaired. Local protection is not encryption and does not protect against the same OS user or root; crash-abandoned locks require manual inspection. Master keys receive a break-glass warning, never an escalation fallback. --dry-run reads no saved profile, secret file or stdin, sends no request and creates nothing; it reports an unavailable basis, unchecked by the gateway, and may not show the saved origin. Dry-run requires no credential source; TOKEDEX_TOKEN, when set, is used only to mask the token preview. ${maskedRead} A masking failure saves no bearer profile.`,
      output: { version: 1, fields: [
        field('profile', 'public-profile', 'Selected name and canonical origin only; origin may be unobserved during dry-run'),
        field('principal', 'public-principal|null', 'Fresh validated kind, public id and name; null during dry-run'),
        field('breakGlass', 'boolean|null', 'Validated break-glass status; null during dry-run'),
        field('expiresAt', 'string|null', 'When the saved token expires; null when it never does, and during dry-run'),
        field('warning', 'string|null', 'A master-key break-glass warning, or a previous browser sign-in\'s token left unrevoked; never a credential'),
        field('preview', 'write-preview|null', 'Requested replacement only, with an unavailable basis; no secret input or saved profile is read'),
      ] },
      examples: [
        { command: `${commandName} auth login --host https://gateway.example.test`, description: 'Sign in with the browser' },
        { command: `${commandName} auth login --host https://gateway.example.test --no-browser --expires-in 7d`, description: 'Sign in from another machine\'s browser, for a week' },
        { command: `${commandName} auth login --method token --host https://gateway.example.test --value-stdin --json`, description: 'Validate and protect a redirected bearer token' },
        { command: `${commandName} auth login --method token --profile staging --dry-run --json`, description: 'Preview the requested replacement without reading a saved profile or secret input' },
      ],
    }),
    command('auth status', 'Inspect credential source and permissions without secrets', [], {
      description: `Read fresh GET /control/v1/me using ephemeral TOKEDEX_TOKEN first, otherwise the selected protected bearer profile. Explicit invalid or refused environment input never falls back. TOKEDEX_TOKEN requires --host or TOKEDEX_HOST and never uses a saved profile origin. Stored-token host: --host, TOKEDEX_HOST, selected profile canonical origin; no remote default. Profile: --profile, TOKEDEX_PROFILE, default (an explicit default wins). A supplied host differing in scheme, name or port from the saved profile's is refused before its credential is sent. Environment bearers never persist implicitly. With an explicit or environment host and token, the saved profile is not opened. The credential's expiry (expiresAt) and whether browser sign-in issued it (source.browserSignIn) are reported; a browser sign-in issues a token, never a dashboard session. HTTPS is required except exact localhost, 127.0.0.1 or [::1] HTTP origins. Redirects and retries are refused; the whole request is limited to 3 seconds, or --timeout, and the response to 1 MiB. Only public principal fields and permissions are returned, never grants, CSRF, tokens or cookies. This read still reaches the gateway with --dry-run and may record read usage; it does not preview writes. ${maskedRead}`,
      operation: { id: 'auth.status', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/me') },
      output: { version: 1, fields: [
        field('principal', 'public-principal', 'Route-derived kind, public id and display name only'),
        field('permissions', 'string[]', 'Public permission names reported by the gateway'),
        field('installPermissions', 'string[]', 'Public install-wide permission names reported by the gateway'),
        field('breakGlass', 'boolean', 'Whether the gateway identifies this credential as break-glass'),
        field('expiresAt', 'string|null', 'When the token expires, as the gateway reports it; null when it never does'),
        field('source', 'bearer-source', 'Canonical origin, profile label, resolution sources and whether browser sign-in issued the credential; never the credential'),
        field('notices', 'notice[]', 'What the gateway asks you to pass on, such as a newer Tokedex release to upgrade to; empty when there is none'),
      ] },
      examples: [
        { command: `${commandName} auth status --host https://gateway.example.test --json`, description: 'Inspect TOKEDEX_TOKEN without reading or saving a profile' },
        { command: `${commandName} auth status --profile staging --json=principal,permissions`, description: 'Read fresh public fields with the saved profile when TOKEDEX_TOKEN is unset' },
      ],
    }),
    command('auth logout', 'Sign out: remove the saved profile and revoke a browser sign-in\'s token', [], {
      operation: { id: 'auth.logout', ...write, target: 'profile', availability: 'implemented', http: fixedHttp('POST /control/v1/me/revoke') },
      description: 'Remove only the named local bearer profile selected by --profile, TOKEDEX_PROFILE, default. TOKEDEX_TOKEN, including invalid input, never selects or changes the selected saved profile; when set, it is used only to mask output. A supplied --host or TOKEDEX_HOST must still match the saved canonical origin. A token that browser sign-in issued for this profile is revoked on the gateway first (POST /control/v1/me/revoke, with the token itself); the profile is removed even when the gateway does not confirm it, and a warning says the token stays valid until it expires or is revoked under Account → Access tokens. A token you supplied with token login is not revoked, since it may be in use elsewhere: logout only removes it from this machine. POSIX ownership, 0700 directory, 0600 regular file, no-symlink and exclusive-lock checks still apply; insecure state is not repaired. A missing profile fails explicitly. --dry-run reads no saved profile or secret files, creates no parents/locks/tempfiles and reports only requested local removal with unavailable basis, never remote revocation. Real logout masks its output with the saved token and TOKEDEX_TOKEN (when set); a mask-limit refusal (OUTPUT_MASK_LIMIT, exit 7) happens before removal and leaves the profile in place.',
      output: { version: 1, fields: [
        field('profile', 'public-profile', 'Selected name and canonical origin only; origin may be unobserved during dry-run'),
        field('removed', 'boolean', 'Whether the selected local bearer profile was removed; false during dry-run'),
        field('remoteRevoked', 'boolean', 'Whether the gateway revoked a token browser sign-in issued; false for a token login\'s token and during dry-run'),
        field('warning', 'string|null', 'Set when a browser sign-in\'s token could not be revoked on the gateway'),
        field('preview', 'write-preview|null', 'Requested local removal only; null after execution'),
      ] },
      examples: [
        { command: `${commandName} auth logout --profile staging --json`, description: 'Remove the selected saved profile, revoking a browser sign-in\'s token' },
        { command: `${commandName} auth logout --profile staging --dry-run --json`, description: 'Preview the requested local removal without reading the saved profile' },
      ],
    }),
    authMethods,
  ], { description: 'login signs in with the browser, approving a code in the dashboard for a personal access token, or validates and saves a token you supply; profiles are host-bound and saved locally. status reads fresh public identity, permissions and expiry, preferring ephemeral TOKEDEX_TOKEN. logout removes the selected saved profile, revoking a token that browser sign-in issued for it. methods reads the gateway\'s public sign-in configuration and sends no credential. POSIX permissions are local protection, not encryption. Dashboard-only commands stay dashboard-only: a browser sign-in issues a token, never a dashboard session.' }),
  command('api', 'Send an admin HTTP request', [
    { ...option('field', 'Repeat key=value; booleans, null and safe integers are typed; @file or @- reads UTF-8 text; nested [key] and final [] arrays supported. Query parameters for GET/HEAD or with --input, otherwise JSON body'), aliases: ['F'], repeatable: true },
    option('input', 'Read a JSON body from a regular file or - for stdin; UTF-8, at most 1 MiB; stdin limited to 3 seconds', 'path'),
  ], { arguments: [enumeration('METHOD', 'HTTP method; GET, HEAD and OPTIONS are non-mutating; only GET/HEAD are bodyless', ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], true),
      { ...option('path', 'Origin-relative admin path, optionally with query parameters'), required: true }],
    operation: { id: 'api', ...write, availability: 'implemented', effect: 'http-method', http: { kind: 'dynamic' } },
    description: 'Accepts origin-relative paths only; redirects and cross-origin requests are refused. Uses auth status host-bound bearer rules. Successful JSON bodies are printed after mandatory recursive masking, before selection/jq; █ marks masked fields or values. Names containing token, secret, password, key, credential, authorization or cookie are masked, including csrfToken and revealed tokens. Response-derived strings under those names, and response values learned from credential links, secret assignments and embedded JSON, become global echo aliases only at 8 characters or longer; shorter strings are masked in place but may remain visible under innocent names, preserving short public metadata such as live. Request-secret aliases, known bearers and recognized tokedex_<family>_ credentials retain no minimum; a response Bearer value is masked in place and becomes an echo alias only at 8 characters or longer. Numbers, booleans and null under secret names are masked in place, not collected as global echo strings, except that a non-negative integer or null under a token-count name such as contextWindowTokens is public. RFC 3339 timestamps and gateway entity ids (such as ws_ and a ULID) under secret names are masked in place but never become echo aliases. CLI source labels do not feed name-based echo collection; known bearer echoes are still scrubbed there. Strings containing secret markers, credential links (#reset/#invite and secret parameters), any tokedex_<family>_ credential, Bearer text, embedded secret JSON/assignments or known bearer echoes (even short values/property names) are replaced WHOLE, not partially reconstructed. Raw text and up to two tolerant percent-decoding rounds are checked independently; invalid sequences stay opaque and any ambiguous/failed decoding masks the whole string, including public literal percentages. Over-masking public values and key metadata is intentional; there is no off switch. Arbitrary unknown secrets under innocent names or beyond the inspected encodings cannot be inferred. Excessive depth, node/secret counts, masked-name collisions or masking work fail closed on the whole value with a fixed notice naming only the limit kind. Non-JSON/unreadable bodies are withheld with a notice, all response headers remain private, and gateway errors use safe mapped diagnostics. Revealing admin routes carry a credential-masked notice when output is masked. Inference-key creation points to api-keys create --token-file or --secretless; do not repeat an accepted write to recover a masked credential. GET/HEAD reject --input bodies. --dry-run reads explicit input files/stdin and shows the masked actual method/path/body without HTTP or saved-credential lookup; authentication and gateway acceptance remain unverified.',
    output: { version: 1, fields: [
      field('request', 'masked-request', 'Actual masked method/path; body included only in dry-run, otherwise withheld; █ marks masking'),
      field('response', 'masked-response|null', 'HTTP success status and masked JSON body, or withheld notice; no response headers'),
      field('source', 'masked-bearer-source', 'Masked connection provenance; dry-run origin may be unobserved'),
      field('preview', 'write-preview|null', 'Preview of a request that is not sent, unchecked by the gateway; null after execution'),
    ] },
  }),
  namespace('gateway', 'Run a single local gateway', [
    command('gateway run', 'Start the gateway and dashboard in the foreground', [
      option('docker', 'Use the matching published Docker image with a persistent volume', 'boolean'),
    ], {
      description: 'Start on loopback (default port 4000). Node installs the matching runtime with npm on first use. Docker runs only with --docker. Neither mode loads .env or prints the master key. Stop with Ctrl+C. Use --dry-run to preview without installing or launching. JSON output is available for previews only.',
      environment: [{ name: 'HOME', description: 'Home directory for the Node runtime cache and gateway state' }],
      examples: [
        { command: `${commandName} gateway run`, description: 'Run with Node and reuse ~/.tokedex' },
        { command: `${commandName} gateway run --docker`, description: 'Run with Docker and reuse the tokedex-gateway-data volume' },
      ],
      related: ['auth login --help', 'doctor --help'],
      operation: { id: 'gateway.run', effect: 'write', target: 'framework', availability: 'implemented', http: noHttp },
      output: { version: 1, fields: [
        field('runtime', 'string', 'Selected runtime, node or docker'),
        field('version', 'string', 'Exact release matching this CLI'),
        field('state', 'string', 'Default state directory or volume name'),
      ] },
    }),
  ], { description: 'Start a local gateway without a source checkout.', environment: [] }),
  command('doctor', 'Check connection, auth, release, catalogue and backend information', [], {
    operation: { id: 'doctor', effect: 'read', target: 'http', availability: 'implemented',
      http: fixedHttp('GET /healthz', 'GET /control/v1/me', 'GET /control/v1/release') },
    description: `Read-only health, bearer login, release and catalogue checks. The release and catalogue come from GET /control/v1/release with the same bearer: gatewayVersion.version is the Tokedex release (X.Y.Z), or source for a build that is not an exact release; catalogueVersion.revision is the catalogue this replica serves, releaseRevision the one this release ships, and isReleaseCatalogue whether they are the same. Both are unavailable, with an error code, when that read fails, as it does on a gateway stopped in catalogue recovery. gatewayVersion.update is the gateway's daily check for a newer Tokedex release: state is available, current, unknown (not checked yet, or GitHub unreachable), off (TOKEDEX_UPDATE_CHECK=off) or source; latest and url name the newest release; catalogue is known when that release upgrades this gateway's catalogue, or check. While a newer release is out, notices carries one update entry whose message to pass on to the person. Every other command that reads the control API prints that message on stderr at most once a day for each gateway, and only where tdx keeps saved profiles. Backend details are explicitly unavailable: no provider/backend probes are made. Uses auth status host-bound bearer rules. Once connection inputs resolve, the independent check report remains on stdout; exits 1 if connection or login fails, otherwise 0. Release unavailability alone is not fatal; inspect ok/available and error fields. --dry-run remains read-only and performs the same reads. The login section is masked with the full output-mask policy together with the whole gateway reply and request before selection/jq; █ marks masked values. ${notPolicyMasked} A login reply that cannot be masked within the fixed limits reports login error OUTPUT_MASK_LIMIT and no values.`,
    output: { version: 1, fields: [
      field('connection', 'connection-check', 'Validated health result or safe error code'),
      field('login', 'login-check', 'Projected bearer identity and permissions or safe error code'),
      field('gatewayVersion', 'release-identity', 'The release (X.Y.Z or source), its environment, optional commit and the gateway\'s daily update check, or unavailable'),
      field('catalogueVersion', 'catalogue-revision', 'The served and release catalogue revisions and whether they match, or unavailable'),
      field('backend', 'unavailable-check', 'Explicitly unavailable; no backend probes'),
      field('source', 'bearer-source', 'Canonical origin, profile label and resolution sources; never the credential'),
      field('notices', 'notice[]', 'What the gateway asks you to pass on, such as a newer Tokedex release to upgrade to; empty when there is none'),
    ] },
  }),
  config,
  profile,
  namespace('providers', 'Manage provider credentials', [providerKeys('providers keys')],
    { description: 'Manage the credentials the gateway uses to call providers.' }),
  apiKeys,
  budgets,
  usage,
  spend,
  limits,
  namespace('users', 'Manage people and their role assignments', [
    command('users list', 'List people', [], {
      description: `Requires users.read. Read one gateway page; hasMore and nextCursor expose truncation without automatic pagination. ${peopleSafety}`,
      operation: { id: 'users.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/users') },
      output: peopleOutput('users', 'hasMore', 'nextCursor'),
    }),
    command('users show', 'Read a person', [id()], {
      description: `Requires users.read or self visibility (your own user). ${peopleSafety}`,
      operation: { id: 'users.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/users/:userId') },
      output: peopleOutput('user'),
    }),
    command('users edit', 'Update core user metadata', [id(), option('name', 'Display name')], {
      operation: { id: 'users.edit', ...write, http: fixedHttp('PATCH /control/v1/users/:userId') },
      hidden: true,
    }),
    ...['enable', 'disable'].map((action) => command(`users ${action}`, `${action === 'enable' ? 'Enable' : 'Disable'} a person`, [id()], {
      description: `Requires install-wide users.manage. ${action === 'disable'
        ? 'For a person your identity provider provisions over SCIM, disable holds them disabled whatever the provider sends, even someone the provider has already deactivated.'
        : 'For a person your identity provider provisions over SCIM, enable releases your hold; they are then active only while the provider says they are.'} ${peopleSafety}`,
      operation: { id: `users.${action}`, ...write, availability: 'implemented', http: fixedHttp(`POST /control/v1/users/:userId/${action}`) },
      output: peopleOutput('user', 'preview'),
    })),
    command('users role', 'Replace roles in one place with a role', [id(), option('role-id', 'Public role id from the gateway', 'string', true),
      option('workspace-id', 'Limit replacement to this workspace; omitted means install scope')], {
      description: `Requires users.manage in the selected place. PUT sends one assignment and explicitly names its place (install scope by default, or --workspace-id). This replaces the caller-managed roles IN THAT PLACE, not roles elsewhere; IdP-managed roles and server subset/last-owner rules remain in force. No concurrency precondition or current-state diff is inferred. ${peopleSafety}`,
      operation: { id: 'users.role', ...write, availability: 'implemented', http: fixedHttp('PUT /control/v1/users/:userId/role-assignments') },
      output: peopleOutput('user', 'preview'),
    }),
    command('users remove', 'Unavailable: offboarding requires an interactive session', [id()], {
      description: `There is NO DELETE user route. Removal is terminal POST deprovision from a reviewed offboarding plan, session-only with step-up and possible one-shot credential transfers. This CLI cannot execute it. Use the dashboard; no request, authentication or profile read is attempted. Dry-run shows only the route with body null (the required reviewed decisions are unavailable), never a fake deletion. ${peopleSafety}`,
      operation: { id: 'users.remove', ...write, http: fixedHttp('GET /control/v1/users/:userId/offboarding', 'POST /control/v1/users/:userId/deprovision') },
      output: peopleOutput('preview'),
    }),
  ], { description: `List, show, change a role in one place, disable and enable people. Removal is explicitly unavailable; there is no DELETE user route. ${peopleSafety}` }),
  namespace('invites', 'Manage one-shot invitation links', [
    command('invites list', 'List invitations', [], {
      description: `Requires users.read. Read the gateway's bounded invitation list (at most 1000 stored rows); no pagination or completeness is inferred. ${peopleSafety}`,
      operation: { id: 'invites.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/invites') },
      output: peopleOutput('invites'),
    }),
    command('invites create', 'Create an invitation', [option('target', 'Public target JSON: {role} or {workspaceId, role, accessEndsAt?}', 'json', true),
      option('email', 'Optional recipient address; required by the gateway for admin-grade targets'),
      option('expires-in-hours', 'Integer lifetime from 1 to 168 hours; admin-grade gateway limit is 24 hours', 'integer'), ...inviteDelivery], {
      description: `Requires invites.create for the target. ${inviteSafety}`,
      operation: { id: 'invites.create', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/invites') },
      constraints: inviteConstraints, output: peopleOutput('invite', 'delivery', 'preview'),
    }),
    command('invites regenerate', 'Revoke and replace an invitation with a new link', [id(),
      option('expires-in-hours', 'Integer lifetime from 1 to 168 hours; admin-grade gateway limit is 24 hours', 'integer'), ...inviteDelivery], {
      description: `Requires invites.create for the target. The gateway revokes the old invitation and creates a new one under the caller's authority; it does not inherit the old inviter's authority. ${inviteSafety}`,
      operation: { id: 'invites.regenerate', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/invites/:inviteId/regenerate') },
      constraints: inviteConstraints, output: peopleOutput('invite', 'delivery', 'preview'),
    }),
    command('invites revoke', 'Revoke an invitation', [id()], {
      description: `Requires invites.create or users.manage for the target. ${peopleSafety}`,
      operation: { id: 'invites.revoke', ...write, availability: 'implemented', http: fixedHttp('DELETE /control/v1/invites/:inviteId') },
      output: peopleOutput('invite', 'preview'),
    }),
  ], { description: inviteSafety }),
  namespace('sessions', 'Inspect sessions; interactive revocation is unavailable', [
    command('sessions list', 'List a person\'s sessions, or explain own-session unavailability', [option('user-id', 'Person id; requires install-wide users.read')], {
      description: `With --user-id, GET /users/:userId/sessions is bearer-reachable with install-wide users.read. Without it, GET /sessions is session-only and unavailable; no request, authentication or profile read is attempted. Reads with --dry-run still perform the same authorized GET. ${peopleSafety}`,
      operation: { id: 'sessions.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/users/:userId/sessions') },
      output: peopleOutput('sessions'),
    }),
    command('sessions revoke', 'Unavailable: session revocation requires an interactive session', [option('user-id', 'Person whose sessions would be revoked; omitted means your own'),
      option('id', 'Public session id; never a credential'), option('all', 'All sessions of the person, or all your OTHER sessions when no user-id', 'boolean')], {
      description: `All session revocation routes are session-only; another person's sessions also require install users.manage and step-up. This bearer-only CLI refuses without authentication, requests or profile reads. Use the dashboard. Dry-run shows the selected DELETE route only, without dispatch. ${peopleSafety}`,
      operation: { id: 'sessions.revoke', ...write, http: fixedHttp('DELETE /control/v1/sessions', 'DELETE /control/v1/sessions/:sessionId', 'DELETE /control/v1/users/:userId/sessions', 'DELETE /control/v1/users/:userId/sessions/:sessionId') },
      constraints: [{ kind: 'exactlyOne', options: ['id', 'all'] }], output: peopleOutput('preview'),
    }),
  ], { description: 'List a named person\'s sessions with --user-id and install-wide users.read. Own-session listing and every revocation route require an interactive dashboard session and are unavailable in this bearer-only CLI; use the dashboard. Unavailable commands refuse before requests or profile reads; write dry-runs only preview the selected route.' }),
  ...catalogueCommands,
  alerts,
  alertChannels,
  ssoProviders,
  identitySettings,
  workspaces,
  idpBindings,
  stagedChanges,
  observability,
  audit,
  command('schema', 'Print the command tree', [], {
    description: 'Print the serializable command schema, including inherited global flags, help fields and the fixed exit-code registry.',
    operation: { id: 'schema', target: 'framework', effect: 'read', availability: 'implemented', http: noHttp },
    output: { version: 1, fields: [field('schema', 'command-schema', 'Complete serializable command contract')] },
  }),
  command('completion', 'Generate shell completion', [], {
    description: 'Generate a completion script from this command schema. JSON returns the script in data.script.',
    arguments: [{ ...enumeration('shell', 'Completion shell', ['bash', 'zsh', 'fish'], true) }],
    operation: { id: 'completion', target: 'framework', effect: 'read', availability: 'implemented', http: noHttp },
    output: { version: 1, fields: [field('script', 'string', 'Shell completion script')] },
  }),
  command('guide', 'Print bundled agent getting-started material', [], {
    description: 'Print public agent documentation bundled from the docs site at CLI build time, with a live documentation link. No runtime fetch, credentials or local profiles. Default topic: for-agents. sdk and gateway select the corresponding quickstart; llms prints a compact navigation-derived machine index. JSON returns topic, url and content.',
    arguments: [{ ...enumeration('topic', 'Bundled documentation topic', ['for-agents', 'sdk', 'gateway', 'llms']) }],
    operation: { id: 'guide', target: 'framework', effect: 'read', availability: 'implemented', http: noHttp },
    output: { version: 1, fields: [field('topic', 'string', 'Selected guide topic'),
      field('url', 'string', 'Live documentation URL'), field('content', 'string', 'Build-time public Markdown snapshot')] },
  }),
  command('open', 'Print or open the logged-in host dashboard', [option('no-browser', 'Only print the dashboard URL', 'boolean')], {
    description: 'Resolve the host with the same origin-bound bearer/profile rules as auth status; no remote default. Validate fresh GET /control/v1/me before printing or opening. Browser login is separate: no credential is placed in the URL or sent to the opener. Pages are fixed root-mounted static dashboard routes; default: index. --json and --no-browser only print. Linux without DISPLAY/WAYLAND_DISPLAY or a missing opener only prints. Otherwise use the system opener without a shell, forwarding only desktop environment variables, not credentials. --help does not resolve a connection. --dry-run resolves a URL without a request or browser launch. Classified non-read so jq preflight precedes any effects.',
    arguments: [{ ...enumeration('page', 'Dashboard page', ['index', 'api-keys', 'providers', 'users', 'usage', 'events', 'playground', 'account', 'workspaces']) }],
    operation: { id: 'open', target: 'http', effect: 'write', availability: 'implemented', http: fixedHttp('GET /control/v1/me') },
    output: { version: 1, fields: [field('url', 'string', 'Canonical host dashboard URL without credentials'),
      field('opened', 'boolean', 'Whether the system browser opener completed successfully')] },
  }),
], {
  description: 'Manage a running gateway through its management endpoints with a token, such as an admin key: API keys, budgets and spend, people, workspaces, models, observability and the audit log. Run any command with --help, or schema --json for every command at once. To administer a gateway\'s own store on its machine, without the server, see `tokedex-gateway --help`.',
  examples: [
    { command: `${commandName} guide`, description: 'Read the guide for coding agents, starting with setting up a gateway for a person' },
    { command: `${commandName} auth status --host https://gateway.example.test --json`, description: 'Inspect an ephemeral bearer credential without saving it' },
    { command: `${commandName} schema --json`, description: 'Inspect the command contract' },
    { command: `${commandName} doctor --help`, description: 'Inspect the read-only diagnostic interface' },
  ], related: ['guide', 'auth --help', 'providers --help', 'schema --json'],
});

/**
 * Paragraphs that many command descriptions share. The generated command
 * reference explains each once and links to it from every command that uses it;
 * --help keeps the full text.
 */
export const sharedHelpText = {
  maskedRead, maskedWrite, publicRequestSafety, peopleSafety, inviteSafety, observedSafety, alertOutputSafety,
  eventSafety, catalogueRead, catalogueWrite, publication, workspaceRead, workspaceWrite, identityValues, tooLongNote, stagedApproval,
} as const;

export const commandSchema = {
  schemaVersion: 'tokedex.cli-help.v1',
  successVersion: 'tokedex.cli.v1',
  helpVersion: 'tokedex.cli-help.v1',
  errors: { shape: { error: { code: 'string', hint: 'string', fix: 'string' } } },
  exitCodes: [
    { code: 0, meaning: 'success' }, { code: 1, meaning: 'internal' }, { code: 2, meaning: 'usage' },
    { code: 3, meaning: 'authentication' }, { code: 4, meaning: 'forbidden' }, { code: 5, meaning: 'not_found' },
    { code: 6, meaning: 'conflict' }, { code: 7, meaning: 'unavailable' },
  ],
  globalOptions, globalConstraints,
  versionOutput: { version: 1, fields: [field('version', 'string', 'CLI package version')] },
  helpOutput: { version: 1, fields: [
    ...['path', 'summary', 'description', 'usage', 'arguments', 'options', 'constraints', 'operation', 'environment',
      'examples', 'related', 'output', 'errors', 'exitCodes', 'children'].map((name) => field(name, 'help-metadata', `Command ${name}`)),
  ] },
  root,
};

export function* walkCommands(node: CommandNode = commandSchema.root, path: readonly string[] = []): Generator<{ node: CommandNode; path: readonly string[] }> {
  yield { node, path };
  for (const child of node.children) yield* walkCommands(child, [...path, child.name]);
}

export function publicChildren(node: CommandNode): readonly CommandNode[] {
  return node.children.filter((child) => child.hidden !== true);
}

export function* publicCommands(node: CommandNode = commandSchema.root, path: readonly string[] = []): Generator<{ node: CommandNode; path: readonly string[] }> {
  yield { node, path };
  for (const child of publicChildren(node)) yield* publicCommands(child, [...path, child.name]);
}

function publicNode(node: CommandNode): CommandNode {
  return { ...node, children: publicChildren(node).map(publicNode) };
}

/** The schema command's output: every command except hidden ones. */
export const publicSchema = { ...commandSchema, root: publicNode(commandSchema.root) };

export function optionsFor(node: CommandNode): readonly OptionSpec[] {
  return [...node.options, ...commandSchema.globalOptions];
}
