import { namespace, command, fixedHttp, field, id, name, option, enumeration } from './builders.js';
import { maskedRead, modelPolicy, providerPolicy, secretless, tokenFile, publicRequestSafety, maskedWrite, write, safeInput } from './presets.js';
import { commandName } from '../command-name.js';

export const apiKeys = namespace('api-keys', 'Manage API keys (tokedex_ik_)', [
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

export const providerKeys = (prefix: string) => namespace(prefix, 'Manage provider credential bindings', [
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
