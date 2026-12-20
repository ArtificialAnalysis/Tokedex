import { commandName } from './command-name.js';

export type ValueType =
  | { kind: 'boolean' | 'string' | 'url' | 'path' | 'integer' | 'json' | 'datetime' | 'field-list' | 'usd' | 'signed-usd' }
  | { kind: 'enum'; values: readonly string[] };

export interface InputSpec {
  name: string;
  description: string;
  type: ValueType;
  required: boolean;
  repeatable: boolean;
  default: string | number | boolean | null;
}

export interface OptionSpec extends InputSpec {
  aliases: readonly string[];
  environment?: string;
}

export type ConstraintSpec =
  | { kind: 'exactlyOne' | 'atMostOne'; options: readonly string[] }
  | { kind: 'requires'; option: string; required: string }
  | { kind: 'requiredUnless'; option: string; unlessAny: readonly string[] }
  | { kind: 'requiredWhen'; option: string; value: string; required: string };

export interface OutputField {
  name: string;
  type: string;
  description: string;
  sensitive: false;
}

export type HttpDependencies =
  | { kind: 'fixed'; routes: readonly string[] }
  | { kind: 'dynamic' | 'none' };

export interface CommandNode {
  name: string;
  summary: string;
  description: string;
  arguments: readonly InputSpec[];
  options: readonly OptionSpec[];
  constraints: readonly ConstraintSpec[];
  environment: readonly { name: string; description: string }[];
  examples: readonly { command: string; description: string }[];
  related: readonly string[];
  operation: null | {
    id: string;
    effect: 'read' | 'write' | 'http-method';
    target: 'framework' | 'http' | 'profile';
    // session-only: the gateway serves the route only to interactive sessions, so this bearer-only CLI always
    // refuses it with zero effects (no request, credential, profile or file read), --dry-run included.
    availability: 'implemented' | 'not-implemented' | 'session-only';
    http: HttpDependencies;
  };
  // ndjson: one complete envelope per line as records arrive; --jq is refused.
  output: { version: 1; fields: readonly OutputField[]; format?: 'ndjson' };
  children: readonly CommandNode[];
  // Kept and dispatchable, but absent from help, schema output, completion, the reference and suggestions.
  hidden?: true;
}

const option = (name: string, description: string, kind: ValueType['kind'] = 'string', required = false): OptionSpec => ({
  name, description, type: kind === 'enum' ? { kind, values: [] } : { kind }, required,
  aliases: [], repeatable: false, default: kind === 'boolean' ? false : null,
});
const enumeration = (name: string, description: string, values: readonly string[], required = false): OptionSpec => ({
  ...option(name, description, 'string', required), type: { kind: 'enum', values },
});
const field = (name: string, type: string, description: string): OutputField => ({ name, type, description, sensitive: false });

const environment = [
  { name: 'TOKEDEX_HOST', description: 'Gateway address; --host takes precedence' },
  { name: 'TOKEDEX_PROFILE', description: 'Profile name; --profile takes precedence' },
  { name: 'TOKEDEX_TOKEN', description: 'Token for this run only, such as an admin key; requires --host or TOKEDEX_HOST; never printed, and saved only by auth login' },
  { name: 'TOKEDEX_TIMEOUT', description: 'Seconds each gateway request may take, 1-600; --timeout takes precedence' },
  { name: 'XDG_CONFIG_HOME', description: 'Existing absolute directory whose tokedex/ folder holds saved profiles; unset, $HOME/.config is used (HOME must exist)' },
  { name: 'HTTP_PROXY', description: 'Always honored for HTTP and as HTTPS fallback without Node proxy opt-in; lowercase http_proxy takes precedence' },
  { name: 'HTTPS_PROXY', description: 'Always honored for HTTPS regardless of NODE_USE_ENV_PROXY or NODE_OPTIONS; lowercase https_proxy takes precedence' },
  { name: 'NO_PROXY', description: 'Direct-host exclusions for CLI transport, independent of Node proxy opt-in; lowercase no_proxy takes precedence' },
];

const globalOptions: readonly OptionSpec[] = [
  { ...option('help', 'Show help; runs nothing', 'boolean'), aliases: ['h'] },
  option('version', 'Print the CLI version; reads no profile, credential or host', 'boolean'),
  { ...option('host', 'Gateway address: an HTTPS origin, or HTTP on localhost, 127.0.0.1 or [::1]', 'url'), environment: 'TOKEDEX_HOST' },
  { ...option('profile', 'Profile: 1-64 lowercase ASCII letters, digits, dots, underscores or hyphens; start with a letter or digit'), default: 'default', environment: 'TOKEDEX_PROFILE' },
  option('json', 'Print versioned JSON; optionally keep only these comma-separated fields of data', 'field-list'),
  option('jq', 'Filter the masked JSON with your installed jq; requires --json. A command that is not a read checks that the filter compiles before it sends anything. A filter that fails after a write exits 1 with CHANGE_APPLIED_JQ_FAILED and the unfiltered JSON on stdout: the change was applied. Under --dry-run the same failure is PREVIEW_JQ_FAILED, with nothing applied'),
  option('dry-run', 'Show what a write would send without sending it; reads still run', 'boolean'),
  { ...option('timeout', 'Seconds each gateway request may take, 1-600; default 3 for a read and 15 for a write; a command that needs longer keeps its own', 'integer'), environment: 'TOKEDEX_TIMEOUT' },
];

const globalConstraints: readonly ConstraintSpec[] = [{ kind: 'requires', option: 'jq', required: 'json' }];

const fixedHttp = (...routes: string[]): HttpDependencies => ({ kind: 'fixed', routes });
const noHttp: HttpDependencies = { kind: 'none' };

function command(path: string, summary: string, options: readonly OptionSpec[] = [],
  extra: Partial<CommandNode> = {}): CommandNode {
  return {
    name: path.split(' ').at(-1)!, summary,
    description: 'Runtime execution is not implemented yet; this command documents the planned interface.',
    arguments: [], options, constraints: [], environment,
    examples: [
      { command: `${commandName} ${path} --help`, description: 'Inspect flags and safety requirements' },
      { command: `${commandName} ${path} --help --json`, description: 'Inspect machine-readable help without execution' },
    ],
    related: ['schema --json', 'auth status --help'],
    operation: { id: path.replaceAll(' ', '.'), effect: 'read', target: 'http', availability: 'not-implemented', http: noHttp },
    // Route-owned public output projections will be added with runtime implementations.
    output: { version: 1, fields: [] }, children: [], ...extra,
  };
}

function namespace(path: string, summary: string, children: readonly CommandNode[], extra: Partial<CommandNode> = {}): CommandNode {
  return command(path, summary, [], { operation: null, children, ...extra });
}
const write = { effect: 'write', target: 'http', availability: 'not-implemented' } as const;
const id = () => option('id', 'Public resource id; never a credential', 'string', true);
const name = () => option('name', 'Display name', 'string', true);
const safeInput = [option('value-file', 'Read a credential only from this file', 'path'),
  option('value-stdin', 'Read a credential from standard input', 'boolean')];
const safeInputConstraint: ConstraintSpec = { kind: 'atMostOne', options: ['value-file', 'value-stdin'] };
const tokenFile = () => option('token-file', 'New owner-only token file; never overwrite an existing path', 'path');
const secretless = () => option('secretless', 'Create an offer without issuing a token', 'boolean');
const modelPolicy = [
  { ...option('allowed-model', `Exact public model id from ${commandName} models list; repeat for multiple ids`), repeatable: true },
  option('all-models', 'Request every model allowed by workspace policy', 'boolean'),
];
const providerPolicy = [
  { ...option('allowed-provider', 'Exact catalogue provider id; repeat for multiple ids'), repeatable: true },
  option('all-providers', 'Remove the additional key restriction; workspace provider policy still applies', 'boolean'),
];
const notPolicyMasked = 'Checked booleans, values the CLI sets itself and its source field (where present) print unmasked; source is only checked to exclude the token.';
const maskedPublicOutput = `Secrets in the output are masked, judged against the whole request and gateway reply, before --json selects fields or --jq runs; █ marks a masked value. ${notPolicyMasked}`;
const maskedRead = `${maskedPublicOutput} A reply that exceeds the masking limits fails with OUTPUT_MASK_LIMIT (exit 7) and prints no values.`;
const maskedWrite = `${maskedPublicOutput} The request is masked on its own first; if it exceeds the masking limits, the command fails with OUTPUT_MASK_LIMIT (exit 7) and sends nothing. A --dry-run preview has no reply, so it is masked against the request and TOKEDEX_TOKEN (when set) only. If the gateway accepts a write but its reply exceeds the limits, the command exits 1 with its applied-but-invalid error and prints no values; a preview that exceeds them fails with OUTPUT_MASK_LIMIT (exit 7).`;
const publicRequestSafety = 'Values you pass are checked against TOKEDEX_TOKEN (when set) and the gateway\'s token prefixes; under --dry-run a token saved only in a profile cannot be compared, because the profile is not read.';
const peopleSafety = 'Every value in the reply is masked before --json, --jq or any other output, and masking fails closed; a secret under an ordinary-looking name cannot be recognised. Under --dry-run a write shows its method, path and body with no diff, unchecked by the gateway, and sends no request, reads no credential or profile and writes no file. Invalid input is refused before anything happens. The gateway still decides permissions, which roles you may grant and which people an identity provider owns; changes to admin-level people need a dashboard session with a fresh sign-in, which this token-only CLI cannot provide. The CLI never escalates or retries.';
const peopleOutput = (...names: string[]): CommandNode['output'] => ({ version: 1, fields: [
  ...names.map((name) => field(name, name === 'preview' ? 'write-preview|null' : 'masked-route-data',
    name === 'preview' ? 'Requested method, path and body only, with no diff and unchecked by the gateway; null after execution' : 'Gateway data after mandatory CLI masking; █ marks masked values')),
  field('notice', 'string', 'Present instead of data when masking withholds the entire result'),
] });
const inviteDelivery = [tokenFile(), option('secretless', 'Explicitly discard the minted invitation link without displaying it; not a gateway mint flag', 'boolean')];
const inviteConstraints: readonly ConstraintSpec[] = [
  { kind: 'atMostOne', options: ['token-file', 'secretless'] },
  { kind: 'requiredUnless', option: 'token-file', unlessAny: ['secretless', 'dry-run'] },
];
const inviteSafety = `The gateway reveals a raw invitation URL once. Reserve a NEW owner-only 0600 --token-file before minting; existing files are never overwritten. The file contains the complete invitation link, never stdout, JSON, jq, hints or previews. Alternatively --secretless explicitly discards that link locally: the gateway still mints it, and no secretless field is sent. Masked or malformed links are never reported as delivered. Delivery failure or an uncertain write requires private state inspection, never blind repetition; no credential fallback is printed. ${peopleSafety}`;
const apiKeys = namespace('api-keys', 'Manage API keys (tokedex_ik_)', [
  command('api-keys list', 'List API keys', [], {
    description: `Read one gateway page of public key metadata. hasMore and nextCursor report truncation; tokens, grants, extensions and secret generations are withheld. ${maskedRead} Large pages can exceed these limits; ${commandName} api GET /control/v1/inference-keys --field limit=20 --json reads a smaller page through the generic api command, masked by the same policy.`,
    operation: { id: 'api-keys.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/inference-keys') },
    output: { version: 1, fields: [field('keys', 'public-key[]', 'Key id, name, status, creation and expiry only'),
      field('hasMore', 'boolean', 'Whether the gateway has another page'), field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page')] },
  }),
  command('api-keys view', 'Read an API key by public id', [id()], {
    description: `Requires inference_keys.read. Read one key's public metadata: id, name, status, creation, expiry, allowed models and providers, and each secret generation's number and state (current, grace or retired). Tokens, verifiers, owners, grants, extensions and secret-generation timestamps are withheld. Reads are read-only and --dry-run still reads. ${maskedRead}`,
    operation: { id: 'api-keys.view', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/inference-keys/:keyId') },
    output: { version: 1, fields: [field('key', 'public-key-detail', 'Key id, name, status, creation, expiry, allowedModels and allowedProviders (null for no additional restriction) and generations (number and state only)')] },
  }),
  command('api-keys create', 'Create an API key or a secretless offer', [
    name(), ...modelPolicy, ...providerPolicy, option('description', 'Non-secret description'),
    option('expires-at', 'Absolute ISO-8601 expiry; omitted uses gateway policy', 'datetime'), secretless(), tokenFile(),
    option('owner', 'Owner JSON: kind personal|service|none, userId and workspaceId strings or null; omitted ids become null', 'json'),
  ], {
    description: `The gateway mints the credential only into a new --token-file (exclusive owner-only 0600 file; existing safe parent required), never stdout, JSON or jq. --owner sends the existing gateway owner object; when omitted the gateway defaults ownership. A personal key for another holder requires --secretless; gateway permissions and workspace policy still apply. Without --owner, user/PAT callers default to their own personal key, while master-key and admin-key callers default to unowned keys. Secretless offers require a personal owner; master-key and admin-key callers can name a personal owner with --owner. Pickup requires an interactive dashboard session and is unavailable to this bearer-only CLI. File preflight happens before POST; a committed mint with failed delivery is reported explicitly, never retried or printed as a fallback. Dry-run reads no secret files or profiles, makes no request and creates no files; the gateway has not checked the requested policy and may reject or adjust it. ${publicRequestSafety} ${maskedWrite}`,
    operation: { id: 'api-keys.create', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/inference-keys') },
    constraints: [{ kind: 'exactlyOne', options: ['allowed-model', 'all-models'] },
      { kind: 'atMostOne', options: ['allowed-provider', 'all-providers'] },
      { kind: 'atMostOne', options: ['secretless', 'token-file'] },
      { kind: 'requiredUnless', option: 'token-file', unlessAny: ['secretless', 'dry-run'] }],
    output: { version: 1, fields: [
      field('key', 'public-key', 'Key id, name, status, creation and expiry only'),
      field('credential', 'delivery-metadata', 'Delivery status and destination kind only; never a token or path'),
      field('preview', 'write-preview', 'Requested changes, unchecked by the gateway; never credentials'),
    ] },
  }),
  command('api-keys edit', 'Update an API key provider restriction', [id(), ...providerPolicy], {
    description: `Change only the additional provider restriction. All providers remains bounded by workspace policy. ${maskedWrite}`,
    operation: { id: 'api-keys.edit', ...write, availability: 'implemented', http: fixedHttp('PATCH /control/v1/inference-keys/:keyId') },
    constraints: [{ kind: 'exactlyOne', options: ['allowed-provider', 'all-providers'] }],
    output: { version: 1, fields: [field('key', 'public-key-detail|null', 'Public key metadata and provider restriction; null during dry-run'), field('preview', 'write-preview|null', 'Requested changes only; null after execution')] },
  }),
  ...(['enable', 'disable', 'rotate', 'revoke', 'remove', 'pickup', 'retire-secret'] as const).map((action) => {
    const summaries = {
      enable: 'Enable an API key', disable: 'Disable an API key', rotate: 'Issue a new secret generation',
      revoke: 'Revoke an API key', remove: 'Remove a revoked API key',
      pickup: 'Claim a secretless offer as its signed-in holder', 'retire-secret': 'Retire a superseded secret generation',
    };
    return command(`api-keys ${action}`, summaries[action], [id(),
      ...(action === 'retire-secret' ? [option('generation', 'Public secret generation number', 'integer', true)] : []),
      ...(['rotate', 'pickup'].includes(action) ? [tokenFile()] : []),
      ...(action === 'rotate' ? [enumeration('grace', 'How long the previous secret keeps working; omitted uses the gateway default (24h)', ['now', '1h', '24h', '7d']),
        option('end-previous-grace', 'End the grace of an earlier secret that is still in grace instead of being refused', 'boolean')] : [])], {
      operation: { id: `api-keys.${action}`, ...write, http: fixedHttp(
        action === 'remove' ? 'DELETE /control/v1/inference-keys/:keyId'
          : action === 'retire-secret' ? 'POST /control/v1/inference-keys/:keyId/secrets/:generation/retire'
            : `POST /control/v1/inference-keys/:keyId/${action}`,
      ) },
      constraints: action === 'rotate'
        ? [{ kind: 'requiredUnless', option: 'token-file', unlessAny: ['dry-run'] }] : [],
      ...(action === 'revoke' ? {
        description: `Revoke by public id using the gateway default operator reason. Dry-run reports requested revocation only without reading secret files or profiles, sending requests or creating files. ${publicRequestSafety} ${maskedWrite}`,
        operation: { id: 'api-keys.revoke', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/inference-keys/:keyId/revoke') },
        output: { version: 1, fields: [field('key', 'public-key', 'Key id, name, status, creation and expiry only'), field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution')] },
      } as const : {}),
      ...(action === 'enable' || action === 'disable' ? {
        description: `Requires inference_keys.manage. ${action === 'disable'
          ? `Disable by public id: the key stops authenticating within the gateway's propagation bound, and ${commandName} api-keys enable reverses it.`
          : 'Enable a disabled key by public id; revoked keys stay refused with KEY_REVOKED and expired keys with CONFLICT (exit 6).'} No request body is sent. A key already in that state is answered unchanged. Dry-run reports the requested change only without reading secret files or profiles, sending requests or creating files. ${publicRequestSafety} ${maskedWrite}`,
        operation: { id: `api-keys.${action}`, ...write, availability: 'implemented', http: fixedHttp(`POST /control/v1/inference-keys/:keyId/${action}`) },
        output: { version: 1, fields: [field('key', 'public-key', 'Key id, name, status, creation and expiry only'), field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution')] },
      } as const : {}),
      ...(action === 'rotate' ? {
        description: `Requires inference_keys.manage; a personal key can be rotated only by its holder (otherwise forbidden, exit 4). Issue a new secret generation by public id. The gateway reveals the new token once: it goes only to a new --token-file (exclusive owner-only 0600 file reserved before POST; existing safe parent required; existing files and symlinks are never overwritten), never stdout, JSON, jq, hints or fallbacks. --grace sets how long the previous secret keeps working; omitted, nothing is sent and the gateway default (24h) applies. While an earlier superseded secret is still in grace, the gateway refuses another rotation with ROTATION_IN_PROGRESS (exit 6) unless --end-previous-grace ends that grace now. A committed rotation whose delivery failed or could not be confirmed, including an accepted reply that could not be read, fails with KEY_ROTATED_DELIVERY_FAILED (exit 1) and no token: do not repeat it blindly. A timeout leaves the outcome unknown (REQUEST_TIMEOUT, exit 7): inspect the key with ${commandName} api-keys view before rotating again. Dry-run reads no secret files or profiles, makes no request and creates no files. ${publicRequestSafety} ${maskedWrite}`,
        operation: { id: 'api-keys.rotate', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/inference-keys/:keyId/rotate') },
        output: { version: 1, fields: [
          field('key', 'public-key', 'Key id, name, status, creation and expiry only'),
          field('rotation', 'rotation-metadata', 'New generation, previous generation and previous grace end (previousNotAfter); never a token'),
          field('credential', 'delivery-metadata', 'Delivery status and destination kind only; never a token or path'),
          field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution'),
        ] },
      } as const : {}),
      ...(action === 'remove' || action === 'retire-secret' ? { hidden: true } as const : {}),
      ...(action === 'pickup' ? { description: 'Unavailable: pickup requires the holder\'s interactive dashboard session. This bearer-only CLI cannot call the session-only route; use the dashboard. No request or local credential read is performed.' } : {}),
    });
  }),
], {
  description: 'Create, list, view, disable, enable, rotate and revoke API keys. Issued and rotated tokens go only to a new owner-only --token-file, never stdout, JSON or jq. --owner maps the gateway owner object; another personal holder requires --secretless and gateway authorization. Session-only pickup is unavailable; use the dashboard as the holder. Dry-run creates no credential file.',
  examples: [
    { command: `${commandName} api-keys list --json`, description: 'List public key metadata' },
    { command: `${commandName} api-keys create --name build-agent --all-models --token-file ./build-agent.key`, description: 'Write the issued token only to a protected file' },
    { command: `${commandName} api-keys create --name build-agent --all-models --dry-run --json`, description: 'Preview requested policy' },
  ], related: ['api-keys create --help', 'auth status --help', 'models --help'],
});

const providerKeys = (prefix: string) => namespace(prefix, 'Manage provider credential bindings', [
  command(`${prefix} list`, 'List provider credential binding names', [], {
    description: `Read binding names, sources and public provider settings. Lists every value the compiled catalogue binds, as the init wizard asks for them: each provider's key, a companion its signing profile requires (an AWS access key id), a Bedrock API key it accepts instead, and each setting, set or not; each can be set by name with ${prefix} set. Credential values stay hidden. ${maskedRead}`,
    output: { version: 1, fields: [field('bindings', 'public-binding[]', 'Binding names, source kinds, what the catalogue binds each as (key, companion, bearer-token or slot), optional public setting with label and value, and a warning when the gateway ignores the binding or cannot use it')] },
    operation: { id: `${prefix.replaceAll(' ', '.')}.list`, target: 'http', effect: 'read', availability: 'implemented', http: fixedHttp('GET /control/keys') },
  }),
  command(`${prefix} set`, 'Set a provider credential from a file or stdin', [
    option('name', 'Credential binding environment-variable name', 'string', true), ...safeInput,
    option('value-env', 'Read a credential from this explicitly named environment variable; never a literal value'),
    { ...option('setting', 'Set a public provider setting as BINDING=VALUE. Repeat for multiple settings.'), repeatable: true },
    { ...option('field-env', 'Read a companion credential as BINDING=VARIABLE from the named environment variable. Repeat for multiple companions.'), repeatable: true },
  ], { constraints: [{ kind: 'exactlyOne', options: ['value-file', 'value-stdin', 'value-env'] }],
    description: `Read the credential from a protected owner-only file, bounded redirected stdin, or an explicitly named environment variable. Each credential is limited to 8192 UTF-8 bytes. A credential holds no whitespace unless it is one JSON object, such as a service-account key, which may hold whitespace inside but none around it. When using --setting or --field-env, the gateway validates the catalogue configuration and saves all supplied fields together. Only public settings can be supplied literally. Dry-run reads no credential inputs or profiles, sends no request and creates nothing; its requested preview is not authoritative. ${publicRequestSafety} ${maskedWrite}`,
    examples: [{ command: `${commandName} providers keys set --name AWS_BEDROCK_API_KEY --value-env BEDROCK_KEY --setting AWS_BEDROCK_REGION=us-west-2`, description: 'Save a Bedrock API key and its region together' }],
    output: { version: 1, fields: [field('binding', 'binding-outcome', 'Public binding name and set status only'), field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution')] },
    operation: { id: `${prefix.replaceAll(' ', '.')}.set`, ...write, availability: 'implemented', http: fixedHttp('PUT /control/keys/:name') } }),
  command(`${prefix} remove`, 'Remove a provider credential binding', [
    option('name', 'Credential binding environment-variable name', 'string', true),
  ], { description: `Remove a stored binding by name. Ambient gateway environment credentials may still resolve; removal does not revoke a provider credential. Dry-run reads no secret files or profiles, makes no request and creates nothing; the gateway has not checked the preview. ${publicRequestSafety} ${maskedWrite}`,
    output: { version: 1, fields: [field('removed', 'string', 'Removed binding name, not a credential'), field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution')] },
    operation: { id: `${prefix.replaceAll(' ', '.')}.remove`, ...write, availability: 'implemented', http: fixedHttp('DELETE /control/keys/:name') } }),
], { description: 'List, set and remove the gateway\'s provider bindings by name. Provider credentials stay hidden.' });

const budgetWindows = ['day', 'week', 'month', 'total'] as const;
const mayHideCredential = 'refused locally if it could hide a credential: a percent sign, bare or written %25 (which decodes to %), or an escape that is not valid UTF-8; name: value or name=value where the name contains token, secret, password, key, credential, authorization or cookie; a #, ? or & directly before such a name, or before reset or invite, with or without =; #reset or #invite; Bearer text or a tokedex_ token';
const budgetId = () => option('id', 'Budget id: bud_ followed by a 26-character Crockford ULID', 'string', true);
const usdLimit = (required: boolean) => option('limit', 'USD decimal string in the gateway grammar: 0 or 1-9 integer digits without a leading zero, then optionally . and 1-9 digits; no sign, exponent or grouping; zero refused; sent exactly as written, never as a number', 'usd', required);
const budgetPolicy = [
  enumeration('unknown-price', 'Calls without a known price: block (gateway default) or allow', ['block', 'allow']),
  enumeration('on-limit', 'At the limit: refuse requests (gateway default) or alert only', ['refuse', 'alert']),
  { ...option('alert-threshold', 'Alert threshold percentage; repeat in ascending order (the gateway accepts whole percentages 1-100, at most eight, distinct)', 'integer'), repeatable: true },
  option('note', `Operator note; amounts readers cannot see hide it too; ${mayHideCredential}`),
];
const policyBudgets = 'Org, workspace and per-key default (each) budgets are policy, set by policy rather than here; the gateway refuses to write them through this command with a conflict (exit 6).';
const budgetOutput = field('budget', 'public-budget|null', 'Gateway budget view: id, target, window, limit Money, policy, note, counting, timestamps and progress; Money is {amount, currency: USD} or null when hidden; null during dry-run');
const writePreview = field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution');
const scopeSelector = (request: boolean): OptionSpec[] => [
  option('key-id', 'Select one API key scope by public key id'), option('user-id', 'Select one person scope by user id'),
  option('workspace-id', 'Select one workspace scope by id'),
  enumeration('scope-kind', 'Select a scope by kind; key, user and workspace need --scope-id; org takes none', ['key', 'user', 'workspace', 'org']),
  option('scope-id', 'Scope id for --scope-kind key, user or workspace'),
  ...(request ? [option('request-id', 'Select one request\'s settlements; install-wide readers only')] : []),
];
const scopeConstraints = (request: boolean): ConstraintSpec[] => [
  { kind: 'exactlyOne', options: ['key-id', 'user-id', 'workspace-id', 'scope-kind', ...(request ? ['request-id'] : [])] },
  { kind: 'requires', option: 'scope-id', required: 'scope-kind' },
];
const attributionFilter = 'needs user management on: a gateway without it ignores this filter on usage report, which the CLI then refuses, and serves no usage series';
const usageFilters = (sinceRequired: boolean): OptionSpec[] => [
  option('since', 'Window start, ISO-8601 with a time zone', 'datetime', sinceRequired), option('until', 'Window end, ISO-8601 with a time zone', 'datetime'),
  ...['status', 'provider', 'model', 'agent', 'project', 'tag', 'search'].map((name) => option(name, `Filter by ${name}; passed through to the gateway; ${mayHideCredential}`)),
  option('key-id', `Filter by API key id; ${attributionFilter}`), option('user-id', `Filter by user id; ${attributionFilter}`),
  option('workspace-id', `Filter by workspace id; ${attributionFilter}`), option('request-id', `Filter by request id; ${attributionFilter}`),
  enumeration('sessions', `Session grouping filter; ${attributionFilter}`, ['grouped', 'sourced']),
];
const usageFields = [
  field('money', 'raw|hidden|null', 'Gateway money mode: hidden withholds every costUsd; null when the gateway omits it (user management off)'),
  field('directory', 'attribution-directory|null', 'Names and states of the keys, users and workspaces the rows name; null when omitted'),
];
const usageNote = 'Requires usage.read; the gateway narrows rows to the reader\'s reach. CSV is not supported by the CLI: format is never sent, so the gateway replies in JSON. Token counts and costUsd are the gateway\'s numbers, unchanged. Calls and traces are out of scope. Very large replies, such as grouping by key on installs with many keys, may exceed the masker\'s safety limits and are refused rather than shown partially (OUTPUT_MASK_LIMIT); narrow --since/--until, filter or group more coarsely. Uses auth status host-bound bearer rules; reads are read-only and --dry-run still reads.';
const spendNote = 'Requires spend.read on the selected scope; the gateway refuses scopes outside the reader\'s reach (403) and shows amounts through its money view (null when hidden). Exactly one selector is enforced locally before any request. Uses auth status host-bound bearer rules; reads are read-only and --dry-run still reads.';
const budgets = namespace('budgets', 'Manage spend budgets', [
  command('budgets list', 'List budgets', [
    enumeration('target-kind', 'Only budgets with this target kind', ['org', 'key', 'workspace', 'user', 'model', 'each']),
    option('target-id', 'Only budgets whose target names this id'), enumeration('window', 'Only budgets with this window', budgetWindows),
    enumeration('state', 'Only budgets whose progress is in this state', ['ok', 'warning', 'exceeded']),
    option('workspace-id', 'Only budgets that bind requests made in this workspace; rows then say whether they are inherited'),
  ], {
    description: 'Read every budget the gateway lets this bearer read (budgets.read); the gateway filters rows by scope and has no pagination, so the list is complete for this reader. Filters are sent as query parameters. Ledger metadata (mode, state, pending, lastSyncAt, rate-limit scope) is reported as the gateway gives it. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets') },
    output: { version: 1, fields: [field('budgets', 'public-budget[]', 'Gateway budget views, in gateway order'),
      field('ledger', 'ledger-state', 'Spend ledger mode, state, pending count, lastSyncAt and rate-limit scope')] },
  }),
  command('budgets view', 'Read a budget', [budgetId()], {
    description: 'Read one budget and its progress in the current window. Money is {amount, currency: USD} as a decimal string, or null when this reader is not shown amounts. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.view', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets/:budgetId') },
    output: { version: 1, fields: [budgetOutput] },
  }),
  command('budgets create', 'Create a budget', [
    enumeration('target-kind', 'What the budget binds: one key, person or model', ['key', 'user', 'model'], true),
    option('target-id', 'Target id: the key id, user id or public model id (passed through)', 'string', true),
    option('within-workspace', 'Confine a user or model budget to one workspace id'),
    enumeration('window', 'Calendar window (UTC) or total', budgetWindows, true), usdLimit(true), ...budgetPolicy,
  ], {
    description: `Create a key, person or model budget with budgets.manage over its target. ${policyBudgets} The gateway decides scope and may refuse (403) or report a duplicate target and window (409). Target and window cannot change later. --limit is a USD decimal string sent exactly as written. Omitted policy fields take gateway defaults. Dry-run reads no profile or credential, sends no request and creates nothing; it reports requested values only. ${publicRequestSafety}`,
    operation: { id: 'budgets.create', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/budgets') },
    output: { version: 1, fields: [budgetOutput, writePreview] },
  }),
  command('budgets edit', 'Update a budget\'s limit, policy or note', [budgetId(), usdLimit(false), ...budgetPolicy,
    option('clear-note', 'Clear the note (sends note: null)', 'boolean')], {
    description: `PATCH only the named fields. ${policyBudgets} Target and window cannot change (create a new budget instead). --alert-threshold replaces the whole list. An edit naming no field is refused locally as a usage error, before any request or dry-run preview; a change equal to current state is a gateway no-op. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.edit', ...write, availability: 'implemented', http: fixedHttp('PATCH /control/v1/budgets/:budgetId') },
    constraints: [{ kind: 'atMostOne', options: ['note', 'clear-note'] }],
    output: { version: 1, fields: [budgetOutput, writePreview] },
  }),
  command('budgets remove', 'Remove a budget', [budgetId()], {
    description: `Delete a budget with budgets.manage. ${policyBudgets} Spend counters are facts and remain; a new budget on the scope sees them. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.remove', ...write, availability: 'implemented', http: fixedHttp('DELETE /control/v1/budgets/:budgetId') },
    output: { version: 1, fields: [field('removed', 'budget-removal|null', 'Removed budget id and deleted: true; null during dry-run'), writePreview] },
  }),
  command('budgets members', 'List the members of a per-key default budget', [budgetId()], {
    description: 'Members exist for only `each` (per-key default) budgets; the gateway refuses any other budget. It returns at most 200 members, biggest spenders in the current window first, with no cursor, so a longer membership is truncated at the gateway cap and the reply does not say so. Members outside the reader\'s spend.read are left out. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.members', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets/:budgetId/members') },
    output: { version: 1, fields: [field('budgetId', 'string', 'Budget id'), field('window', 'string', 'Budget window'),
      field('windowStart', 'string|null', 'Current window start'), field('resetsAt', 'string|null', 'Current window end'),
      field('members', 'budget-member[]', 'Scope, spent and remaining Money (null when hidden), state and call count')] },
  }),
  command('budgets adjust', 'Correct a budget\'s counted spend', [budgetId(),
    option('amount', 'Signed USD decimal string: the --limit grammar with an optional leading -; zero refused; sent exactly as written. Write --amount -2.5 or --amount=-2.5', 'signed-usd', true),
    enumeration('reason-code', 'Why the counter is corrected', ['correction', 'grant', 'refund'], true),
    option('window-start', 'Window the adjustment is for, as progress.windowStart shows it; refused once that window has ended', 'datetime'),
    option('idempotency-key', 'Idempotency-Key header: 1-255 printable ASCII characters without spaces; public de-duplication data, shown as given and never treated as a credential'),
  ], {
    description: `${policyBudgets} Adjustments are install-wide only: the gateway requires budgets.manage on the install, so a workspace-scoped budget manager is refused (403). A positive amount adds counted spend; a negative amount credits spend back, lifting every budget on that scope, and can give back no more than the budget has counted (409). The reply's amount is signed. With --idempotency-key the gateway keys the settlement by it with the caller, budget and scope: repeating the same adjustment returns the original and applies nothing, and reusing the key for a different amount or reason is a 409 conflict. The CLI never generates a key and never retries; without one, a repeat after an unknown outcome may apply twice. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.adjust', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/budgets/:budgetId/adjustments') },
    output: { version: 1, fields: [field('adjustment', 'budget-adjustment|null', 'Settlement id, budget id, scope, window, signed Money amount (null when hidden) and reason; null during dry-run'), writePreview] },
  }),
], { description: 'List, read, create, edit and remove budgets, list per-key default members and adjust counted spend. USD amounts are decimal strings in the gateway grammar and are never converted to numbers. Writes support --dry-run with no request, profile or credential read. Reads remain read-only with --dry-run.' });
const usage = namespace('usage', 'Read usage reports', [
  command('usage report', 'Read a usage rollup', [
    enumeration('group-by', 'Group rows by this dimension', ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace'], true), ...usageFilters(false),
  ], {
    description: `Read one grouped rollup over the filtered window. ${usageNote}`,
    operation: { id: 'usage.report', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/usage') },
    output: { version: 1, fields: [field('rows', 'usage-row[]', 'Grouped rows: name, calls, token totals, costUsd when shown, coverage'),
      field('page', 'page', 'Gateway page metadata as reported'), field('groupBy', 'string', 'Grouping dimension'),
      field('summary', 'usage-summary', 'Totals over the whole filtered window'), field('window', 'usage-window', 'Resolved since and until'), ...usageFields] },
  }),
  command('usage series', 'Read a usage time series', [
    enumeration('interval', 'UTC bucket size', ['minute', 'hour', 'day'], true),
    enumeration('group-by', 'Split series by this dimension', ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace']),
    enumeration('rank-by', 'Rank the top series by', ['calls', 'costUsd', 'totalTokens']),
    option('top', 'Positive integer number of series; the gateway clamps it to 20 and reports the value it used', 'integer'), ...usageFilters(true),
  ], {
    description: `Read bucketed usage; the gateway bounds the window per interval and groups series past the top N as __other__. ${usageNote}`,
    operation: { id: 'usage.series', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/usage/series') },
    output: { version: 1, fields: [field('interval', 'string', 'Bucket size'), field('window', 'series-window', 'Floored since and exclusive until'),
      field('buckets', 'string[]', 'Every bucket start in the window'), field('groupBy', 'string|null', 'Grouping dimension'),
      field('rankBy', 'string', 'Ranking'), field('top', 'integer', 'Series count the gateway used after clamping'),
      field('series', 'usage-series[]', 'Per-group totals and sparse points'), field('summary', 'usage-point', 'Window totals'), ...usageFields] },
  }),
], { description: 'Read observability usage rollups and series as JSON. CSV export is not supported by the CLI.' });
const spend = namespace('spend', 'Read spend counters and settlements', [
  command('spend subject', 'Read a scope\'s budgets, rate limits and spend', scopeSelector(false), {
    description: `Read the budgets binding one key, user, workspace or the org, the constraining one, rate limits, spend per window and ledger state. Requests are not subjects. Budgets set to --on-limit alert never bind, so budgets leaves them out; when any target exactly this subject, alertOnlyBudgets counts them and names the budgets list command that shows them, from one more read (GET /control/v1/budgets, budgets.read). Only budgets whose target is this key, user, workspace or the org count: not budgets on the rest of a key's chain, nor a user's budgets within a workspace. alertOnlyBudgets is null both when there are none and when that read is refused or fails; a null never means the subject read failed. ${spendNote}`,
    constraints: scopeConstraints(false),
    operation: { id: 'spend.subject', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/subject', 'GET /control/v1/budgets') },
    output: { version: 1, fields: [field('subject', 'spend-subject', 'Selected subject ids'), field('effective', 'effective-budget|null', 'Tightest visible budget'),
      field('budgets', 'subject-budget[]', 'Visible binding budgets with Money limit, spent and remaining'),
      field('rateLimits', 'rate-limit[]', 'Key rate limits with per-minute rate, burst and enforcement scope'),
      field('spend', 'window-money', 'Money spent per window: day, week, month and total'), field('ledger', 'ledger-state', 'Spend ledger state'),
      field('alertOnlyBudgets', 'alert-only-budgets|null', 'Count of alert-only budgets targeting exactly this subject (not its key chain or a workspace member scope) and the budgets list command that shows them; null when there are none, and also when they could not be read')] },
  }),
  command('spend series', 'Read a scope\'s spend per window', [...scopeSelector(false),
    enumeration('window', 'Window size; the gateway default is day', ['day', 'week', 'month']),
    option('from', 'Series start; the gateway default is 30 days before --to', 'datetime'), option('to', 'Series end; the gateway default is now', 'datetime')], {
    description: `Read one point per window between --from and --to; the gateway refuses more than 400 points. Requests have no series. ${spendNote}`,
    constraints: scopeConstraints(false),
    operation: { id: 'spend.series', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/series') },
    output: { version: 1, fields: [field('scope', 'spend-scope', 'Selected scope'), field('window', 'string', 'Window size'),
      field('points', 'spend-point[]', 'Window start, spent Money, call and token counts')] },
  }),
  command('spend settlements', 'Read recent settlements', [...scopeSelector(true),
    option('limit', 'Positive integer; the gateway clamps it to 1-200 (default 50) and reports no truncation', 'integer'),
    option('since', 'Only settlements since this time', 'datetime')], {
    description: `Read recent settlements of one scope or one request; a request id needs an install-wide reader. ${spendNote}`,
    constraints: scopeConstraints(true),
    operation: { id: 'spend.settlements', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/settlements') },
    output: { version: 1, fields: [field('settlements', 'settlement[]', 'Id, kind, request id, times, cost Money (null when hidden), pricing, provider, model, price source and usage')] },
  }),
], { description: 'Read spend counters, series and settlements by exactly one selector. Read-only.' });
const limits = command('limits', 'Read the calling API key\'s budgets and rate limits', [
  option('key-file', 'Read the API key from this owner-only 0600 regular file; no symlinks', 'path'),
  option('key-stdin', 'Read the API key from redirected standard input (8194 bytes, 3 seconds)', 'boolean'),
], {
  description: 'Read GET /v1/limits as the API key itself. It needs an explicit API key (tokedex_ik_, the family the gateway authenticates as inference) from exactly one of --key-file or --key-stdin; other token families are refused locally before any request. It never uses or sends the saved admin profile bearer or TOKEDEX_TOKEN, and never opens a saved profile. The host comes only from --host or TOKEDEX_HOST. The gateway serves this route only while user management is on (otherwise 404) and refuses non-inference principals (403). Amounts are decimal USD strings and appear only where the gateway discloses them. --dry-run still reads.',
  operation: { id: 'limits', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /v1/limits') },
  constraints: [{ kind: 'exactlyOne', options: ['key-file', 'key-stdin'] }],
  output: { version: 1, fields: [field('keyId', 'string', 'Public id of the calling key'),
    field('budgets', 'key-budget[]', 'Scope, the public model id as model on a model budget, window, applies_via, resets_at, exhausted and disclosed limit_usd, spent_usd, remaining_usd strings'),
    field('rateLimits', 'key-rate-limit[]', 'Scope, requests_per_minute, remaining and reset_ms')] },
});

const catalogueOperation = (path: string, effect: 'read' | 'write', route: string): CommandNode['operation'] => ({
  id: path.replaceAll(' ', '.'), effect, target: 'http', availability: 'implemented', http: fixedHttp(route),
});
const example = (path: string, args: string, description: string) => [{ command: `${commandName} ${path} ${args}`, description }];
const catalogueRead = 'Uses auth status host-bound bearer rules. The response shape is checked, then recursively masked like api output, so fields named like token, key, secret or credential (for example contextWindowTokens) are intentionally shown as █. Gateway error bodies are never displayed; --dry-run performs the same read.';
const catalogueWrite = `Input, including any definition file, is validated before any profile or gateway access. --dry-run reads only an explicit definition file, sends no request, reads no profile or credential and creates nothing; it shows the masked requested method, path and body, unchecked by the gateway. A completed write prints the masked, shape-checked response; gateway error bodies are never displayed and nothing is retried. Ids and other public values are 1-512 characters without control or format characters, line separators or whitespace at either end; an --id is also never . or .., and is percent-encoded into the route. ${publicRequestSafety}`;
const publication = 'The gateway republishes the catalogue for this change, which can take several seconds on a large catalogue; the request deadline is 30 seconds, and a timeout means the outcome is unknown.';
const publicationWrite = `${catalogueWrite} ${publication}`;
const preview = field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution');
const view = field('view', 'masked-addresses-view', 'Masked compiled aliases (addresses) view after the write');
const flag = (name: string, description: string) => enumeration(name, description, ['true', 'false']);
const editFlags = [flag('enabled', 'Enabled state'), flag('listed', 'Listing state')];
const editConstraint: ConstraintSpec = { kind: 'requiredUnless', option: 'enabled', unlessAny: ['listed'] };
const bodyFile = (description: string) => option('body-file', `${description}; regular file, or stdin with --body-file=-; UTF-8 JSON, at most 1 MiB`, 'path', true);
const addressOptions = [
  option('client-dialect', 'Client API (client dialect) id', 'string', true), option('address', 'Alias: the model id callers send', 'string', true),
  option('group', 'Provider configuration (catalogue Group) id'), option('router', 'Router (ModelGroup) id'), option('release', 'Release the alias', 'boolean'),
  option('replaces', 'Reviewed holder id'), flag('listed', 'Listing state'),
];
const addressConstraints: readonly ConstraintSpec[] = [{ kind: 'requires', option: 'release', required: 'replaces' },
  { kind: 'atMostOne', options: ['release', 'listed'] }];
const overrideOptions = [option('price-file', 'Price card JSON object file; regular file, or stdin with --price-file=-; at most 1 MiB', 'path'),
  option('free', 'Mark the model free instead of supplying a price', 'boolean'), option('note', 'Non-secret note'),
  option('apply-to-unpriced', 'Also price the calls this provider model served with no price, at this price', 'boolean')];
const repricedField = field('repriced', 'repriced|null', 'With --apply-to-unpriced: calls priced, those priced from an estimate, calls still with no price, the cost added (null when hidden) and the workspaces charged');
const strategyView = field('strategies', 'masked-strategy-view', 'Masked strategy language, limits and definitions');

const describedNamespace = (path: string, summary: string, description: string, children: readonly CommandNode[]) =>
  namespace(path, summary, children, { description });
const catalogueCommands = [
  describedNamespace('models', 'Models callers can request from this gateway', 'Models callers can request from this gateway: list them, toggle several at once, and manage who serves each one (providers), routers that pick between models, the aliases callers send, and custom models served from your own endpoint.', [
    command('models list', 'List catalogue models', [], {
      description: `Read the public catalogue model list with client dialects and kinds. ${catalogueRead}`,
      operation: catalogueOperation('models list', 'read', 'GET /control/v1/catalogue/models'),
      examples: example('models list', '--json=models', 'List catalogue model ids'),
      output: { version: 1, fields: [field('models', 'masked-catalogue-model[]', 'Catalogue model id, client dialects and kind')] },
    }),
    command('models toggle', 'Enable, disable, list or unlist providers and routers together', [bodyFile('Toggle changes file: {"changes": [...]}')], {
      description: `Apply up to the gateway limit of toggle changes in one publication. Each change names its kind, its id, enabled and/or listed, and the expected current {enabled, listed}; kind group is a provider configuration (a catalogue Group) and kind modelGroup is a router. The gateway refuses stale expectations. The file must be a JSON object with a changes array. ${publicationWrite}`,
      operation: catalogueOperation('models toggle', 'write', 'PATCH /control/compiled/toggles'),
      examples: example('models toggle', '--body-file ./toggles.json --dry-run --json', 'Preview several toggles'),
      output: { version: 1, fields: [field('updated', 'integer', 'Number of toggle changes applied'), preview] },
    }),
    describedNamespace('models providers', 'Who serves a model on one client API', 'Who serves one model on one client API (a catalogue Group): turn it on or off, and list or unlist it. Ids are Group ids, called groupId in output. Provider credentials are managed separately with providers keys.', [
      command('models providers list', 'List provider configurations', [], {
        description: `Read the compiled Group inventory: reviewed provider configurations, routers and unreviewed custom provider configurations. ${catalogueRead}`,
        operation: catalogueOperation('models providers list', 'read', 'GET /control/v1/catalogue/groups'),
        examples: example('models providers list', '--json=providers', 'List provider configurations'),
        output: { version: 1, fields: [field('providers', 'masked-group[]', 'Reviewed provider configurations (catalogue Groups)'),
          field('routers', 'masked-model-group[]', 'Routers (ModelGroups) by client dialect'), field('unreviewed', 'masked-group[]', 'Operator-declared custom provider configurations'),
          field('bindingsDigest', 'string', 'Digest of the client dialect bindings')] },
      }),
      command('models providers show', 'Show the provider order of a provider configuration', [id()], {
        description: `Read one compiled Group from the inventory and print the order it tries its providers in: each provider with whether it is ready here and its catalogue list price, the routing strategy, and who set the order (catalogue or operator). The catalogue's default order is the cheapest blended list price first, then the model's own (first-party) provider, then provider id A-Z; with an operator's order set, defaultOrder lists the default it replaced. A route serves one client API, so each of a model's API formats has its own order, including multi-provider custom models. Models providers list names the routes. A request's x-tokedex-provider-order header puts its providers first and wins over this order. ${catalogueRead}`,
        operation: catalogueOperation('models providers show', 'read', 'GET /control/v1/catalogue/groups'),
        examples: example('models providers show', '--id <group-id> --json', 'Show the order a provider configuration tries its providers in'),
        output: { version: 1, fields: [field('provider', 'masked-provider-order', 'The groupId, publicModelId, clientDialectId, strategy, setBy, order [{providerId, providerName, ready, price}] and defaultOrder when an operator set the order')] },
      }),
      ...['enable', 'disable'].map((action) => command(`models providers ${action}`, `${action === 'enable' ? 'Enable' : 'Disable'} a provider configuration`, [id()], {
        description: `Send {"enabled": ${action === 'enable'}} for one reviewed Group id. ${publicationWrite}`,
        operation: catalogueOperation(`models providers ${action}`, 'write', 'PATCH /control/compiled/groups/:groupId'),
        examples: example(`models providers ${action}`, '--id <group-id> --dry-run --json', `Preview ${action === 'enable' ? 'enabling' : 'disabling'} a provider configuration`),
        output: { version: 1, fields: [field('provider', 'masked-group', 'The reviewed provider configuration (source Group) after the change'), preview] },
      })),
      command('models providers edit', 'Edit enabled or listing state, or provider routing, of a provider configuration', [id(), ...editFlags,
        { ...option('provider-order', 'Catalogue provider id to try next; repeat in order, first tried first'), repeatable: true },
        option('default-order', 'Restore the default provider order', 'boolean')], {
        description: `Save a source edit with at least one of --enabled, --listed, --provider-order and --default-order. --provider-order sends requests to the first provider it names and moves to the next when one fails; providers it leaves out follow in the default order (cheapest, then first-party, then A-Z). --default-order removes that order. The order is set per API format: a Group serves one client API, so set it on each of a model's Groups you want ordered, and read it back with models providers show. Custom routes accept provider order, and models custom visibility controls their discovery setting. A route with one provider has no order to set, and the gateway refuses --provider-order for it. A request's x-tokedex-provider-order header puts its providers first and wins over this order. ${publicationWrite}`,
        operation: catalogueOperation('models providers edit', 'write', 'PATCH /control/compiled/source-edits/:groupId'),
        constraints: [{ kind: 'requiredUnless', option: 'enabled', unlessAny: ['listed', 'provider-order', 'default-order'] },
          { kind: 'atMostOne', options: ['provider-order', 'default-order'] }],
        examples: [
          ...example('models providers edit', '--id <group-id> --listed false --json', 'Keep a provider configuration serving but unlisted'),
          ...example('models providers edit', '--id <group-id> --provider-order <provider-id> --json', 'Send requests to one provider first, then the others'),
          ...example('models providers edit', '--id <group-id> --default-order --json', 'Restore the default provider order'),
        ],
        output: { version: 1, fields: [view, preview] },
      }),
      describedNamespace('models providers edits', 'Manage stale provider configuration edits', 'Remove saved provider configuration edits whose Group the catalogue no longer has.', [
        command('models providers edits remove', 'Remove a saved provider configuration edit', [id()], {
          description: `Remove a saved source edit. The gateway removes an edit only when the catalogue no longer has its Group, and refuses one for an existing Group with a usage error; to change a live one, use models providers edit. ${publicationWrite}`,
          operation: catalogueOperation('models providers edits remove', 'write', 'DELETE /control/compiled/source-edits/:groupId'),
          examples: example('models providers edits remove', '--id <group-id> --json', 'Remove a stale provider configuration edit'),
          output: { version: 1, fields: [view, preview] },
        }),
      ]),
    ]),
    describedNamespace('models routers', 'Ids that pick one of several models per request', 'A router is an id that picks one of several models for each request (called a ModelGroup in gateway output). Members are catalogue models; an operator router may also name declared custom models: one on your own server serves only on its own protocol, one from a provider on any client API. set creates or replaces an operator router; edit changes a reviewed one.', [
      command('models routers list', 'List routers', [], {
        description: `There is no dedicated router read route; this reads the compiled aliases (addresses) view and prints only its routers (modelGroups in the gateway view). ${catalogueRead}`,
        operation: catalogueOperation('models routers list', 'read', 'GET /control/compiled/addresses'),
        examples: example('models routers list', '--json', 'List reviewed and operator routers'),
        output: { version: 1, fields: [field('routers', 'masked-model-group[]', 'Reviewed and operator routers (ModelGroups)'), field('settings', 'object', 'Saved operator router settings, including router and member provider selections')] },
      }),
      command('models routers set', 'Create or replace an operator router', [id(), bodyFile('Router (ModelGroup) JSON object file')], {
        description: `Send the file's JSON object as the operator router (ModelGroup) definition; the gateway validates it. Each member is {"sourceGroupIds": {"<client-dialect>": "<group-id>"}} for a catalogue model or {"customModel": "<custom model public id>"} for a declared custom model; keep at least one catalogue member. A custom member on your own server serves only on its custom model's protocol and only for keys that name that custom model; one from a provider serves on any client API, for any key whose model scope admits it, and a fact-ranked strategy leaves it out. Set providers on the router and/or each catalogue member to a list of provider ids for Selected providers; omit providers for All providers. A router with custom members takes no router providers. An empty list permits no provider. Router, member, key and workspace limits intersect. Use set again to edit these settings; list shows the saved settings. ${publicationWrite}`,
        operation: catalogueOperation('models routers set', 'write', 'PUT /control/compiled/model-groups/:modelGroupId'),
        examples: example('models routers set', '--id <router-id> --body-file ./router.json --dry-run --json', 'Preview a router definition'),
        output: { version: 1, fields: [view, preview] },
      }),
      command('models routers preview', 'Preview how an operator router would rank its members', [bodyFile('Router (ModelGroup) JSON object file')], {
        description: `Ask the gateway to check a router definition as a set would and explain how its strategy orders the members, without saving or auditing it. This is a read, not a dry-run: it sends the request, including with --dry-run. The gateway derives it like a publication, which can take several seconds on a large catalogue, so the request deadline is 30 seconds; any failure, including a timeout or gateway 5xx, is reported as a failed read, never as an applied or possibly applied change. The file is validated before any profile or gateway access. ${catalogueRead}`,
        operation: catalogueOperation('models routers preview', 'read', 'POST /control/compiled/model-groups/preview'),
        examples: example('models routers preview', '--body-file ./router.json --json', 'Check a router before saving it'),
        output: { version: 1, fields: [field('members', 'masked-member[]', 'Each catalogue member\'s model and ranking variants, in the order sent'),
          field('customMembers', 'masked-member[]', 'Each custom model member: its position, the model id it ranks as, and whether it serves now with the reason when not'),
          field('explanation', 'masked-explanation', 'Each member\'s position, or why the strategy leaves it out')] },
      }),
      command('models routers remove', 'Remove an operator router', [id()], {
        description: `Remove an operator router; the gateway refuses while an alias points at it. ${publicationWrite}`,
        operation: catalogueOperation('models routers remove', 'write', 'DELETE /control/compiled/model-groups/:modelGroupId'),
        examples: example('models routers remove', '--id <router-id> --json', 'Remove an operator router'),
        output: { version: 1, fields: [view, preview] },
      }),
      command('models routers edit', 'Edit a reviewed router', [id(), ...editFlags], {
        description: `Save an enabled or listing edit for a reviewed router, with at least one of --enabled and --listed. ${publicationWrite}`,
        operation: catalogueOperation('models routers edit', 'write', 'PATCH /control/compiled/model-group-edits/:modelGroupId'),
        constraints: [editConstraint],
        examples: example('models routers edit', '--id <router-id> --enabled false --json', 'Disable a reviewed router'),
        output: { version: 1, fields: [view, preview] },
      }),
      describedNamespace('models routers edits', 'Manage stale reviewed router edits', 'Remove saved reviewed router edits whose ModelGroup the catalogue no longer has.', [
        command('models routers edits remove', 'Remove a saved reviewed router edit', [id()], {
          description: `Remove a saved reviewed router edit. The gateway removes an edit only when the catalogue no longer has its ModelGroup, and refuses one for an existing ModelGroup with a usage error; to change a live one, use models routers edit. ${publicationWrite}`,
          operation: catalogueOperation('models routers edits remove', 'write', 'DELETE /control/compiled/model-group-edits/:modelGroupId'),
          examples: example('models routers edits remove', '--id <router-id> --json', 'Remove a stale router edit'),
          output: { version: 1, fields: [view, preview] },
        }),
      ]),
      describedNamespace('models routers strategies', 'Ways a router can pick its model', 'The ways a router can pick its model, shared by routers: list, explain, create, replace and remove operator strategies that order router members.', [
        command('models routers strategies list', 'List operator strategies', [], {
          description: `Read the strategy language, its limits and saved operator definitions. ${catalogueRead}`,
          operation: catalogueOperation('models routers strategies list', 'read', 'GET /control/compiled/model-group-strategies'),
          examples: example('models routers strategies list', '--json', 'List operator strategies'),
          output: { version: 1, fields: [strategyView] },
        }),
        command('models routers strategies explain', 'Explain an operator strategy', [id(), option('router', 'Only explain this router (ModelGroup id)')], {
          description: `Explain how a saved strategy orders the members of each router using it, or only --router. ${catalogueRead}`,
          operation: catalogueOperation('models routers strategies explain', 'read', 'GET /control/compiled/model-group-strategies/:strategyId/explain'),
          examples: example('models routers strategies explain', '--id <strategy-id> --router <router-id> --json', 'Explain one router'),
          output: { version: 1, fields: [field('explanations', 'masked-explanation[]', 'Per router availability and member order')] },
        }),
        command('models routers strategies set', 'Create or replace an operator strategy', [id(), bodyFile('Strategy tree JSON object file')], {
          description: `Send the file's JSON object as the strategy definition; the gateway validates it. ${publicationWrite}`,
          operation: catalogueOperation('models routers strategies set', 'write', 'PUT /control/compiled/model-group-strategies/:strategyId'),
          examples: example('models routers strategies set', '--id <strategy-id> --body-file ./strategy.json --dry-run --json', 'Preview a strategy definition'),
          output: { version: 1, fields: [strategyView, preview] },
        }),
        command('models routers strategies remove', 'Remove an operator strategy', [id()], {
          description: `Remove a saved operator strategy. ${publicationWrite}`,
          operation: catalogueOperation('models routers strategies remove', 'write', 'DELETE /control/compiled/model-group-strategies/:strategyId'),
          examples: example('models routers strategies remove', '--id <strategy-id> --json', 'Remove an operator strategy'),
          output: { version: 1, fields: [strategyView, preview] },
        }),
      ]),
    ]),
    describedNamespace('models aliases', 'Model ids callers send, per client API', 'An alias is a model id callers send, and what it points at (a provider configuration or a router), per client API; it is not the id sent to the provider. The gateway calls these addresses. List, set, restore and preview them.', [
      command('models aliases list', 'List aliases', [], {
        description: `Read the compiled addresses view: reviewed sources, saved intent, effective aliases, routers, problems and serving reach. ${catalogueRead}`,
        operation: catalogueOperation('models aliases list', 'read', 'GET /control/compiled/addresses'),
        examples: example('models aliases list', '--json=aliases,problems', 'List effective aliases and problems'),
        output: { version: 1, fields: [field('sources', 'masked-source[]', 'Reviewed provider configurations (source Groups)'), field('intent', 'masked-intent', 'Saved operator intent'),
          field('aliases', 'masked-address[]', 'Effective aliases (addresses) per client dialect'), field('routers', 'masked-model-group[]', 'Reviewed and operator routers (ModelGroups)'),
          field('problems', 'string[]', 'Saved entries disabled by catalogue references'), field('serving', 'masked-reach', 'How reviewed provider configurations are reached')] },
      }),
      command('models aliases set', 'Point an alias at a provider configuration or router', addressOptions, {
        description: `Point an alias at exactly one of --group, --router or --release. --release clears the target and requires --replaces; a released alias cannot set --listed. ${publicationWrite}`,
        operation: catalogueOperation('models aliases set', 'write', 'PATCH /control/compiled/addresses'),
        constraints: [{ kind: 'exactlyOne', options: ['group', 'router', 'release'] }, ...addressConstraints],
        examples: example('models aliases set', '--client-dialect <dialect> --address <alias> --group <group-id> --dry-run --json', 'Preview an alias'),
        output: { version: 1, fields: [view, preview] },
      }),
      command('models aliases remove', 'Restore a reviewed default alias', [option('client-dialect', 'Client API (client dialect) id', 'string', true),
        option('address', 'Alias: the model id callers send', 'string', true)], {
        description: `Remove the saved alias entry, restoring the reviewed default. ${publicationWrite}`,
        operation: catalogueOperation('models aliases remove', 'write', 'PATCH /control/compiled/addresses'),
        examples: example('models aliases remove', '--client-dialect <dialect> --address <alias> --json', 'Restore a reviewed default'),
        output: { version: 1, fields: [view, preview] },
      }),
      command('models aliases preview', 'Preview how an alias change would reach provider configurations', [...addressOptions, option('restore', 'Preview restoring the reviewed default', 'boolean')], {
        description: `Ask the gateway how reviewed provider configurations would be reached after one alias change, with exactly one of --group, --router, --release or --restore. The gateway derives the result without saving or auditing it. This is a read, not a dry-run: it sends the request, including with --dry-run. The gateway derives it like a publication, which can take several seconds on a large catalogue, so the request deadline is 30 seconds; any failure, including a timeout or gateway 5xx, is reported as a failed read, never as an applied or possibly applied change. --restore cannot set --replaces or --listed. Input is validated before any profile or gateway access. ${catalogueRead}`,
        operation: catalogueOperation('models aliases preview', 'read', 'POST /control/compiled/addresses/preview'),
        constraints: [{ kind: 'exactlyOne', options: ['group', 'router', 'release', 'restore'] }, ...addressConstraints,
          { kind: 'atMostOne', options: ['restore', 'listed'] }, { kind: 'atMostOne', options: ['restore', 'replaces'] }],
        examples: example('models aliases preview', '--client-dialect <dialect> --address <alias> --router <router-id> --json', 'Preview reach before saving'),
        output: { version: 1, fields: [field('memberOnly', 'masked-reach[]', 'Provider configurations reached only as router members or fallbacks'),
          field('unaddressed', 'string[]', 'Provider configurations no alias would reach')] },
      }),
    ]),
    describedNamespace('models custom', 'Add models from a provider or your own server', `Add, list, edit, qualify and remove custom models. One gateway model ID can contain a declaration for each of several providers. A declaration names the provider and its upstream model ID: it is served through the provider's own API and key, under the provider's id, as soon as it is saved, and its calls are recorded unpriced until it has a price. A model on your own server names its base URL and native protocol (Chat Completions, stateless Responses or conservative Messages); it is pending and not served until a qualification that a person approves, with spend consent, passes. upstreamModelId is sent unchanged. Aliases never point at a custom model, but an operator router may list one: on its own protocol for a model on your own server, on any client API for a model from a provider. Declarations name where the gateway reads a credential, never its value.`, [
      command('models custom providers', 'List the providers a model can be added from', [option('workspace-id', 'Optional final workspace scope for provider key eligibility')], {
        description: 'Read every catalogue provider with the APIs a model added from it can use (protocols, empty when it can use none) and any reason the reviewed binding or credentials are unavailable. Requires catalogue.read and credentials.read. No credential names or values are returned. Without --workspace-id, workspace-dependent eligibility is provisional. No provider calls.',
        operation: catalogueOperation('models custom providers', 'read', 'GET /control/compiled/custom-model-providers'),
        examples: example('models custom providers', '--json', 'List the providers a model can be added from'),
        output: { version: 1, fields: [field('providers', 'provider-choice[]', 'providerId, label, protocols, workspaceDependent and optional unavailableReason')] },
      }),
      command('models custom pools', 'List configured pools for server models', [option('workspace-id', 'Optional workspace for pool eligibility')], {
        description: 'List dedicated server pools configured on the gateway. Each choice shows its ID, origin, native protocol and availability. The full base URL and protocol must match the pool configuration when you select it in a model declaration. Requires catalogue.read and credentials.read. No provider calls.',
        operation: catalogueOperation('models custom pools', 'read', 'GET /control/compiled/custom-model-pools'),
        examples: example('models custom pools', '--json', 'List configured server pools'),
        output: { version: 1, fields: [field('pools', 'custom-model-pool[]', 'id, origin-only baseUrl, protocol, available and optional unavailableReason')] },
      }),
      command('models custom list', 'List custom model declarations', [], {
        description: `Read operator custom model declarations; requires catalogue.read and credentials.read. Valid entries show publicModelId, origin-only baseUrl (no private path), upstreamModelId, protocol, optional messages and price, listed and upstreamAuth (environment, custody, provider, pool or none). A dedicated pool also shows its ID. A model from a provider also shows provider and optional inputs; a model on your own server shows its server-owned qualification. Credential names are not shown. Qualification status is pending, testing, failed or enabled; it is not the runtime serving status. Isolated malformed entries instead show publicModelId, entryIndex, entryRevision and problem {code,message}, without declaration fields. ${catalogueRead}`,
        operation: catalogueOperation('models custom list', 'read', 'GET /control/compiled/custom-models'),
        examples: example('models custom list', '--json', 'List custom model declarations'),
        output: { version: 1, fields: [field('customModels', 'masked-custom-model-or-invalid-entry[]', 'Provider, protocol, revision, optional messages, price and qualification for each declaration, or the invalid declaration’s entry index, entry revision and problem')] },
      }),
      command('models custom status', 'Inspect runtime status of custom models', [], {
        description: `Read each custom model's runtime status: serving or disabled, with an optional problem {code,message}. Pending, stale or invalid declarations are disabled; this is not qualification evidence or an activation command. ${catalogueRead}`,
        operation: catalogueOperation('models custom status', 'read', 'GET /control/v1/catalogue/custom-models'),
        examples: example('models custom status', '--json', 'Inspect custom model status'),
        output: { version: 1, fields: [field('customModels', 'masked-custom-model-status[]', 'publicModelId, the provider if hosted, status (serving or disabled) and optional problem {code,message}')] },
      }),
      command('models custom create', 'Add a model from a provider, or from a file', [
        option('provider', 'Catalogue provider id from models custom providers: the model is served through its API and key'),
        option('provider-model', "The provider's own model id, sent to it unchanged"),
        option('id', 'Gateway model id: the id clients send'),
        enumeration('api', 'The provider API to call when more than one is available', ['chat-completions', 'responses', 'messages', 'gemini', 'bedrock-converse']),
        option('max-output-tokens', 'Set a default output limit for calls to a Messages provider, from 1 to 1000000', 'integer'),
        option('inputs', 'Inputs beyond text and tools it accepts: image, file or image,file'),
        option('price-input', 'Input USD per million tokens, a decimal string such as 0.60'),
        option('price-output', 'Output USD per million tokens, a decimal string such as 2.50'),
        option('price-cached-input', 'Cached input (a prompt-cache read) USD per million tokens; without it, charged at --price-input'),
        option('price-cache-write', 'Prompt-cache write USD per million tokens; without it, charged at --price-input'),
        option('price-cache-write-long', 'Hour-long prompt-cache write USD per million tokens; without it, charged at --price-cache-write'),
        option('free', 'Record its calls as free', 'boolean'),
        option('unlisted', 'Create an unlisted model. Added providers inherit visibility when omitted.', 'boolean'),
        { ...bodyFile('Declaration file, in place of the flags above'), required: false },
      ], {
        description: `With --provider, add a model a catalogue provider serves that the catalogue does not list: --provider-model is the provider's id for it and --id the id clients send. It is served through the provider's API and key, under the provider's id, as soon as it is saved; no test is needed. Create another provider declaration with its own price under the same gateway model ID to add a fallback. Client APIs use the provider's reviewed projections. The serving provider reports approved translation losses, and strict requests require a lossless route. --api picks the provider API where it has several. A call to a Messages provider needs an output limit on the request or a reviewed or configured limit. Set max_tokens on Messages, max_completion_tokens (or max_tokens) on Chat Completions, or max_output_tokens on Responses. Use --max-output-tokens to configure a default. Before saving, it reads models custom providers and stops, saying what to change, on an unknown or unavailable provider, a missing or unserved --api, or a misplaced --max-output-tokens. Give each hosted declaration an explicit price with --free or both --price-input and --price-output. With rates, you can add --price-cached-input, --price-cache-write and --price-cache-write-long. A model the catalogue already serves on that provider is refused, naming the catalogue model. With --body-file, the file is one declaration object: either the same model from a provider ({"publicModelId","provider","upstreamModelId","price"} with optional protocol, messages {"maxOutputTokens"}, inputs ["image","file"] and listed), or a model on your own server: publicModelId, baseUrl, upstreamModelId and protocol (openai.chat-completions, openai.responses or anthropic.messages). A Messages server you run also requires messages {"apiVersion":"2023-06-01","maxOutputTokens":16384}. Set price to {"input":"1","output":"2"} or {"free":true}. Input, output and optional cachedInput, cacheWrite and cacheWriteLong are nonnegative decimal strings in USD per million tokens with up to six decimal places. Choose explicit free if both input and output rates are zero. A new model on your own server also needs a price. A cache rate left out is charged at the input rate, an hour-long write at the cache write rate. The first declaration defaults to listed, and adding a provider inherits the model's listing if listed is omitted. Use models custom visibility to change it. Optional credential is one of {"environment": NAME}, {"custody": NAME}, {"pool": ID}, or {"provider": ID}. Use models custom pools for dedicated pool IDs. A provider credential uses the provider's key or pool at its exact reviewed API address. baseUrl must be http(s) without userinfo, query or fragment; other URL, credential and rate rules remain the gateway's. A model on your own server is pending, not served, until qualification passes; never submit qualification: it is server-owned. Replies show origin-only baseUrl, protocol, optional provider, inputs, messages and price, listed, upstreamAuth and qualification; dry-run stays offline and shows the requested declaration without server evidence. ${publicationWrite} Example declaration: {"publicModelId":"synthetic/endpoint","baseUrl":"https://synthetic.invalid","upstreamModelId":"synthetic-upstream","protocol":"openai.chat-completions","price":{"input":"1","output":"2"}}.`,
        operation: catalogueOperation('models custom create', 'write', 'POST /control/compiled/custom-models'),
        constraints: [
          { kind: 'exactlyOne', options: ['provider', 'body-file'] },
          { kind: 'requires', option: 'provider-model', required: 'provider' }, { kind: 'requires', option: 'provider', required: 'provider-model' },
          { kind: 'requires', option: 'id', required: 'provider' }, { kind: 'requires', option: 'provider', required: 'id' },
          { kind: 'requires', option: 'api', required: 'provider' }, { kind: 'requires', option: 'max-output-tokens', required: 'provider' },
          { kind: 'requires', option: 'inputs', required: 'provider' }, { kind: 'requires', option: 'unlisted', required: 'provider' },
          { kind: 'requires', option: 'free', required: 'provider' },
          { kind: 'requires', option: 'price-input', required: 'price-output' }, { kind: 'requires', option: 'price-output', required: 'price-input' },
          { kind: 'requires', option: 'price-input', required: 'provider' }, { kind: 'atMostOne', options: ['free', 'price-input'] },
          { kind: 'requires', option: 'price-cached-input', required: 'price-input' }, { kind: 'requires', option: 'price-cache-write', required: 'price-input' },
          { kind: 'requires', option: 'price-cache-write-long', required: 'price-input' },
          { kind: 'requiredUnless', option: 'price-input', unlessAny: ['free', 'body-file'] },
        ],
        examples: [
          ...example('models custom create', '--provider <provider> --provider-model <provider-model-id> --id <gateway-model-id> --price-input 1 --price-output 2 --dry-run --json', 'Preview a model from a provider'),
          ...example('models custom create', '--body-file ./custom-model.json --dry-run --json', 'Preview a custom model declaration'),
        ],
        output: { version: 1, fields: [field('customModel', 'masked-custom-model', 'publicModelId, optional provider, origin-only baseUrl, upstreamModelId, protocol, price, optional inputs and messages, listed, upstreamAuth and, on your own server, server-owned pending qualification'), preview] },
      }),
      command('models custom edit', 'Replace one custom model declaration', [id(), option('provider', 'Provider to edit when several serve the model'),
        option('revision', 'Current declaration revision from models custom list', 'string', true), bodyFile('Complete replacement declaration')], {
        description: `Edit one declaration selected by model ID and provider. Use models custom list to find the current revision. Include a price when editing a priced hosted model. An existing unpriced hosted model can keep its current pricing or receive a price. Use models custom visibility to change listing for a provider-hosted model. ${publicationWrite}`,
        operation: catalogueOperation('models custom edit', 'write', 'PUT /control/compiled/custom-models/:publicModelId'),
        examples: example('models custom edit', '--id <public-model-id> --provider <provider-id> --revision <revision> --body-file ./custom-model.json --dry-run --json', 'Preview updating one provider'),
        output: { version: 1, fields: [field('customModel', 'masked-custom-model', 'The updated declaration'), preview] },
      }),
      command('models custom visibility', 'Show or hide a provider-hosted model in discovery', [id(),
        enumeration('listed', 'New listing state', ['true', 'false'], true), enumeration('expected-listed', 'Current listing state from models custom list', ['true', 'false'], true)], {
        description: `Update discovery visibility for all providers under one model ID. Authorized callers can invoke a hidden model by ID. ${publicationWrite}`,
        operation: catalogueOperation('models custom visibility', 'write', 'PATCH /control/compiled/custom-models/:publicModelId'),
        examples: example('models custom visibility', '--id <public-model-id> --listed false --expected-listed true --json', 'Hide a model from discovery'),
        output: { version: 1, fields: [field('customModel', 'masked-custom-model-visibility', 'The model ID and its new listed state'), preview] },
      }),
      command('models custom qualify', 'Qualify a custom model with human approval', [option('provider', 'Provider to qualify when several serve the model'), option('cap-usd', 'Explicit total budget: more than USD 0, at most USD 0.10', 'usd', true), option('workspace', 'Workspace charged by the temporary restricted API key', 'string', true), option('consent', 'Approve at most four calls, each at most 128 output tokens, with total budget equal to cap-usd', 'boolean')], {
        description: 'Requires explicit --consent. Opens dashboard device approval when no fresh human qualification session exists. Admin keys, API keys and master keys cannot substitute for browser human approval. Fresh approval lasts at most ten minutes and ends on browser session expiry/revocation. Fixed suite: at most four calls of 128 output tokens, on a temporary model-restricted API key with total budget equal to the explicit cap (0 < capUsd <= 0.10). Reports the exact accepted run, testing and then enabled or failed. Starts are never retried; inspect dashboard state after an ambiguous acknowledgement. Transport interruption is not cancellation. Dry-run stays offline.',
        arguments: [option('publicModelId', 'Custom model public ID', 'string', true)],
        operation: catalogueOperation('models custom qualify', 'write', 'POST /control/compiled/custom-models/:publicModelId/qualification'),
        output: { version: 1, fields: [field('publicModelId', 'string', 'Requested model'), field('provider', 'string', 'The qualified provider, when applicable'), field('runId', 'string|null', 'Exact accepted run ID'), field('status', 'string', 'testing, enabled or failed'), field('failure', 'string|null', 'Safe qualification failure category'), preview] },
        children: [command('models custom qualify cancel', 'Cancel one exact accepted qualification run', [option('run-id', 'Exact accepted qualification run ID', 'string', true), option('provider', 'Provider whose run to cancel')], {
          arguments: [option('publicModelId', 'Custom model public ID', 'string', true)],
          description: 'Requires the human-approved qualification session and the exact accepted --run-id. Never cancels a guessed current run; transport abort is not cancellation. Dry-run sends nothing.',
          operation: catalogueOperation('models custom qualify cancel', 'write', 'POST /control/compiled/custom-models/:publicModelId/qualification/cancel'),
          output: { version: 1, fields: [field('publicModelId', 'string', 'Requested model'), field('provider', 'string', 'The provider selected for cancellation, when given'), field('runId', 'string', 'Exact cancellation target'), field('cancelled', 'boolean', 'Gateway acknowledged cancellation'), preview] },
        })],
      }),
      command('models custom remove', 'Remove a custom model declaration', [id(), option('provider', 'Provider to remove when several serve the model'), option('revision', 'Require this current declaration revision')], {
        description: `Remove one declaration by public model ID and provider if the model has several providers. ${publicationWrite}`,
        operation: catalogueOperation('models custom remove', 'write', 'DELETE /control/compiled/custom-models/:publicModelId'),
        examples: example('models custom remove', '--id <public-model-id> --json', 'Remove a custom model'),
        output: { version: 1, fields: [field('removed', 'string', 'Removed public model id'), field('provider', 'string', 'Provider selected for removal, when given'), preview] },
      }),
    ]),
  ]),
  describedNamespace('admin', 'Inspect gateway administration capabilities', 'Read what this gateway lets an operator edit.', [
    command('admin capabilities', 'Inspect what this gateway lets an operator edit', [], {
      description: `Read the compiled admin capabilities document: alias (address), router (model group) and custom model support, strategy choices, failure classes, client dialects and the read-only custom model policy. The custom model policy's credential fields (credentialSources, credentialPrefix) are masked by the name-based masker. ${catalogueRead}`,
      operation: catalogueOperation('admin capabilities', 'read', 'GET /control/compiled/capabilities'),
      examples: example('admin capabilities', '--json', 'Inspect editable capabilities'),
      output: { version: 1, fields: [field('capabilities', 'masked-capabilities', 'Masked compiled-admin-capabilities.v1 document')] },
    }),
  ]),
  describedNamespace('pricing', 'Inspect prices and manage price overrides', 'Read effective deployment prices and coverage, and manage operator price overrides.', [
    command('pricing list', 'List deployment prices and overrides', [], {
      description: `Read effective deployment prices, coverage, this month's call counts, model reach and price overrides. ${catalogueRead}`,
      operation: catalogueOperation('pricing list', 'read', 'GET /control/v1/pricing'),
      examples: example('pricing list', '--json=coverage,overrides', 'Inspect price coverage and overrides'),
      output: { version: 1, fields: [field('catalogueRevision', 'string|null', 'Catalogue price revision'), field('coverage', 'masked-coverage', 'Priced and unpriced deployments'),
        field('month', 'masked-month', 'This month\'s call counts'), field('deployments', 'masked-price[]', 'Effective price per deployment'),
        field('models', 'masked-reach[]', 'Deployments answering each model id'), field('overrides', 'masked-override[]', 'Saved price overrides')] },
    }),
    describedNamespace('pricing overrides', 'Manage price overrides', 'Set, replace or remove a price override for one provider model, identified as provider:model.', [
      command('pricing overrides set', 'Set a price override for a provider model', [option('provider', 'Provider id from pricing list', 'string', true),
        option('model', 'Provider model id from pricing list', 'string', true), ...overrideOptions], {
        description: `Send exactly one of a --price-file JSON object or --free, with an optional --note. With --apply-to-unpriced, the calls the provider model already served with no price are priced too, at this price, each in the day, week and month it was made; a call that had a price keeps it. ${catalogueWrite}`,
        operation: catalogueOperation('pricing overrides set', 'write', 'POST /control/v1/pricing/overrides'),
        constraints: [{ kind: 'exactlyOne', options: ['price-file', 'free'] }],
        examples: [...example('pricing overrides set', '--provider <provider> --model <model> --price-file ./price.json --dry-run --json', 'Preview a price override'),
          ...example('pricing overrides set', '--provider <provider> --model <model> --price-file ./price.json --apply-to-unpriced --json', 'Set a price and charge it to the calls already made')],
        output: { version: 1, fields: [field('override', 'masked-override', 'Saved price override'), repricedField, preview] },
      }),
      command('pricing overrides edit', 'Replace a price override', [option('id', 'Price override id (provider:model) from pricing list', 'string', true), ...overrideOptions], {
        description: `Replace the price of an existing override with exactly one of --price-file or --free, with an optional --note. Omitting --note clears any saved note. ${catalogueWrite}`,
        operation: catalogueOperation('pricing overrides edit', 'write', 'PATCH /control/v1/pricing/overrides/:overrideId'),
        constraints: [{ kind: 'exactlyOne', options: ['price-file', 'free'] }],
        examples: example('pricing overrides edit', '--id <provider:model> --free --json', 'Mark an overridden model free'),
        output: { version: 1, fields: [field('override', 'masked-override', 'Saved price override'), repricedField, preview] },
      }),
      command('pricing overrides remove', 'Remove a price override', [option('id', 'Price override id (provider:model) from pricing list', 'string', true)], {
        description: `Remove a price override, restoring the catalogue price. ${catalogueWrite}`,
        operation: catalogueOperation('pricing overrides remove', 'write', 'DELETE /control/v1/pricing/overrides/:overrideId'),
        examples: example('pricing overrides remove', '--id <provider:model> --json', 'Remove a price override'),
        output: { version: 1, fields: [field('removed', 'string', 'Removed price override id'), preview] },
      }),
    ]),
    describedNamespace('pricing unpriced', 'Price calls made with no price', 'List the calls models served before they had a price, by provider model, and charge them once a price covers the model.', [
      command('pricing unpriced list', 'List calls served with no price, by provider model', [
        option('since', 'Only calls made at or after this: an ISO time, or a number of days back such as 30d', 'string')], {
        description: `Read the calls the gateway recorded with no price, by provider and provider model ID: how many, their tokens, when they were made, the gateway model IDs that served them, and the price that covers them now, if any. Such calls are kept to be priced for retentionDays days. ${catalogueRead}`,
        operation: catalogueOperation('pricing unpriced list', 'read', 'GET /control/v1/pricing/unpriced'),
        examples: example('pricing unpriced list', '--since 30d --json', 'List the last 30 days of calls with no price'),
        output: { version: 1, fields: [field('retentionDays', 'number', 'How long a call with no price is kept to be priced'),
          field('models', 'masked-unpriced[]', 'Calls with no price per provider model: counts, tokens, first and last call, gateway model ids, the price covering them now, and uncoveredCalls, those no price covers yet')] },
      }),
      command('pricing unpriced price', 'Charge a provider model\'s calls with no price at the price covering it now', [
        option('provider', 'Provider id from pricing unpriced list', 'string', true), option('model', 'Provider model id from pricing unpriced list', 'string', true),
        option('preview', 'Say what pricing would charge, and price nothing', 'boolean')], {
        description: `Charge the calls this provider model served with no price at the price that covers it now (its own, an override, or the catalogue's), each in the day, week and month it was made. A call is priced once; a call that had a price keeps it. With --preview the gateway says what that would charge and prices nothing. When no price covers the model yet the gateway refuses, and nothing is priced. ${catalogueWrite}`,
        operation: catalogueOperation('pricing unpriced price', 'write', 'POST /control/v1/pricing/unpriced/reprice'),
        examples: example('pricing unpriced price', '--provider <provider> --model <provider-model-id> --preview --json', 'See what pricing the calls would charge'),
        output: { version: 1, fields: [field('priced', 'repriced', 'Whether it was a preview, calls priced, those priced from an estimate, calls still with no price, the cost added (null when hidden) and the workspaces charged'), preview] },
      }),
    ]),
  ]),
];

const alertAdmin = 'session-only: the gateway serves it only to an interactive dashboard sign-in holding install-wide settings.manage, spend.read and budgets.read, and most changes also need a recent sign-in (step-up)';
const sessionOnly = (path: string, summary: string, route: string,
  description = `Unavailable to this bearer-only CLI: ${route} is ${alertAdmin}. Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read. Destinations and Slack secrets are never accepted as command input.`) => command(path, summary, route.includes('/:') ? [id()] : [], {
  description,
  operation: { id: path.replaceAll(' ', '.'), effect: route.startsWith('GET ') ? 'read' : 'write', target: 'http', availability: 'session-only', http: fixedHttp(route) },
});
const alertOutputSafety = 'Output values pass the same fail-closed masking as api, with aliases learned from the request and the whole reply; masked values print as █. A key alert\'s gateway key id, its drill-down link (/spend/?…&spendKey=<id>) and its fallback link (/api-keys/?…&key=<id>) print in clear when the link names that alert\'s own key; only these commands vouch for those links, so the same parameters anywhere else, such as in api output or in a link naming another key, are secret. Public values may still be over-masked: a key id that is not a gateway key id is treated as a secret, so it and its links print as █, and once such an alert is on the page, links sharing any query part of 8 or more characters with its drill-down link (such as the month or by=model) may print as █ too. Body positions of a known or learned gateway token are counted across the whole page, every alert and nextCursor included, so once the page shows too many of one token\'s positions every alert value showing any of them prints as █ and a nextCursor showing any of them is refused; each alert keeps its own work budget, so a large valid page lists whole. nextCursor is not masked but is refused if it echoes the bearer or a learned alias. A reply too large to mask (for list, retry with a smaller --limit) or too deep to mask, or one carrying a malformed cursor, a credential prefix in its cursor or a link that is not origin-relative, is refused.';
const alertWorkspace = (description: string) => option('workspace-id', description);
const alerts = namespace('alerts', 'Read and mark spend alerts in your inbox', [
  command('alerts list', 'List spend alerts the gateway lets this credential see', [
    enumeration('filter', 'all or unread; omitted uses the gateway default', ['all', 'unread']),
    option('limit', 'Page size; omitted uses the gateway default; the gateway enforces its range', 'integer'),
    alertWorkspace('Only alerts raised in this public workspace id'),
    option('cursor', 'Opaque nextCursor from a previous page with the same --filter and --workspace-id; pass it as --cursor=<nextCursor>'),
  ], {
    description: `Read one gateway page of the spend alerts the gateway's alert visibility rules let this credential see, newest first. The route requires budgets.read, and the gateway further filters rows. An alert older than thirty days, or whose budget does not notify this reader, reads as read. Only the supplied --filter, --limit, --workspace-id and --cursor are sent. nextCursor, passed back as --cursor=<nextCursor>, continues the same walk; the gateway refuses a cursor issued for another filter, workspace or reader. No automatic paging. Read state is per reader and unchanged by reads. Budget targets and other unvalidated fields are withheld. --dry-run still performs this read. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/alerts') },
    output: { version: 1, fields: [
      field('alerts', 'public-alert[]', 'Id, times, read state, thresholds, percent, spent, period, budget summary, affected scope and dashboard links'),
      field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page'),
    ] },
  }),
  command('alerts unread-count', 'Count unread spend alerts', [alertWorkspace('Only alerts raised in this public workspace id')], {
    description: `Read how many alerts the gateway lets this credential see are unread (the route requires budgets.read, and the gateway further filters rows); an alert older than thirty days, or whose budget does not notify this reader, is not counted. capped is true when the count is only a floor. Does not change read state. --dry-run still performs this read. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.unread-count', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/alerts/unread-count') },
    output: { version: 1, fields: [field('count', 'integer', 'Unread alerts this credential may see'),
      field('capped', 'boolean', 'Whether there may be more than count')] },
  }),
  command('alerts mark-read', 'Mark spend alerts read', [
    { ...option('id', 'Public alert id; repeat for several; never a credential'), repeatable: true },
    option('all', 'Mark every unread alert the gateway lets this credential see', 'boolean'),
    alertWorkspace('With --all: only alerts raised in this public workspace id'),
    option('cursor', 'With --all: nextCursor from a previous mark-read --all reply with the same --workspace-id; pass it as --cursor=<nextCursor>'),
  ], {
    description: `Mark the named alerts, or with --all every unread alert the gateway lets this credential see, read for this reader only. The route requires budgets.read, and the gateway further filters rows. Alerts the reader cannot see and unknown ids are ignored alike, and an alert older than thirty days, or whose budget does not notify this reader, already reads as read and is not marked; marked counts newly marked alerts. One request per call: when more is true, repeat with --all --cursor=<nextCursor> yourself; nothing is repeated automatically. Dry-run reads no profile or credential, sends no request and creates no files; the gateway has not checked its preview. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.mark-read', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/alerts/read') },
    constraints: [{ kind: 'exactlyOne', options: ['id', 'all'] },
      { kind: 'requires', option: 'workspace-id', required: 'all' }, { kind: 'requires', option: 'cursor', required: 'all' }],
    output: { version: 1, fields: [
      field('marked', 'integer', 'Alerts newly marked read'),
      field('more', 'boolean', 'With --all: unread alerts may remain past this call'),
      field('nextCursor', 'string|null', 'With --all: cursor for the next call; null when none'),
      field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution'),
    ] },
  }),
  sessionOnly('alerts settings', 'Read alert settings (dashboard only)', 'GET /control/v1/alert-settings'),
  sessionOnly('alerts deliveries', 'Read an alert\'s delivery history (dashboard only)', 'GET /control/v1/alerts/:alertId/deliveries'),
], {
  description: 'Bearer reads of the spend-alert inbox: list, unread count and mark read. The routes require budgets.read, and the gateway further filters rows to what this credential may see. Alert settings and delivery histories are session-only and unavailable to this bearer-only CLI; use the dashboard.',
  examples: [
    { command: `${commandName} alerts list --filter unread --json`, description: 'Read the newest unread alerts' },
    { command: `${commandName} alerts mark-read --id <alert-id> --json`, description: 'Mark one alert read' },
    { command: `${commandName} alerts mark-read --all --dry-run --json`, description: 'Preview marking every unread alert read' },
  ], related: ['alerts list --help', 'alert-channels --help', 'auth status --help'],
});
const alertChannels = namespace('alert-channels', 'Alert destinations and Slack setup (dashboard only)', [
  sessionOnly('alert-channels list', 'List alert channels (dashboard only)', 'GET /control/v1/alert-channels'),
  sessionOnly('alert-channels view', 'Read an alert channel (dashboard only)', 'GET /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels create', 'Create an alert channel (dashboard only)', 'POST /control/v1/alert-channels'),
  sessionOnly('alert-channels edit', 'Update an alert channel (dashboard only)', 'PATCH /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels remove', 'Remove an alert channel (dashboard only)', 'DELETE /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels test', 'Send a test alert to a channel (dashboard only)', 'POST /control/v1/alert-channels/:channelId/test'),
  sessionOnly('alert-channels deliveries', 'Read a channel\'s delivery history (dashboard only)', 'GET /control/v1/alert-channels/:channelId/deliveries'),
  namespace('alert-channels slack-app', 'Manage the Slack app alert channels use (dashboard only)', [
    sessionOnly('alert-channels slack-app set', 'Connect or replace the Slack app (dashboard only)', 'PUT /control/v1/alert-slack/app'),
    sessionOnly('alert-channels slack-app remove', 'Disconnect the Slack app (dashboard only)', 'DELETE /control/v1/alert-slack/app'),
  ], { description: `Unavailable to this bearer-only CLI: the Slack app routes are ${alertAdmin}. Use the gateway dashboard.` }),
  namespace('alert-channels slack-install', 'Add a Slack channel through Add to Slack (dashboard only)', [
    sessionOnly('alert-channels slack-install start', 'Start Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs'),
    sessionOnly('alert-channels slack-install complete', 'Complete Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs/complete'),
    sessionOnly('alert-channels slack-install cancel', 'Cancel Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs/cancel'),
  ], { description: `Unavailable to this bearer-only CLI: the Add to Slack routes are ${alertAdmin}. Use the gateway dashboard.` }),
], {
  description: `Alert channels, their delivery histories, the Slack app and Add to Slack are unavailable to this bearer-only CLI: every route is ${alertAdmin}. Each command refuses with SESSION_REQUIRED before any request or credential read, --dry-run included; use the gateway dashboard.`,
  related: ['alerts --help', 'open --help', 'auth status --help'],
});

const gatewayInfoMasking = (literals: string) => `Every printed value comes from one fail-closed masking pass over the request, the whole gateway reply (including fields the CLI drops) and the CLI's projection, before selection/jq; █ marks masked values. ${literals} A reply that cannot be masked within the fixed limits fails with OUTPUT_MASK_LIMIT (exit 7) and no values; a malformed reply fails with INVALID_RESPONSE (exit 7). --dry-run still performs this read.`;
const gatewayAccountNotLocal = `This is your gateway account profile, not the local connection profile that the global --profile flag or TOKEDEX_PROFILE selects and auth login/logout manage; --profile only chooses which saved local credential is used for the read.`;
const gatewayInfoExamples = (path: string, fields: string) => [
  { command: `${commandName} ${path} --json`, description: 'Read the masked public projection as versioned JSON' },
  { command: `${commandName} ${path} --json=${fields}`, description: 'Select declared output fields' },
];
const auditStatus = command('audit status', 'Read control-plane journal, writer and queue status', [], {
  description: `Requires install-wide status.read. Reads GET /control/v1/status: the audit journal mode, local journal health, whether privileged mutations are accepted, the unsafe-override flag, single-writer ownership, the retained journal range, queue health and configured exporters. The gateway's object and apiVersion are validated, not printed. ${gatewayInfoMasking('mode and local are printed as the CLI\'s own validated literals.')}`,
  operation: { id: 'audit.status', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/status') },
  output: { version: 1, fields: [
    field('mode', 'string', 'Journal mode: local-required, local-best-effort or off'),
    field('local', 'string', 'Local journal health: on, off or degraded'),
    field('mutationReady', 'boolean', 'Whether privileged mutations are currently accepted'),
    field('unsafeOverride', 'boolean', 'Whether audit is disabled by an unsafe operator override (mode off)'),
    field('writer', 'control-writer', 'Single-writer ownership: owned, conflict, owner node, replica and language ids, last heartbeat'),
    field('journal', 'control-journal', 'Journal id, generation, retained sequence range, segments, bytes and oldest event age'),
    field('queues', 'control-queues', 'Audit and operational queue depth and capacity, dropped operational events'),
    field('exporters', 'control-exporter[]', 'Exporter id, sanitized origin, state, lag and queue depth'),
  ] },
  examples: gatewayInfoExamples('audit status', 'mode,mutationReady'),
  related: ['observability status --help', 'doctor --help', 'auth status --help'],
});
const observabilityStatus = command('observability status', 'Read embedded observability store status', [], {
  description: `Requires install-wide status.read. Reads GET /observability/v1/status: the store state, whether the embedded store is live in this process (enabled), the resolved switch it will use at the next start (configEnabled; null when the gateway omits it for a live store), text capture, trace and span counts, retention and ingest health. ${gatewayInfoMasking('state is printed as the CLI\'s own validated literal.')}`,
  operation: { id: 'observability.status', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/status') },
  output: { version: 1, fields: [
    field('state', 'string', 'Store state: ok, degraded or disabled'),
    field('enabled', 'boolean', 'Whether the embedded store is live in this gateway process'),
    field('configEnabled', 'boolean|null', 'While disabled: the resolved switch for the next start; null when a running store omits it'),
    field('captureText', 'boolean', 'Whether raw text capture is on'),
    field('traces', 'integer', 'Stored traces'), field('spans', 'integer', 'Stored spans'),
    field('oldestStartedAt', 'string|null', 'Oldest stored trace start'), field('newestStartedAt', 'string|null', 'Newest stored trace start'),
    field('storageBytes', 'integer|null', 'Store size in bytes, when known'),
    field('retention', 'store-retention', 'Maximum age, bytes and traces, and last prune time'),
    field('ingest', 'store-ingest', 'Queue depth and capacity, dropped events, degraded flag and last error time'),
  ] },
  examples: gatewayInfoExamples('observability status', 'state,enabled,configEnabled'),
  related: ['observability set --help', 'audit status --help'],
});
const config = namespace('config', 'Inspect compiled gateway configuration', [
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
const authMethods = command('auth methods', 'Read the public sign-in configuration', [], {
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
const observabilitySet = command('observability set', 'Save the observability switch for the next restart', [
  enumeration('enabled', 'Save observability on (true) or off (false)', ['true', 'false'], true),
], {
  description: `Requires install-wide settings.manage. Sends PUT /control/observability with body exactly {"enabled": <boolean>}. The gateway persists the saved switch and returns it. It applies at the gateway's next restart unless TOKEDEX_OBSERVABILITY (or its alias TOKEDEX_OBSERVABILITY_STORE) is set there, which overrides it. While the store is disabled, observability status shows the resolved next-start value as configEnabled; a running store does not report it. Dry-run reads no saved profile, sends no request and creates nothing; it requires no credential source, and TOKEDEX_TOKEN, when set, is used only to mask the preview. The gateway has not checked its preview. Before sending, the request is masked alone; if that hits the fixed limits the command fails with OUTPUT_MASK_LIMIT (exit 7) and nothing is sent. The printed value comes from one fail-closed masking pass over the request, the whole gateway reply and the projection; an accepted write whose reply is invalid or cannot be masked fails with CHANGE_APPLIED_RESPONSE_INVALID (exit 1) and no values.`,
  operation: { id: 'observability.set', ...write, availability: 'implemented', http: fixedHttp('PUT /control/observability') },
  output: { version: 1, fields: [
    field('enabled', 'boolean', 'The switch the gateway persisted'),
    field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution'),
  ] },
  examples: [
    { command: `${commandName} observability set --enabled true --json`, description: 'Save observability on for the next restart' },
    { command: `${commandName} observability set --enabled false --dry-run --json`, description: 'Preview turning it off without any read or request' },
  ],
  related: ['observability status --help'],
});
const accountSessionOnly = (path: string, summary: string, route: string, who: string) => command(path, summary, [], {
  description: `Unavailable to this bearer-only CLI: ${route} is session-only: ${who}. Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read. ${gatewayAccountNotLocal}`,
  operation: { id: path.replaceAll(' ', '.'), effect: 'write', target: 'http', availability: 'session-only', http: fixedHttp(route) },
  related: ['profile show --help', 'open --help'],
});
const profile = namespace('profile', 'Your own gateway account profile (not a local connection profile)', [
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

const ssoMeaning = 'SSO providers are the OIDC identity providers people sign in through, configured in the file TOKEDEX_OIDC_PROVIDERS_FILE names; they are unrelated to the provider credentials that providers keys manages.';
const identityValues = 'Every reply value, including booleans, integers, sync and discovery.state, is masked; only the CLI constant source (always file) is added back afterwards. Values are masked under neutral CLI names and printed under the gateway\'s field names, so passwordLogin, minPasswordLength and allowLocalPasswordForSsoUsers are not erased by name and normally print real values; a number that echoes a secret elsewhere in the reply prints as █.';
const ssoReason = 'discovery.reason is the gateway\'s free error text from its last identity-provider fetch, or why discovery is disabled: untrusted, and masked like any string; a reason that is empty, longer than 4096 UTF-16 code units, contains C0/DEL/C1 controls (U+0000–001F, U+007F–009F), bidi marks (U+061C, U+200E, U+200F), embeddings/overrides (U+202A–202E), isolates (U+2066–2069) or echoes the bearer prints as █ without refusing the reply in human and JSON output. Other provider text with those controls or bidi characters is invalid: list refuses it with INVALID_RESPONSE; check reports CHANGE_APPLIED_RESPONSE_INVALID after the gateway accepted the write. Printable neighbors and ordinary multilingual text remain valid. Public configuration names such as TOKEDEX_PUBLIC_URL remain visible; registered credential prefixes still trigger masking.';
const ssoProviderOutput = 'id, displayName, source, issuerHost, redirectUri, enabled, jit, authoritative, allowedEmailDomains, sync, trustedClaims and discovery (state, with checkedAt, retryAt and reason where the gateway sends them); never a client secret';
const identityDashboardOnly = (route: string, rule: string) => `Unavailable to this bearer-only CLI: ${route} ${rule} Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read.`;
const identityManage = 'is session-only: the gateway serves it only to an interactive dashboard sign-in holding install-wide identity.manage, with a recent sign-in (step-up) every time.';
const ssoProviders = namespace('sso-providers', 'Inspect SSO (OIDC sign-in) providers', [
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
const identitySettings = namespace('identity-settings', 'Inspect sign-in and session settings', [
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
const observedSafety = 'Filter values are at most 512 characters without control characters and are refused before any request if they contain the bearer or a registered gateway token prefix; they are never echoed. Only supplied filters are sent. Output is a validated projection under fixed names; anything unexpected in the reply fails with INVALID_RESPONSE. Values pass the same fail-closed masking as api, with aliases learned from the request and the whole raw reply, dropped fields included; masked values print as █. Key metadata in the gateway\'s own forms prints in clear as JSON fields: ULID key ids (keyId), key labels (master key, virtual key and 6 lowercase hex digits, or a key id), key fingerprints (key_ and 16 lowercase hex digits), key kinds, key display names (keyName), key directories as calls list describes, the key lists and counts of an access review in the gateway\'s exact summary shapes, whose entries are judged by their own field names, and key budget, rate and lifetime settings. Where a command offers --key-id, a ULID key id prints in its own request path; a key-like query parameter or name=value text anywhere else is secret. When the request, whole raw reply and output of one command together show more positions of a known or learned gateway token\'s random body than leave 128 bits unseen with its checksum known, 17 or more for tokedex_ik_, tokedex_mk_, tokedex_ss_, tokedex_iv_ and tokedex_rs_ tokens and 22 or more for tokedex_vk_ tokens, each position counted once and only in runs of 8 or more consecutive characters, also when spaces or other separators split a run, every value showing any of them prints as █, a key display name included. Pieces shorter than 8 characters are not counted, so this covers previews and accidental pastes, not a key deliberately split into short pieces. Any other string of 8 or more characters under a secret-like name, except an RFC 3339 timestamp or a gateway entity id, prints as █ wherever it appears; this over-masking is intentional. A cursor that masking would change is refused (INVALID_RESPONSE), because a masked cursor cannot be passed back. A reply too large to mask fails with OUTPUT_MASK_LIMIT (exit 7); retry with a smaller --limit. --dry-run still performs this read.';
const pageCursor = (what: string) => option('cursor', `Opaque nextCursor from a previous ${what} page with the same filters; pass it as --cursor=<nextCursor>`);
const pageLimit = () => option('limit', 'Page size; the gateway clamps it to 1..200 and defaults to 50', 'integer');
const traceFilters = [
  option('since', 'Only items starting at or after this instant', 'datetime'), option('until', 'Only items starting at or before this instant', 'datetime'),
  option('status', 'Status, such as ok or error'), option('provider', 'Provider id, passed through as given'), option('model', 'Model id, passed through as given'),
  option('agent', 'Agent name'), option('project', 'Project id'), option('tag', 'Tag'), option('search', 'Free-text search the gateway matches'),
  option('key-id', 'Attribution: public API key id'), option('user-id', 'Attribution: public user id'),
  option('workspace-id', 'Attribution: public workspace id'), option('request-id', 'Request id'),
];
const attributionNote = 'The attribution filters (--key-id, --user-id, --workspace-id, --request-id, and --sessions where offered) apply only with user management on; a gateway without it ignores parameters it does not know, so the reply is then unfiltered by them.';
const tooLongNote = 'A value the CLI cannot print safely is withheld on its own and the rest of the reply still prints: text longer than 4096 characters, such as a tag, title, project, agent name or a client-chosen id, prints as [withheld: too long], and a trace, trajectory or request id containing a control character such as a TAB prints as [withheld: control character]. Masking still sees the full value. A withheld id cannot be looked up. A client can also send the marker text itself, which then reads the same as a withheld value.';
const pageWithheldNote = 'A nextCursor longer than 2048 characters (the gateway puts the last row\'s id in it) prints as [withheld: too long] while hasMore keeps the gateway\'s value; --cursor refuses the marker before any request, so page past that row with narrower --since and --until filters.';
const auditWithheldNote = 'A value longer than 4096 characters prints as [withheld: too long] on its own while the rest prints, and masking still sees it.';
const keyIdNote = 'A --key-id that is not a gateway key id (a ULID) is a secret request parameter: it prints as █, and so does any value that contains it or another &-separated part of the request path, such as model=<model> after an earlier filter.';
const tokenTotals = 'input, output, non-cached input, cached input, cache-creation input, reasoning output and total tokens';
const traces = namespace('observability traces', 'Read inference traces', [
  command('observability traces list', 'List traces, newest first', [...traceFilters, enumeration('sessions', 'grouped or sourced sessions only', ['grouped', 'sourced']), pageLimit(), pageCursor('observability traces list')], {
    description: `Read one gateway page of traces (trajectories) the gateway lets this credential see. No automatic paging: pass nextCursor back with the same filters. ${attributionNote} ${keyIdNote} ${tooLongNote} ${pageWithheldNote} keyHash is withheld; with amounts hidden for this reader costUsd is null. ${observedSafety}`,
    operation: { id: 'observability.traces.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/traces') },
    output: { version: 1, fields: [
      field('traces', 'public-trace[]', `Id, trace id, title, status, agent, project, endpoint, providers, key label, tags, times, counts, session source, client trajectory id, ${tokenTotals}, costUsd`),
      field('summary', 'trace-summary', `Trajectories, error trajectories, spans, unpriced calls (null when absent), ${tokenTotals} and costUsd over the whole filtered scope`),
      field('money', "'raw'|'hidden'|null", 'How amounts read for this credential; null when the gateway does not say'),
      field('hasMore', 'boolean', 'Whether a further page exists'),
      field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page'),
    ] },
  }),
  command('observability traces show', 'Read one trace with its calls and timeline', [option('id', 'Trace id as the gateway reported it: 1-512 printable ASCII characters without whitespace; never a credential', 'string', true)], {
    description: `Read one trace. Trace ids can be client-chosen, so the id is percent-encoded into the path. Captured text (span request and response, error messages and event data) is never printed: textWithheld says whether the reply carried any; it still feeds masking. keyHash is withheld. ${tooLongNote} ${observedSafety}`,
    operation: { id: 'observability.traces.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/traces/:id') },
    output: { version: 1, fields: [
      field('trace', 'public-trace-detail', 'The trace summary fields, captureText, calls (structured fields only) and events (id, request id, time, stage, provider, model)'),
      field('textWithheld', 'boolean', 'Whether the reply carried captured text the CLI did not print'),
    ] },
  }),
], {
  description: `Read inference traces from the gateway's observability store: list a page, or show one trace without its captured text. ${attributionNote}`,
  examples: [
    { command: `${commandName} observability traces list --status error --limit 20 --json`, description: 'Read the newest failed traces' },
    { command: `${commandName} observability traces show --id <trace-id> --json`, description: 'Read one trace and its calls' },
  ], related: ['observability calls --help', 'audit --help', 'auth status --help'],
});
const calls = namespace('observability calls', 'Read individual gateway calls', [
  command('observability calls list', 'List calls, newest first', [enumeration('kind', 'provider_call, gateway_request_outcome or all; omitted uses the gateway default (all)', ['provider_call', 'gateway_request_outcome', 'all']),
    ...traceFilters, pageLimit(), pageCursor('observability calls list')], {
    description: `Read one gateway page of calls with their attribution and usage. The route exists only with user management on; without it the gateway answers 404 and this exits 5 NOT_FOUND. JSON only: the gateway's CSV export (format=csv) is not offered. ${attributionNote} ${keyIdNote} ${tooLongNote} ${pageWithheldNote} Directory entries name the keys, people and workspaces the page refers to, as arrays of id, name and state. Gateway key ids (ULIDs) print in clear, in calls and in the directory, as do the directory's key names and states. If any directory key id is not a ULID, every key name and state there of 8 or more characters prints as █ wherever it appears; under an id that contains a secret-like word such as KEY, that entry's name and state of 8 or more characters print as █ wherever they appear. ${observedSafety}`,
    operation: { id: 'observability.calls.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/calls') },
    output: { version: 1, fields: [
      field('calls', 'public-call[]', `Id, kind, status, structured error, trajectory id, times, endpoint, provider, model, finish reason, tags, key/user/workspace ids, principal kind, ${tokenTotals}, costUsd, usageReported, costReported`),
      field('summary', 'call-summary', `Calls, coverage, ${tokenTotals}, costUsd and refused (null when absent) over the whole filtered scope`),
      field('money', "'raw'|'hidden'|null", 'How amounts read for this credential'),
      field('directory', 'public-directory', 'keys, users and workspaces: arrays of id, name and state'),
      field('hasMore', 'boolean', 'Whether a further page exists'),
      field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page'),
    ] },
  }),
], {
  description: 'Read individual calls (provider calls and gateway request outcomes) with attribution. Requires a gateway with user management on.',
  examples: [{ command: `${commandName} observability calls list --kind provider_call --limit 20 --json`, description: 'Read the newest provider calls' }],
  related: ['observability traces --help', 'auth status --help'],
});
const observability = namespace('observability', 'Read inference traces and calls, the store status and its switch', [traces, calls, observabilityStatus, observabilitySet], {
  description: `Read the gateway's inference observability store: traces (trajectories with their calls and timeline) and individual calls with their attribution. ${attributionNote} status reads the store's state (install-wide status.read); set saves the observability switch for the next restart (install-wide settings.manage).`,
  examples: [
    { command: `${commandName} observability traces list --limit 20 --json`, description: 'Read the newest traces' },
    { command: `${commandName} observability calls list --limit 20 --json`, description: 'Read the newest calls' },
  ], related: ['observability traces --help', 'observability calls --help', 'audit --help'],
});
const eventSafety = 'Each event is projected under fixed names: envelope ids, times, category, severity, source, node, scope, actor (kind, id, auth method; the credential id is withheld), correlation, resource, revisions, and data as an array of { field, value } from a fixed list of the gateway\'s data field names; unknown data fields and idempotency key hashes are withheld. A value is a string, number, boolean, null or list of strings, except staged: the staged change an approved batch applied, as { id, by: { keyId }, workspaceIds, edits }, each edit with its workspaceId, change (added, changed or removed), providerId, group, role, budget and before. The approval events control.approval.requested and control.approval.resolved carry stagedId, operation, keyId and either workspaceIds and editCount or outcome.';
const vocabularyFilter = (name: string, description: string) => option(name, `${description}; the gateway's lowercase name (a letter, then up to 127 lowercase letters, digits, dots or underscores)`);
const audit = namespace('audit', "Read and follow the audit log (the dashboard's Events tab)", [
  command('audit list', 'List control events, newest first', [
    option('since', 'Only events that occurred at or after this instant', 'datetime'), option('until', 'Only events that occurred at or before this instant', 'datetime'),
    enumeration('category', 'audit or operational', ['audit', 'operational']), vocabularyFilter('event-type', 'Event type'), vocabularyFilter('action', 'Audit action'),
    enumeration('outcome', 'Terminal outcome', ['committed', 'rejected', 'failed', 'partial', 'cancelled']), vocabularyFilter('resource-type', 'Resource type'),
    option('resource-id', 'Resource id'), option('operation-id', 'Operation id'), option('workspace-id', 'Only events scoped to this public workspace id'),
    pageLimit(), pageCursor('audit list'),
  ], {
    description: `Read one page of the control-event journal. A cursor the journal no longer holds (pruned, or from a replaced journal) fails with CURSOR_EXPIRED (exit 6); restart without --cursor. earliest is the earliest retained cursor. Without filters, nextCursor and earliest also resume audit stream, and a stream cursor continues this list. ${auditWithheldNote} A nextCursor or earliest longer than 2048 characters prints as [withheld: too long] while hasMore keeps the gateway's value; --cursor refuses the marker before any request. ${eventSafety} ${observedSafety}`,
    operation: { id: 'audit.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/events') },
    output: { version: 1, fields: [
      field('events', 'public-control-event[]', 'Projected control events'),
      field('hasMore', 'boolean', 'Whether a further page exists'),
      field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page'),
      field('earliest', 'string|null', 'Earliest retained cursor; null for an empty journal'),
    ] },
  }),
  command('audit show', 'Read one control event', [option('id', 'Event id: 1-512 printable ASCII characters without whitespace; never a credential', 'string', true)], {
    description: `Read one control event by its event id. ${auditWithheldNote} ${eventSafety} ${observedSafety}`,
    operation: { id: 'audit.show', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/events/:eventId') },
    output: { version: 1, fields: [field('event', 'public-control-event', 'The projected control event')] },
  }),
  command('audit stream', 'Follow control events as they are recorded', [
    option('cursor', 'Resume after the event this cursor names: the cursor of a printed line, or a nextCursor or earliest from an audit list without filters; pass it as --cursor=<cursor>. Omitted: a bounded backfill of recent events, then live events'),
    option('max-events', 'Stop with exit 0 after printing this many events', 'integer'),
    option('idle-timeout', 'Seconds without any bytes before stopping with STREAM_IDLE_TIMEOUT (exit 7); 1..3600, default 60. Heartbeats are bytes and reset it, so it does not bound a heartbeat-only stream. The gateway heartbeats every 15 seconds by default', 'integer'),
  ], {
    description: `Follow the journal over server-sent events and print one compact JSON line per event as it arrives, the same with or without --json; --json=<fields> selects event and cursor per line. --jq is refused before any request; pipe the lines to jq -c instead. Heartbeats are not printed and a partial frame is never printed. Connecting is limited to 3 seconds, or --timeout; afterwards there is no total deadline, only the idle timeout. Each frame is masked with the same policy as api, learning aliases from that frame only, unlike audit list, which learns them from the whole page: a secret learned from one frame is not masked when a later frame echoes it under an innocent name. Body positions of a known or learned gateway token are counted across the whole session: a value in a frame that would take a token past its limit prints as █, a value showing only positions already printed prints, and lines already printed are never masked after the fact. A token learned from a frame is counted from that frame on: positions of it printed in earlier frames, before the CLI could recognise it, are not counted and cannot be retracted. The bearer the CLI knows is counted from the first frame. A learned token stays tracked for the rest of the session; once the session tracks more than 1024 tokens the stream stops with OUTPUT_MASK_LIMIT (exit 7) rather than forget one. A frame that cannot be masked, or whose cursor masking would change, stops the stream with an error and is not printed, while earlier lines stay on stdout. A frame over 1 MiB fails with RESPONSE_TOO_LARGE. --max-events and the first SIGINT or SIGTERM stop with exit 0 and close the connection, even while a line waits for stdout; that pending line may then be left incomplete, so a reader that later drains the pipe can see a truncated last line, while every earlier line is complete. A second signal terminates by default. A consumer closing stdout is detected on the next event write, which then stops with exit 0 and closes the connection. Until an event is written, a stream whose consumer has closed ends only on the idle timeout (exit 7 STREAM_IDLE_TIMEOUT), a signal (exit 0) or the gateway ending the stream (exit 7 STREAM_CLOSED); heartbeats reset the idle timer, so --idle-timeout does not bound a heartbeat-only stream. Any other stdout write failure exits 1 with OUTPUT_WRITE_FAILED. The gateway ending the stream exits 7 STREAM_CLOSED; resume with --cursor set to the cursor of the last printed line. A cursor the journal no longer holds fails with CURSOR_EXPIRED (exit 6); restart without --cursor. ${auditWithheldNote} ${eventSafety} --dry-run still performs this read.`,
    operation: { id: 'audit.stream', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/events/stream') },
    output: { version: 1, format: 'ndjson', fields: [
      field('event', 'public-control-event', 'The projected control event'),
      field('cursor', 'string', 'Stream cursor of this event; pass it to --cursor to resume after it'),
    ] },
  }),
  auditStatus,
], {
  description: "Read and follow the audit log (the dashboard's Events tab): the control-event journal, which records both audit and operational events of control-plane changes. list, show and stream require audit.read. status reads the journal, writer and queue status and requires install-wide status.read instead.",
  examples: [
    { command: `${commandName} audit list --category audit --limit 20 --json`, description: 'Read the newest audit events' },
    { command: `${commandName} audit stream --max-events 10`, description: 'Print recent and live events as JSON lines' },
  ], related: ['audit stream --help', 'observability --help', 'auth status --help'],
});

const workspaceRead = `Uses auth status host-bound bearer rules; the gateway decides what this credential may read, and the CLI enforces no permission itself. --dry-run still performs this read. ${maskedRead} Key ids and names, an access review's key summaries, and budget, rate and lifetime settings in the gateway's own shapes print in clear unless they show too much of a token body. Other values the reply carries under key-like names (such as the source guardrail of a limit the guardrail sets, which masks key-preview adjustment reasons naming it) are learned as aliases, so matching public values may print as █ too. ${publicRequestSafety}`;
const workspaceWrite = `Uses auth status host-bound bearer rules; the gateway authorizes and validates every change, and the CLI enforces no permission itself. Only the options you supply are sent. Structured inputs are inline JSON options, never files or stdin, whose object keys must be the gateway's field names for that option: a layer's models, maxKeyLifetimeDays, keyRpmMax and keyBudgetMax, and a budget's window and limit. Invalid local input is refused before any profile, credential or gateway access. --dry-run sends no request and reads no profile, credential, stdin or file; it shows only a local preview of the requested method, path and body, without current state, review or gateway checks. One request, never retried. ${maskedWrite} Outside a --dry-run preview, key ids and names, a review's key summaries, and budgets ({"window": day, week, month or total, "limit": a USD amount}) and rate and lifetime settings in the gateway's own shapes print in clear unless they show too much of a token body. Other values sent or returned under key-like names (such as a budget in any other shape, or the source guardrail of a limit the guardrail sets, which masks the review kind) are learned as aliases, so matching public values may print as █ too. A --dry-run preview shows --key-budget-default and a layer's keyBudgetMax, and any string a layer holds under a key-like name, as █; a layer's number and null limits usually print as sent, but a number sharing digits with a whole-number budget limit prints as █ (write limits with a decimal point). ${publicRequestSafety}`;
const workspaceAcknowledge = option('acknowledge', 'Digest of the gateway\'s review of exactly this change, obtained with this same credential; the gateway validates it');
// The digest covers the change, the store revision and the requesting credential, so only the gateway's review for that credential matches.
const reviewHelp = (needs: string, method: string, action: string, body: string, note = '') => `${needs} needs --acknowledge with the digest of the gateway's review of exactly this change, obtained with this same credential; without it the gateway refuses with REVIEW_REQUIRED, and with a digest that no longer matches with REVIEW_STALE (both exit 6); it applies nothing and this CLI shows no review. This command's --dry-run cannot show that review. To obtain the review and its digest, send the identical request with ${commandName} api ${method} '/control/v1/workspaces/<workspace-id>/${action}?dryRun=true'${body} --json, then rerun this command with the same options and --acknowledge <digest>. Any other body, or a gateway change in between, makes the digest stale. If the digest in the api output prints as █, make the change in the gateway dashboard (a digest read there usually does not match this CLI's credential).${note}`;
const bodyFileHint = ' --input <file> (the JSON body this command would send, without acknowledge, under wire names such as keyBudgetDefault and remediation {"clampExpiryDays": <days>})';
const limitNote = ' Write budget limits with a decimal point, such as 5.00: a --dry-run preview masks text matching a whole-number limit such as 5.';
const clampExpiryDays = option('clamp-expiry-days', 'Remediation: shorten the lifetimes of keys the change leaves outside the new limit to this many days; the gateway validates the value', 'integer');
const budgetJson = (description: string) => option('budget', `${description}: JSON {"window","limit"} with limit a USD decimal string, or null to remove it; the gateway validates it`, 'json');
const keyBudgetDefault = option('key-budget-default', 'Per-key default budget for new keys: JSON {"window","limit"}, or null to remove it; the gateway validates it', 'json');
const layerJson = (name: string, description: string) => option(name, `${description}: JSON policy layer object (models, maxKeyLifetimeDays, keyRpmMax, keyBudgetMax), or null for none; the gateway validates it`, 'json');
const workspaceIdOption = () => option('id', 'Public workspace id from workspaces list; never a credential', 'string', true);
const workspaceFields = (...names: ('review' | 'preview')[]): CommandNode['output'] => ({ version: 1, fields: [
  field('workspace', 'public-workspace', 'Id, slug, name, purpose, tags, status and its reason, counts, model access summary, guardrail, rules, budgets and, where the credential may see them, IdP bindings'),
  ...names.map((name) => name === 'review'
    ? field('review', 'public-review|null', 'Kind, target, revision, whether acknowledgement was required, digest and change counts of the gateway\'s review; null when the gateway made no reviewed change')
    : field('preview', 'write-preview|null', 'Requested method, path and body, unchecked by the gateway; null after execution')),
] });
const workspaceStatusCommand = (action: 'pause' | 'resume' | 'archive' | 'restore', summary: string, description: string, options: readonly OptionSpec[]) =>
  command(`workspaces ${action}`, summary, [workspaceIdOption(), ...options], {
    description: `${description} ${workspaceWrite}`,
    operation: catalogueOperation(`workspaces ${action}`, 'write', `POST /control/v1/workspaces/:workspaceId/${action}`),
    examples: example(`workspaces ${action}`, '--id <workspace-id> --dry-run --json', `Preview the ${action} request`),
    output: workspaceFields(...(action === 'pause' || action === 'archive' ? ['review', 'preview'] as const : ['preview'] as const)),
  });
const bindingTarget = [
  option('provider', 'Identity provider id from sso-providers list', 'string', true),
  option('group', 'Group name or id, as the identity provider sends it', 'string', true),
];
const stagedFlags = [
  option('no-wait', 'Print the staged change and return without waiting; read how it ends with staged-changes wait', 'boolean'),
  option('no-browser', 'Print the approval page\'s address instead of opening it', 'boolean'),
];
const stagedOperation = (path: string): CommandNode['operation'] => ({ id: path.replaceAll(' ', '.'), effect: 'write', target: 'http', availability: 'implemented',
  http: fixedHttp('POST /control/v1/staged-changes', 'GET /control/v1/staged-changes/:stagedId') });
const stagedChangeField = field('stagedChange', 'public-staged-change|null', 'The staged change\'s id (stg_…), its state and its errorCode; null under --dry-run');
const stagedOutput: CommandNode['output'] = { version: 1, fields: [stagedChangeField,
  field('approval', 'public-approval|null', 'The approval page (url), the code to type there (userCode) and when the code expires (expiresAt); null under --dry-run'),
  field('preview', 'write-preview|null', 'Requested method, path and body, unchecked by the gateway; null after execution')] };
const stagedOutcomes = 'An applied change exits 0; a denied one exits 4 (STAGED_CHANGE_DENIED); a cancelled, expired, stale or refused one exits 6 (STAGED_CHANGE_CANCELLED, STAGED_CHANGE_EXPIRED, STAGED_CHANGE_STALE or STAGED_CHANGE_REFUSED, with the gateway\'s error code in the hint). An unknown outcome is read again for up to 30 seconds, because a late commit can still apply it; one still unknown then exits 7 (STAGED_CHANGE_UNKNOWN): check workspaces show before you stage it again.';
const stagedIdMasking = 'The staged change\'s id is masked like any gateway value, judged against the request and the whole raw reply; state and errorCode print as the CLI validated them.';
const stagedMasking = 'The staged change\'s id and the approval page, code and expiry are masked like any gateway value, judged against the request and the whole raw reply; state and errorCode print as the CLI validated them.';
const stagedApproval = `A token may stage a change; only a person may apply it. The gateway stages a change only from your own personal access token (from auth login), which holds idp_bindings.stage wherever you may bind groups, never from an admin key, and applies nothing until you approve it in the dashboard. The command prints the gateway's /approve page and, on its own line, a code: open the page, type the code, read the change, confirm it's you and approve. Only enter a code that your own terminal shows you. It then prints the staged id and waits until the code expires, 10 minutes, for how the change ends: ${stagedOutcomes} --no-wait returns once the change is staged; staged-changes wait reads how it ends, and staged-changes cancel withdraws it. --no-browser prints the page without opening it. --dry-run sends nothing, opens no browser and reads no profile or credential. An edit that would bind a group as Admin, or change an Admin binding's budget, is refused with STAGED_EDIT_ADMIN (exit 4); removing an Admin binding, or lowering it to another role, is staged. An edit binding a role that grants more than you hold is refused with STAGED_EDIT_NOT_PERMITTED (exit 4). A refusal names the edit it refused, such as edits[1].remove[0]. ${stagedMasking}`;
const workspaces = namespace('workspaces', 'Manage workspaces, their policy and spend', [
  command('workspaces list', 'List workspaces', [option('status', 'Status filter the gateway accepts, such as active, paused, archived or all; omitted lists every workspace that is not archived')], {
    description: `Read the workspaces the gateway lets this credential see (workspaces.read), with this month's spend where it may read it. Only --status is sent. ${workspaceRead}`,
    operation: catalogueOperation('workspaces list', 'read', 'GET /control/v1/workspaces'),
    examples: example('workspaces list', '--status all --json', 'List every workspace, archived ones included'),
    output: { version: 1, fields: [field('workspaces', 'public-workspace[]', 'Id, slug, name, purpose, tags, status, counts, model access summary and this month\'s spend summary')] },
  }),
  command('workspaces create', 'Create a workspace', [
    option('name', 'Display name', 'string', true), option('slug', 'URL slug; omitted derives one from the name; slugs are never reused'),
    option('purpose', 'Purpose the gateway accepts, such as project or team'), option('tags', 'JSON array of tag strings', 'json'),
    layerJson('guardrail', 'Guardrail'), layerJson('rules', 'Workspace rules'), budgetJson('Workspace budget'), keyBudgetDefault,
  ], {
    description: `Create a workspace (install-wide workspaces.manage). The gateway's reply also suggests a first inference-key mint call; that suggestion is withheld, so mint the first key with api-keys create --owner. ${workspaceWrite}`,
    operation: catalogueOperation('workspaces create', 'write', 'POST /control/v1/workspaces'),
    examples: example('workspaces create', '--name Research --purpose project --dry-run --json', 'Preview creating a workspace'),
    output: workspaceFields('preview'),
  }),
  command('workspaces show', 'Read a workspace', [workspaceIdOption()], {
    description: `Read one workspace with its guardrail, rules, budgets and this month's spend. ${workspaceRead}`,
    operation: catalogueOperation('workspaces show', 'read', 'GET /control/v1/workspaces/:workspaceId'),
    examples: example('workspaces show', '--id <workspace-id> --json=workspace', 'Read one workspace'),
    output: { version: 1, fields: [field('workspace', 'public-workspace', 'Workspace view with guardrail, rules, budgets, IdP bindings where visible (each with its group default budget, or null, and pushed: whether the provider has pushed the group over SCIM, or null where it pushes no groups) and this month\'s spend summary')] },
  }),
  command('workspaces edit', 'Rename or retag a workspace', [workspaceIdOption(), option('name', 'Display name'),
    option('purpose', 'Purpose the gateway accepts'),
    option('tags', 'JSON array of tag strings, replacing the current tags; [] clears them', 'json')], {
    description: `Change a workspace's name, purpose or tags (install-wide workspaces.manage); an archived workspace must be restored first. A workspace keeps the slug it was created with. ${workspaceWrite}`,
    operation: catalogueOperation('workspaces edit', 'write', 'PATCH /control/v1/workspaces/:workspaceId'),
    constraints: [{ kind: 'requiredUnless', option: 'name', unlessAny: ['purpose', 'tags'] }],
    examples: example('workspaces edit', '--id <workspace-id> --name Research --json', 'Rename a workspace'),
    output: workspaceFields('preview'),
  }),
  namespace('workspaces guardrail', 'Set a workspace\'s guardrail and budgets', [
    command('workspaces guardrail set', 'Replace a workspace\'s guardrail and budgets', [workspaceIdOption(), layerJson('guardrail', 'Guardrail'),
      budgetJson('Workspace budget'), keyBudgetDefault, clampExpiryDays, workspaceAcknowledge], {
      description: `Replace the guardrail layer and set the workspace or per-key default budget (install-wide workspaces.manage); omitted parts stay unchanged. A guardrail may only tighten the organisation's policy. ${reviewHelp('A change the gateway\'s review finds reduces access (such as a new or lower budget, a lower key limit or keys losing models)', 'PUT', 'guardrail', bodyFileHint, limitNote)} ${workspaceWrite}`,
      operation: catalogueOperation('workspaces guardrail set', 'write', 'PUT /control/v1/workspaces/:workspaceId/guardrail'),
      constraints: [{ kind: 'requiredUnless', option: 'guardrail', unlessAny: ['budget', 'key-budget-default'] }],
      examples: example('workspaces guardrail set', '--id <workspace-id> --budget \'{"window":"month","limit":"100.00"}\' --dry-run --json', 'Preview a workspace budget'),
      output: workspaceFields('review', 'preview'),
    }),
  ], { description: 'Replace a workspace\'s guardrail layer and its budgets. A change that reduces access needs --acknowledge with the digest of the gateway\'s review for the same credential; see guardrail set --help.' }),
  namespace('workspaces rules', 'Set a workspace\'s own rules', [
    command('workspaces rules set', 'Replace a workspace\'s rules', [workspaceIdOption(), layerJson('rules', 'Workspace rules'), keyBudgetDefault,
      clampExpiryDays, workspaceAcknowledge], {
      description: `Replace the workspace's own rules layer and per-key default budget (workspace_rules.manage in the workspace); omitted parts stay unchanged. Rules may only tighten the guardrail, and without install-wide workspaces.manage the per-key default may only be lowered. ${reviewHelp('A change the gateway\'s review finds reduces access (such as a lower key limit or keys losing models)', 'PUT', 'rules', bodyFileHint, limitNote)} ${workspaceWrite}`,
      operation: catalogueOperation('workspaces rules set', 'write', 'PUT /control/v1/workspaces/:workspaceId/rules'),
      constraints: [{ kind: 'requiredUnless', option: 'rules', unlessAny: ['key-budget-default'] }],
      examples: example('workspaces rules set', '--id <workspace-id> --rules \'{"maxKeyLifetimeDays":30}\' --dry-run --json', 'Preview workspace rules'),
      output: workspaceFields('review', 'preview'),
    }),
  ], { description: 'Replace a workspace\'s own rules layer. A change that reduces access needs --acknowledge with the digest of the gateway\'s review for the same credential; see rules set --help.' }),
  workspaceStatusCommand('pause', 'Pause a workspace', `Pause a workspace, suspending its API keys until it is resumed (install-wide workspaces.manage). ${reviewHelp('Pausing an active workspace always', 'POST', 'pause', ' [--field reason=<reason>]',
    ' The api command\'s --field sends a bare number, true, false or null as a typed value, so for such a reason use --input <file> with the JSON body {"reason": "<reason>"}.')} Pausing a paused workspace changes nothing and returns review null.`,
    [option('reason', 'Non-secret reason shown with the paused status'), workspaceAcknowledge]),
  workspaceStatusCommand('resume', 'Resume a paused workspace', 'Resume a paused workspace (install-wide workspaces.manage); resuming an active one changes nothing. Resuming never reduces access, so it needs no --acknowledge; the route accepts one while the workspace is paused, and the gateway refuses a digest that does not match its review with REVIEW_STALE (exit 6).',
    [option('acknowledge', 'Optional review digest; resuming never needs one, and the gateway refuses one that does not match its review')]),
  workspaceStatusCommand('archive', 'Archive an empty workspace', `Archive a workspace that holds no API keys (install-wide workspaces.manage): its roles, IdP bindings, admin keys and pending invites are removed. ${reviewHelp('Archiving an open workspace always', 'POST', 'archive', '')} Archiving an archived workspace changes nothing and returns review null. The Default workspace is never archived.`,
    [workspaceAcknowledge]),
  workspaceStatusCommand('restore', 'Restore an archived workspace', 'Restore an archived workspace, empty, with no roles, bindings or pending invites (install-wide workspaces.manage); restoring an open one changes nothing.', []),
  namespace('workspaces idp-bindings', 'Stage identity-provider group bindings for you to approve', [
    command('workspaces idp-bindings add', 'Stage binding an IdP group to a workspace role', [workspaceIdOption(), ...bindingTarget,
      option('role', 'Workspace role the group\'s members get, such as developer or viewer; the gateway validates it', 'string', true),
      option('budget', 'Group default budget for each member: JSON {"window","limit"} with window day, week or month and limit a USD decimal string in whole cents; omitted keeps the group\'s current budget', 'json'),
      option('no-budget', 'Remove the group\'s budget; without this or --budget, the group keeps the budget it has', 'boolean'),
      ...stagedFlags], {
      description: `Stage adding one binding to a workspace, or changing the role or budget of the group's existing binding. Without --budget or --no-budget, the command reads the workspace first and keeps the budget the group's binding has, so it needs a token that may read the workspace's bindings; --dry-run reads nothing, so its preview shows no kept budget. ${stagedApproval}`,
      operation: stagedOperation('workspaces idp-bindings add'),
      examples: example('workspaces idp-bindings add', '--id <workspace-id> --provider <provider-id> --group engineering --role developer --budget \'{"window":"month","limit":"50.00"}\'', 'Stage binding a group, then approve it in the browser'),
      output: stagedOutput,
    }),
    command('workspaces idp-bindings remove', 'Stage removing a workspace\'s IdP group binding', [workspaceIdOption(), ...bindingTarget, ...stagedFlags], {
      description: `Stage removing one binding from a workspace. ${stagedApproval}`,
      operation: stagedOperation('workspaces idp-bindings remove'),
      examples: example('workspaces idp-bindings remove', '--id <workspace-id> --provider <provider-id> --group engineering --no-wait', 'Stage removing a binding without waiting'),
      output: stagedOutput,
    }),
    command('workspaces idp-bindings set', 'Stage replacing a workspace\'s IdP group bindings', [workspaceIdOption(),
      option('bindings', 'The whole list: JSON array of {"providerId","group","role","budget"} objects, budget optional; [] removes every binding', 'json', true),
      ...stagedFlags], {
      description: `Stage replacing a workspace's whole binding list. Read the current list first with workspaces show. ${stagedApproval}`,
      operation: stagedOperation('workspaces idp-bindings set'),
      examples: example('workspaces idp-bindings set', '--id <workspace-id> --bindings \'[{"providerId":"<provider-id>","group":"engineering","role":"viewer"}]\' --dry-run --json', 'Preview replacing the list'),
      output: stagedOutput,
    }),
  ], { description: `Bind identity-provider groups to workspace roles. A token may stage a change; only you, signed in to the dashboard, may apply it. To stage edits to several workspaces as one approval, use idp-bindings stage. ${stagedApproval}` }),
  command('workspaces key-preview', 'Preview the API key a mint would create here', [workspaceIdOption(),
    option('template-id', 'Key template id or slug from workspaces templates'), option('owner', 'Owner kind the gateway accepts, such as personal or workspace; personal needs a signed-in person'),
    { ...option('allowed-model', `Model id from ${commandName} models list; repeat for several; omitted allows every model the workspace allows`), repeatable: true },
    option('expires-in', 'Lifetime the gateway accepts, such as 30d or never; omitted uses the template\'s'), option('rpm', 'Requests per minute; the gateway validates it', 'integer')], {
    description: `Ask the gateway whether an inference-key mint here would be allowed, authorized as that mint (inference_keys.manage where the key would land), and what it would mint after policy adjustments. The gateway saves nothing, mints nothing and issues no credential. This is a read, not a dry-run: it sends the request, including with --dry-run, and any failure is reported as a failed read. A refusal by policy is a successful answer with allowed false and the refusal. With neither --owner nor a workspace-kind --template-id the gateway previews a personal key, which only a person holds: a person's session or their own admin key can preview one, but the master key or a service or unowned admin key needs --owner workspace or a workspace-kind --template-id. ${workspaceRead}`,
    operation: catalogueOperation('workspaces key-preview', 'read', 'POST /control/v1/workspaces/:workspaceId/key-preview'),
    examples: example('workspaces key-preview', '--id <workspace-id> --owner workspace --template-id <template-id> --json', 'Check a workspace key mint'),
    output: { version: 1, fields: [field('allowed', 'boolean', 'Whether the mint would be allowed'),
      field('refusal', 'public-refusal|null', 'Gateway refusal code, message and parameter when not allowed'),
      field('template', 'public-template|null', 'Template the preview applied'),
      field('draft', 'public-key-draft|null', 'Owner, allowed models, expiry, rpm and template id the mint would use'),
      field('adjustments', 'public-adjustment[]', 'Field, before, after and reason for each policy adjustment'),
      field('holderAccessEndsAt', 'string|null', 'When a personal key holder\'s access ends')] },
  }),
  namespace('workspaces keys', 'Inspect a workspace\'s keys', [
    command('workspaces keys provenance', 'Show who authorized a key and under which rules', [workspaceIdOption(),
      option('key-id', 'Public key id; never a credential', 'string', true)], {
      description: `Read who minted a key in this workspace, its template and the rule revisions it was minted under, and whether the policy changed since. The gateway shows only a key this credential may read. The key id itself is withheld from output. ${workspaceRead}`,
      operation: catalogueOperation('workspaces keys provenance', 'read', 'GET /control/v1/workspaces/:workspaceId/keys/:keyId/provenance'),
      examples: example('workspaces keys provenance', '--id <workspace-id> --key-id <key-id> --json', 'Read a key\'s provenance'),
      output: { version: 1, fields: [field('provenance', 'public-provenance', 'Name, creation, creator, authority, template, rule revisions and whether policy changed since')] },
    }),
  ], { description: 'Read the provenance of a key in a workspace.' }),
  command('workspaces availability', 'Show what a workspace\'s keys can call', [workspaceIdOption()], {
    description: `Read every model the gateway serves with whether this workspace's keys can call it and why not, prices of callable models where the gateway has them, and each provider's status there. ${workspaceRead}`,
    operation: catalogueOperation('workspaces availability', 'read', 'GET /control/v1/workspaces/:workspaceId/availability'),
    examples: example('workspaces availability', '--id <workspace-id> --json=models', 'List what a workspace can call'),
    output: { version: 1, fields: [field('workspaceId', 'string', 'Workspace id'), field('workspaceStatus', 'string', 'Workspace status'),
      field('modelAccess', 'public-model-access', 'Mode, listed models and the layer that set them'),
      field('models', 'public-model-availability[]', 'Each model\'s kind, providers, status, restriction, providers off and prices'),
      field('providers', 'public-provider-availability[]', 'Each provider\'s status and model counts')] },
  }),
  command('workspaces spend-report', 'Report spend for every workspace or one', [
    option('id', 'Public workspace id; omitted reports every workspace the credential may read'),
    option('period', 'Month as YYYY-MM; omitted is the current month; the gateway validates the range'),
    option('group-by', 'Grouping the gateway accepts, such as workspace, key, person or model; workspace is not accepted with --id'),
    option('key-id', 'Public key id; the gateway accepts it only with --group-by model'),
  ], {
    description: `Read one month's spend report (spend.read): without --id, GET /control/v1/workspaces/spend-report across the workspaces this credential may read (grouped by workspace by default); with --id, that workspace's report (grouped by key by default; a developer sees only their own keys). JSON only: the gateway's CSV download (format=csv) is not supported, because this CLI reads JSON replies only. Rows withhold the reply's keyId and keyName fields; for key groupings the row's group and name are the key's id and name. A key row's keyKind prints the kind the gateway reports, a workspace (service) key's included. ${workspaceRead}`,
    operation: { id: 'workspaces.spend-report', effect: 'read', target: 'http', availability: 'implemented',
      http: fixedHttp('GET /control/v1/workspaces/spend-report', 'GET /control/v1/workspaces/:workspaceId/spend-report') },
    examples: example('workspaces spend-report', '--id <workspace-id> --group-by model --json=rows,total', 'Report one workspace\'s spend by model'),
    output: { version: 1, fields: [field('period', 'string', 'Reported month'), field('periodStart', 'string', 'Month start'),
      field('periodEnd', 'string', 'Month end'), field('current', 'boolean', 'Whether the month is still running'),
      field('groupBy', 'string', 'Grouping used'), field('modelIds', 'string|null', 'Which model ids rows name, when grouped by model'),
      field('days', 'string[]', 'UTC days covered'), field('compare', 'public-compare|null', 'Comparison month and whether it is like for like'),
      field('rows', 'public-spend-row[]', 'One row per group with calls, token counts, cost, previous cost and daily cost'),
      field('total', 'public-spend-row', 'Total row'), field('projectedCostUsd', 'string|null', 'Projected month cost'),
      field('coverage', 'public-coverage', 'Calls, priced, unpriced and estimated calls')] },
  }),
  command('workspaces templates', 'List key templates', [], {
    description: `Read the key templates the gateway offers, with how many unrevoked keys this credential may see use each. ${workspaceRead}`,
    operation: catalogueOperation('workspaces templates', 'read', 'GET /control/v1/templates'),
    examples: example('workspaces templates', '--json', 'List key templates'),
    output: { version: 1, fields: [field('templates', 'public-template[]', 'Id, slug, name, description, kind, lifetime, budget, rpm and use count')] },
  }),
], {
  description: 'List, create, edit, pause, resume, archive and restore workspaces; set their guardrail, rules and budgets; preview key mints; read key provenance, availability, spend reports and key templates. The gateway authorizes every route. Pausing, archiving and other changes that reduce access need --acknowledge with the digest of the gateway\'s review for the same credential; each such command\'s help shows how to obtain it with the api command. IdP group bindings are staged with your own access token and applied by you in the dashboard (workspaces idp-bindings).',
  examples: [
    { command: `${commandName} workspaces list --json`, description: 'List open workspaces' },
    { command: `${commandName} workspaces show --id <workspace-id> --json`, description: 'Read one workspace' },
    { command: `${commandName} workspaces pause --id <workspace-id> --reason maintenance --dry-run --json`, description: 'Preview pausing a workspace' },
  ], related: ['workspaces list --help', 'api-keys --help', 'auth status --help'],
});

const idpBindings = namespace('idp-bindings', 'Stage IdP group binding edits across workspaces for you to approve', [
  command('idp-bindings stage', 'Stage a batch of binding edits as one approval', [
    option('file', 'Batch file: UTF-8 JSON {"op":"idp_bindings","edits":[...]}, at most 1 MiB; - reads stdin', 'path', true), ...stagedFlags], {
    description: `Stage one batch of binding edits across workspaces, approved together with one sign-in. The file is the gateway's stage body: {"op":"idp_bindings","edits":[...]}, where each edit names one workspace once, as {"workspaceId","add":[{"providerId","group","role","budget"}],"remove":[{"providerId","group"}]} or {"workspaceId","bindings":[...]} to replace its list. The gateway resolves each edit against the workspace as it is now, refuses one that changes nothing (NO_CHANGE, exit 6), and refuses a batch over its size limit (BATCH_TOO_LARGE, exit 2). The file is validated before any profile or gateway access, and --dry-run reads it. ${stagedApproval}`,
    operation: stagedOperation('idp-bindings stage'),
    examples: example('idp-bindings stage', '--file edits.json', 'Stage a batch, then approve it in the browser'),
    output: stagedOutput,
  }),
], { description: `Stage identity-provider group binding edits across several workspaces as one approval. For one workspace, workspaces idp-bindings add, remove and set stage a batch of one. ${stagedApproval}` });

const stagedChanges = namespace('staged-changes', 'Wait for or cancel a change you staged', [
  command('staged-changes wait', 'Wait for a staged change to end', [option('id', 'Staged change id (stg_…) a stage printed', 'string', true),
    option('max-wait', 'Seconds to wait, 1-630; default 630, past the code\'s 10 minutes. A change still waiting then exits 7 (STAGED_CHANGE_WAITING)', 'integer')], {
    description: `Read how a change this same token staged ends, waiting while it waits for approval or is being applied. ${stagedOutcomes} The gateway answers not found for a change another token staged, one whose code expired without approval, and one that ended more than 24 hours ago: that exits 5 (STAGED_CHANGE_NOT_FOUND), and says nothing of whether it applied. ${stagedIdMasking} --dry-run still performs this read.`,
    operation: { id: 'staged-changes.wait', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/staged-changes/:stagedId') },
    examples: example('staged-changes wait', '--id <staged-change-id> --json', 'Wait for a change staged with --no-wait'),
    output: { version: 1, fields: [stagedChangeField] },
  }),
  command('staged-changes cancel', 'Cancel a staged change before it is approved', [option('id', 'Staged change id (stg_…) a stage printed', 'string', true)], {
    description: `Cancel a change this same token staged while it still waits for approval; it frees the slot it held. A change that ended or is being applied refuses with CONFLICT (exit 6). ${stagedIdMasking} --dry-run sends nothing and reads no profile or credential.`,
    operation: { id: 'staged-changes.cancel', effect: 'write', target: 'http', availability: 'implemented', http: fixedHttp('DELETE /control/v1/staged-changes/:stagedId') },
    examples: example('staged-changes cancel', '--id <staged-change-id>', 'Withdraw a staged change'),
    output: { version: 1, fields: [stagedChangeField, field('preview', 'write-preview|null', 'Requested method and path; null after execution')] },
  }),
], { description: 'Wait for, or cancel, a change your own access token staged. Only the token that staged a change reads or cancels it.' });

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
