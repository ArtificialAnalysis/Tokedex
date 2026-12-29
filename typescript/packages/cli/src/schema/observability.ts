import { command, fixedHttp, field, enumeration, option, namespace } from './builders.js';
import { gatewayInfoMasking, gatewayInfoExamples, write } from './presets.js';
import { commandName } from '../command-name.js';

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

export const observedSafety = 'Filter values are at most 512 characters without control characters and are refused before any request if they contain the bearer or a registered gateway token prefix; they are never echoed. Only supplied filters are sent. Output is a validated projection under fixed names; anything unexpected in the reply fails with INVALID_RESPONSE. Values pass the same fail-closed masking as api, with aliases learned from the request and the whole raw reply, dropped fields included; masked values print as █. Key metadata in the gateway\'s own forms prints in clear as JSON fields: ULID key ids (keyId), key labels (master key, virtual key and 6 lowercase hex digits, or a key id), key fingerprints (key_ and 16 lowercase hex digits), key kinds, key display names (keyName), key directories as calls list describes, the key lists and counts of an access review in the gateway\'s exact summary shapes, whose entries are judged by their own field names, and key budget, rate and lifetime settings. Where a command offers --key-id, a ULID key id prints in its own request path; a key-like query parameter or name=value text anywhere else is secret. When the request, whole raw reply and output of one command together show more positions of a known or learned gateway token\'s random body than leave 128 bits unseen with its checksum known, 17 or more for tokedex_ik_, tokedex_mk_, tokedex_ss_, tokedex_iv_ and tokedex_rs_ tokens and 22 or more for tokedex_vk_ tokens, each position counted once and only in runs of 8 or more consecutive characters, also when spaces or other separators split a run, every value showing any of them prints as █, a key display name included. Pieces shorter than 8 characters are not counted, so this covers previews and accidental pastes, not a key deliberately split into short pieces. Any other string of 8 or more characters under a secret-like name, except an RFC 3339 timestamp or a gateway entity id, prints as █ wherever it appears; this over-masking is intentional. A cursor that masking would change is refused (INVALID_RESPONSE), because a masked cursor cannot be passed back. A reply too large to mask fails with OUTPUT_MASK_LIMIT (exit 7); retry with a smaller --limit. --dry-run still performs this read.';

export const pageCursor = (what: string) => option('cursor', `Opaque nextCursor from a previous ${what} page with the same filters; pass it as --cursor=<nextCursor>`);

export const pageLimit = () => option('limit', 'Page size; the gateway clamps it to 1..200 and defaults to 50', 'integer');

const traceFilters = [
  option('since', 'Only items starting at or after this instant', 'datetime'), option('until', 'Only items starting at or before this instant', 'datetime'),
  option('status', 'Status, such as ok or error'), option('provider', 'Provider id, passed through as given'), option('model', 'Model id, passed through as given'),
  option('agent', 'Agent name'), option('project', 'Project id'), option('tag', 'Tag'), option('search', 'Free-text search the gateway matches'),
  option('key-id', 'Attribution: public API key id'), option('user-id', 'Attribution: public user id'),
  option('workspace-id', 'Attribution: public workspace id'), option('request-id', 'Request id'),
];

const attributionNote = 'The attribution filters (--key-id, --user-id, --workspace-id, --request-id, and --sessions where offered) apply only with user management on; a gateway without it ignores parameters it does not know, so the reply is then unfiltered by them.';

export const tooLongNote = 'A value the CLI cannot print safely is withheld on its own and the rest of the reply still prints: text longer than 4096 characters, such as a tag, title, project, agent name or a client-chosen id, prints as [withheld: too long], and a trace, trajectory or request id containing a control character such as a TAB prints as [withheld: control character]. Masking still sees the full value. A withheld id cannot be looked up. A client can also send the marker text itself, which then reads the same as a withheld value.';

const pageWithheldNote = 'A nextCursor longer than 2048 characters (the gateway puts the last row\'s id in it) prints as [withheld: too long] while hasMore keeps the gateway\'s value; --cursor refuses the marker before any request, so page past that row with narrower --since and --until filters.';

export const auditWithheldNote = 'A value longer than 4096 characters prints as [withheld: too long] on its own while the rest prints, and masking still sees it.';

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

export const observability = namespace('observability', 'Read inference traces and calls, the store status and its switch', [traces, calls, observabilityStatus, observabilitySet], {
  description: `Read the gateway's inference observability store: traces (trajectories with their calls and timeline) and individual calls with their attribution. ${attributionNote} status reads the store's state (install-wide status.read); set saves the observability switch for the next restart (install-wide settings.manage).`,
  examples: [
    { command: `${commandName} observability traces list --limit 20 --json`, description: 'Read the newest traces' },
    { command: `${commandName} observability calls list --limit 20 --json`, description: 'Read the newest calls' },
  ], related: ['observability traces --help', 'observability calls --help', 'audit --help'],
});
