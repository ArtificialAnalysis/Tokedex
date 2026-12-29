import { maskedRead, publicRequestSafety, maskedWrite } from './presets.js';
import { option, field, command, catalogueOperation, example, fixedHttp, namespace } from './builders.js';
import { commandName } from '../command-name.js';
import type { CommandNode, OptionSpec } from './types.js';

export const workspaceRead = `Uses auth status host-bound bearer rules; the gateway decides what this credential may read, and the CLI enforces no permission itself. --dry-run still performs this read. ${maskedRead} Key ids and names, an access review's key summaries, and budget, rate and lifetime settings in the gateway's own shapes print in clear unless they show too much of a token body. Other values the reply carries under key-like names (such as the source guardrail of a limit the guardrail sets, which masks key-preview adjustment reasons naming it) are learned as aliases, so matching public values may print as █ too. ${publicRequestSafety}`;

export const workspaceWrite = `Uses auth status host-bound bearer rules; the gateway authorizes and validates every change, and the CLI enforces no permission itself. Only the options you supply are sent. Structured inputs are inline JSON options, never files or stdin, whose object keys must be the gateway's field names for that option: a layer's models, maxKeyLifetimeDays, keyRpmMax and keyBudgetMax, and a budget's window and limit. Invalid local input is refused before any profile, credential or gateway access. --dry-run sends no request and reads no profile, credential, stdin or file; it shows only a local preview of the requested method, path and body, without current state, review or gateway checks. One request, never retried. ${maskedWrite} Outside a --dry-run preview, key ids and names, a review's key summaries, and budgets ({"window": day, week, month or total, "limit": a USD amount}) and rate and lifetime settings in the gateway's own shapes print in clear unless they show too much of a token body. Other values sent or returned under key-like names (such as a budget in any other shape, or the source guardrail of a limit the guardrail sets, which masks the review kind) are learned as aliases, so matching public values may print as █ too. A --dry-run preview shows --key-budget-default and a layer's keyBudgetMax, and any string a layer holds under a key-like name, as █; a layer's number and null limits usually print as sent, but a number sharing digits with a whole-number budget limit prints as █ (write limits with a decimal point). ${publicRequestSafety}`;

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

export const stagedApproval = `A token may stage a change; only a person may apply it. The gateway stages a change only from your own personal access token (from auth login), which holds idp_bindings.stage wherever you may bind groups, never from an admin key, and applies nothing until you approve it in the dashboard. The command prints the gateway's /approve page and, on its own line, a code: open the page, type the code, read the change, confirm it's you and approve. Only enter a code that your own terminal shows you. It then prints the staged id and waits until the code expires, 10 minutes, for how the change ends: ${stagedOutcomes} --no-wait returns once the change is staged; staged-changes wait reads how it ends, and staged-changes cancel withdraws it. --no-browser prints the page without opening it. --dry-run sends nothing, opens no browser and reads no profile or credential. An edit that would bind a group as Admin, or change an Admin binding's budget, is refused with STAGED_EDIT_ADMIN (exit 4); removing an Admin binding, or lowering it to another role, is staged. An edit binding a role that grants more than you hold is refused with STAGED_EDIT_NOT_PERMITTED (exit 4). A refusal names the edit it refused, such as edits[1].remove[0]. ${stagedMasking}`;

export const workspaces = namespace('workspaces', 'Manage workspaces, their policy and spend', [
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

export const idpBindings = namespace('idp-bindings', 'Stage IdP group binding edits across workspaces for you to approve', [
  command('idp-bindings stage', 'Stage a batch of binding edits as one approval', [
    option('file', 'Batch file: UTF-8 JSON {"op":"idp_bindings","edits":[...]}, at most 1 MiB; - reads stdin', 'path', true), ...stagedFlags], {
    description: `Stage one batch of binding edits across workspaces, approved together with one sign-in. The file is the gateway's stage body: {"op":"idp_bindings","edits":[...]}, where each edit names one workspace once, as {"workspaceId","add":[{"providerId","group","role","budget"}],"remove":[{"providerId","group"}]} or {"workspaceId","bindings":[...]} to replace its list. The gateway resolves each edit against the workspace as it is now, refuses one that changes nothing (NO_CHANGE, exit 6), and refuses a batch over its size limit (BATCH_TOO_LARGE, exit 2). The file is validated before any profile or gateway access, and --dry-run reads it. ${stagedApproval}`,
    operation: stagedOperation('idp-bindings stage'),
    examples: example('idp-bindings stage', '--file edits.json', 'Stage a batch, then approve it in the browser'),
    output: stagedOutput,
  }),
], { description: `Stage identity-provider group binding edits across several workspaces as one approval. For one workspace, workspaces idp-bindings add, remove and set stage a batch of one. ${stagedApproval}` });

export const stagedChanges = namespace('staged-changes', 'Wait for or cancel a change you staged', [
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
