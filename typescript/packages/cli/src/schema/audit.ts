import { command, fixedHttp, field, option, namespace, enumeration } from './builders.js';
import { gatewayInfoMasking, gatewayInfoExamples } from './presets.js';
import { pageLimit, pageCursor, auditWithheldNote, observedSafety } from './observability.js';
import { commandName } from '../command-name.js';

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

export const eventSafety = 'Each event is projected under fixed names: envelope ids, times, category, severity, source, node, scope, actor (kind, id, auth method; the credential id is withheld), correlation, resource, revisions, and data as an array of { field, value } from a fixed list of the gateway\'s data field names; unknown data fields and idempotency key hashes are withheld. A value is a string, number, boolean, null or list of strings, except staged: the staged change an approved batch applied, as { id, by: { keyId }, workspaceIds, edits }, each edit with its workspaceId, change (added, changed or removed), providerId, group, role, budget and before. The approval events control.approval.requested and control.approval.resolved carry stagedId, operation, keyId and either workspaceIds and editCount or outcome.';

const vocabularyFilter = (name: string, description: string) => option(name, `${description}; the gateway's lowercase name (a letter, then up to 127 lowercase letters, digits, dots or underscores)`);

export const audit = namespace('audit', "Read and follow the audit log (the dashboard's Events tab)", [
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
