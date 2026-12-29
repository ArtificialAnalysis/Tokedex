import { publicRequestSafety } from './presets.js';
import { field, enumeration, option, describedNamespace, command, catalogueOperation, example, id } from './builders.js';
import type { ConstraintSpec } from './types.js';

export const catalogueRead = 'Uses auth status host-bound bearer rules. The response shape is checked, then recursively masked like api output, so fields named like token, key, secret or credential (for example contextWindowTokens) are intentionally shown as █. Gateway error bodies are never displayed; --dry-run performs the same read.';

export const catalogueWrite = `Input, including any definition file, is validated before any profile or gateway access. --dry-run reads only an explicit definition file, sends no request, reads no profile or credential and creates nothing; it shows the masked requested method, path and body, unchecked by the gateway. A completed write prints the masked, shape-checked response; gateway error bodies are never displayed and nothing is retried. Ids and other public values are 1-512 characters without control or format characters, line separators or whitespace at either end; an --id is also never . or .., and is percent-encoded into the route. ${publicRequestSafety}`;

export const publication = 'The gateway republishes the catalogue for this change, which can take several seconds on a large catalogue; the request deadline is 30 seconds, and a timeout means the outcome is unknown.';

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

export const catalogueCommands = [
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
        description: `Read operator custom model declarations; requires catalogue.read and credentials.read. Valid entries show publicModelId, origin-only baseUrl (no private path), upstreamModelId, protocol, optional messages, headers, sessionHeader and price, listed and upstreamAuth (environment, custody, provider, pool or none). A dedicated pool also shows its ID. A model from a provider also shows provider and optional inputs; a model on your own server shows its server-owned qualification. Credential names are not shown. Qualification status is pending, testing, failed or enabled; it is not the runtime serving status. Isolated malformed entries instead show publicModelId, entryIndex, entryRevision and problem {code,message}, without declaration fields. ${catalogueRead}`,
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
        description: `With --provider, add a model a catalogue provider serves that the catalogue does not list: --provider-model is the provider's id for it and --id the id clients send. It is served through the provider's API and key, under the provider's id, as soon as it is saved; no test is needed. Create another provider declaration with its own price under the same gateway model ID to add a fallback. Client APIs use the provider's reviewed projections. The serving provider reports approved translation losses, and strict requests require a lossless route. Automatic selection prefers Messages, then Responses, then Chat Completions. It skips Messages when neither the call nor the declaration sets an output limit. Use --api to select one API explicitly. A call to a Messages provider needs an output limit on the request or a reviewed or configured limit. Set max_tokens on Messages, max_completion_tokens (or max_tokens) on Chat Completions, or max_output_tokens on Responses. Use --max-output-tokens to configure a default. Before saving, it reads models custom providers and stops, saying what to change, on an unknown or unavailable provider, an unserved --api, or a misplaced --max-output-tokens. Give each hosted declaration an explicit price with --free or both --price-input and --price-output. With rates, you can add --price-cached-input, --price-cache-write and --price-cache-write-long. A model the catalogue already serves on that provider is refused, naming the catalogue model. With --body-file, the file is one declaration object: either the same model from a provider ({"publicModelId","provider","upstreamModelId","price"} with optional protocol, messages {"maxOutputTokens"}, inputs ["image","file"] and listed), or a model on your own server: publicModelId, baseUrl, upstreamModelId and protocol (openai.chat-completions, openai.responses or anthropic.messages). A Messages server you run also requires messages {"apiVersion":"2023-06-01","maxOutputTokens":16384}. Set price to {"input":"1","output":"2"} or {"free":true}. Input, output and optional cachedInput, cacheWrite and cacheWriteLong are nonnegative decimal strings in USD per million tokens with up to six decimal places. Choose explicit free if both input and output rates are zero. A new model on your own server also needs a price. A cache rate left out is charged at the input rate, an hour-long write at the cache write rate. The first declaration defaults to listed, and adding a provider inherits the model's listing if listed is omitted. Use models custom visibility to change it. Optional credential is one of {"environment": NAME}, {"custody": NAME}, {"pool": ID}, or {"provider": ID}. Use models custom pools for dedicated pool IDs. A provider credential uses the provider's key or pool at its exact reviewed API address. baseUrl must be http(s) without userinfo, query or fragment; other URL, credential and rate rules remain the gateway's. A model on your own server is pending, not served, until qualification passes; never submit qualification: it is server-owned. Replies show origin-only baseUrl, protocol, optional provider, inputs, messages and price, listed, upstreamAuth and qualification; dry-run stays offline and shows the requested declaration without server evidence. ${publicationWrite} Example declaration: {"publicModelId":"synthetic/endpoint","baseUrl":"https://synthetic.invalid","upstreamModelId":"synthetic-upstream","protocol":"openai.chat-completions","price":{"input":"1","output":"2"}}.`,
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
        output: { version: 1, fields: [field('customModel', 'masked-custom-model', 'publicModelId, optional provider, origin-only baseUrl, upstreamModelId, protocol, price, optional inputs, messages, headers and sessionHeader, listed, upstreamAuth and, on your own server, server-owned pending qualification'), preview] },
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
