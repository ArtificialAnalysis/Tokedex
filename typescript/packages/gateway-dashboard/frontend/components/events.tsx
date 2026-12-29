import { useRouter } from "next/router";
import { useEffect, useId, useState } from "react";
import * as client from "../../src/client.js";
import type {
  ControlEvent,
  ControlStatus,
} from "../../src/control-events-dto.js";
import {
  CONTROL_CORE_VOCABULARY,
  CONTROL_EVENT_CATEGORIES,
  CONTROL_OPERATIONAL_EVENT_TYPES,
  CONTROL_TERMINAL_OUTCOMES,
  USER_MANAGEMENT_VOCABULARY,
} from "../../src/control-events-validate.js";
import { replaceQuery, useAddressText } from "./address.js";
import { useGateway } from "./gateway.js";
import { DocumentationLink } from "./documentation-link.js";
import { soloVocabularyViolations } from "../../src/user-management/shared.js";
import { ALL_WORKSPACES } from "../../src/user-management/workspaces.js";
import { ActorLabel } from "./user-management/actor-label.js";
import { useWorkspaceScope } from "./user-management/workspace-scope.js";
import { displayName } from "./user-management/workspaces/data.js";
import { useUserManagement, type UserManagementValue } from "./user-management/features.js";
import {
  Drawer,
  Empty,
  ErrorMessage,
  Loading,
  PageHead,
  Stats,
  Tabs,
} from "./common.js";
import {
  KeyValues,
  Raw,
  SmallTable,
  TimeRange,
  rangeWindow,
} from "./observability/parts.js";

// The filters offer the core vocabulary: on a gateway without user management
// (the Python and Rust gateways), the Events tab stays as it was. With it,
// User Management's vocabulary joins them, less what a solo install must not
// read.
const filters = [
  ["category", "Category", CONTROL_EVENT_CATEGORIES],
  [
    "eventType",
    "Event type",
    [
      ...CONTROL_CORE_VOCABULARY.auditEventTypes,
      ...CONTROL_OPERATIONAL_EVENT_TYPES,
    ],
  ],
  ["action", "Action", CONTROL_CORE_VOCABULARY.actions],
  ["outcome", "Outcome", CONTROL_TERMINAL_OUTCOMES],
  ["resourceType", "Resource type", CONTROL_CORE_VOCABULARY.resourceTypes],
] as const;
type FilterSpec = readonly [string, string, readonly string[]];

function filtersFor(um: UserManagementValue | null): readonly FilterSpec[] {
  if (um === null) return filters;
  // A solo install has no approvals, roles or policies to filter by, and
  // reads none of their words, not even inside an identifier.
  const joined = (core: readonly string[], userManagement: readonly string[]) =>
    [...core, ...userManagement].filter((value) => um.tier !== "solo" || soloVocabularyViolations(value.replace(/[._]/g, " ")).length === 0);
  return [
    ["category", "Category", CONTROL_EVENT_CATEGORIES],
    ["eventType", "Event type", joined([...CONTROL_CORE_VOCABULARY.auditEventTypes, ...CONTROL_OPERATIONAL_EVENT_TYPES], USER_MANAGEMENT_VOCABULARY.auditEventTypes)],
    ["action", "Action", joined(CONTROL_CORE_VOCABULARY.actions, USER_MANAGEMENT_VOCABULARY.actions)],
    ["outcome", "Outcome", CONTROL_TERMINAL_OUTCOMES],
    ["resourceType", "Resource type", joined(CONTROL_CORE_VOCABULARY.resourceTypes, USER_MANAGEMENT_VOCABULARY.resourceTypes)],
  ];
}
const short = (id?: string | null) =>
  !id ? "—" : id.length > 22 ? id.slice(0, 20) + "…" : id;
function data(event: ControlEvent): Record<string, unknown> {
  return event.data as Record<string, unknown>;
}
function outcome(event: ControlEvent) {
  return String(data(event).outcome ?? "");
}
function Outcome({ event }: { event: ControlEvent }) {
  const value = outcome(event);
  return value ? (
    <span
      className={`chip chip-${value === "committed" ? "ok" : value === "failed" || value === "rejected" ? "err" : "warn"}`}
    >
      {value}
    </span>
  ) : (
    <>—</>
  );
}
function changed(event: ControlEvent) {
  const value = data(event).changedFields;
  return Array.isArray(value) ? value.map(String) : [];
}
function Fingerprint({ id }: { id?: string | null }) {
  return (
    <span
      className="mono"
      title="Redacted HMAC fingerprint; never the credential or raw identity."
    >
      {short(id)}
    </span>
  );
}

export function Events() {
  const emptyId = useId();
  const router = useRouter();
  const { sessionKey, request } = useGateway();
  const um = useUserManagement();
  const shownFilters = filtersFor(um);
  const q = (key: string) =>
    typeof router.query[key] === "string" ? (router.query[key] as string) : "";
  const [view, setView] = useState<client.ControlEventListView | null>(null);
  const [status, setStatus] = useState<ControlStatus | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [cursor, setCursor] = useState<string | undefined>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  // The organisation's log, narrowed to one workspace's changes by its own
  // `workspace` parameter: the sidebar's selector does not filter it.
  const scope = useWorkspaceScope();
  const workspaces = scope?.data.workspaces ?? [];
  const filterKey = JSON.stringify([
    q("range"),
    q("workspace"),
    ...filters.map(([key]) => q(key)),
    q("resourceId"),
    q("operationId"),
  ]);
  const query = (changes: Record<string, string>) => void replaceQuery(changes);
  const resourceId = useAddressText(q("resourceId"));
  const reload = () => setRevision((v) => v + 1);
  useEffect(() => {
    setCursor(undefined);
    setPrevious([]);
  }, [filterKey]);
  useEffect(() => {
    const abort = new AbortController();
    if (!sessionKey || !router.isReady) {
      setView(null);
      setStatus(null);
      return;
    }
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const health = client.parseControlStatus(
          await request(client.controlStatusRequest(), abort.signal),
        );
        if (!abort.signal.aborted) setStatus(health);
        const response = await request(
          client.controlEventsRequest({
            ...rangeWindow(q("range") || "all"),
            category: q("category"),
            eventType: q("eventType"),
            action: q("action"),
            outcome: q("outcome"),
            resourceType: q("resourceType"),
            resourceId: q("resourceId"),
            operationId: q("operationId"),
            workspaceId: q("workspace") || undefined,
            cursor,
            limit: 50,
          }),
          abort.signal,
        );
        const parsed = client.parseControlEventList(response);
        if (!abort.signal.aborted) setView(parsed);
      } catch (e) {
        if (!abort.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [sessionKey, request, router.isReady, filterKey, cursor, revision]);
  const banner =
    status?.unsafeOverride || status?.mode === "off"
      ? "Audit journal disabled by an unsafe operator override — privileged mutations are unaudited (and the API keeps them read-only). Enable the journal to restore audited control mutations."
      : status?.writer.conflict
        ? `Another process holds the single-writer lock${status.writer.ownerLanguage ? ` (held by a ${status.writer.ownerLanguage} process)` : ""} — control mutations are read-only here until it releases.`
        : status && (status.local === "degraded" || !status.mutationReady)
          ? "Control-event journal degraded — some events may be delayed or dropped, and mutations may be temporarily read-only."
          : "";
  return (
    <div id="page-events" className="page">
      <PageHead
        title="Audit log"
        workspaceContext={{ id: q("workspace") || ALL_WORKSPACES }}
        actions={
          <>
            <DocumentationLink slug="recording-and-retention" anchor="audit-log">Audit log guide</DocumentationLink>
            <TimeRange
              value={q("range") || "all"}
              onChange={(range) => query({ range })}
            />
            <button
              className="btn btn-secondary"
              disabled={loading}
              onClick={reload}
            >
              Refresh
            </button>
          </>
        }
      >
        Control-plane audit &amp; operational journal.
      </PageHead>
      <>
          {banner && (
            <div
              className={`obs-banner ${status?.unsafeOverride || status?.writer.conflict || status?.mode === "off" ? "danger" : ""}`}
              role="status"
            >
              {banner}
            </div>
          )}
          {status && (
            <Stats
              values={[
                ["Mode", status.mode],
                ["Journal health", status.local],
                [
                  "Retained seq",
                  status.journal.retainedFromSequence == null
                    ? "—"
                    : `${status.journal.retainedFromSequence}–${status.journal.retainedToSequence}`,
                ],
                [
                  um !== null ? "Audit backlog" : "Audit queue",
                  `${status.queues.auditQueueDepth} / ${status.queues.auditQueueCapacity}`,
                ],
                ["Dropped (ops)", status.queues.droppedOperational],
              ]}
            />
          )}
          <div className="toolbar toolbar-spaced">
            {workspaces.length > 1 && scope !== null && (
              <div className="select">
                <select
                  className="input"
                  aria-label="Workspace"
                  value={q("workspace")}
                  onChange={(e) => query({ workspace: e.target.value })}
                >
                  <option value="">All workspaces</option>
                  {workspaces.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {displayName(workspace, scope.data.flags)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {shownFilters.map(([key, label, options]) => (
              <div className="select" key={key}>
                <select
                  className="input"
                  aria-label={label}
                  value={q(key)}
                  onChange={(e) => query({ [key]: e.target.value })}
                >
                  <option value="">
                    All{" "}
                    {label === "Category"
                      ? "categories"
                      : `${label.toLowerCase()}s`}
                  </option>
                  {options.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              </div>
            ))}
            <input
              className="input input-narrow"
              aria-label="Resource ID"
              placeholder="Resource ID"
              value={resourceId.value}
              onChange={(e) => {
                resourceId.change(e.target.value);
                resourceId.wrote(e.target.value, replaceQuery({ resourceId: e.target.value }));
              }}
            />
            <button
              className="btn btn-ghost"
              onClick={() =>
                query(
                  Object.fromEntries([
                    ...filters.map(([key]) => [key, ""]),
                    ["resourceId", ""],
                    ["operationId", ""],
                    ["workspace", ""],
                    ["range", "all"],
                  ]),
                )
              }
            >
              Clear filters
            </button>
          </div>
          <ErrorMessage error={error} retry={reload} />
          {loading && !view ? (
            <Loading />
          ) : (
            <div className="card">
              <div className="tbl-scroll">
                <table className={`tbl ${loading ? "dimmed" : ""}`} aria-describedby={!view?.data.length ? emptyId : undefined}>
                  <thead>
                    <tr>
                      {[
                        "Occurred",
                        "Category",
                        "Event type",
                        "Action",
                        "Resource",
                        "Outcome",
                        "Actor",
                        "Changed fields",
                      ].map((h) => (
                        <th key={h}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {view?.data.map((event) => (
                      <tr
                        key={event.eventId}
                        className="clickable"
                        tabIndex={0}
                        onClick={() => query({ event: event.eventId })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            query({ event: event.eventId });
                          }
                        }}
                      >
                        <td title={client.formatAbsoluteDate(event.occurredAt)}>
                          {client.formatRelativeDate(
                            event.occurredAt,
                            Date.now(),
                          )}
                        </td>
                        <td>
                          <span
                            className={`chip ${event.category === "audit" ? "chip-accent" : ""}`}
                          >
                            {event.category}
                          </span>
                        </td>
                        <td className="mono">{event.eventType}</td>
                        {/* Actions and resource types are identifiers (`workspace.create`), not
                            prose: code, which a solo install's vocabulary check reads as data. */}
                        <td>
                          <code className="mono">{String(data(event).action ?? "—")}</code>
                        </td>
                        <td>
                          {event.resource ? (
                            <>
                              <code className="mono">{event.resource.type}</code> · {short(event.resource.id)}
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          <Outcome event={event} />
                        </td>
                        <td>
                          {um !== null ? <ActorLabel kind={event.actor.kind} id={event.actor.id} /> : <Fingerprint id={event.actor.id} />}
                        </td>
                        <td>
                          {changed(event).map((field) => (
                            <span key={field} className="tag">
                              {field}
                            </span>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!view?.data.length && (
                <div id={emptyId} className="tbl-empty">
                  <Empty title="No events in this window">
                    Control-plane changes appear here. Adjust the filters
                    or refresh.
                  </Empty>
                </div>
              )}
              {view?.earliest === null && view?.hasMore && (
                <div className="tbl-cap">
                  Older events may have been pruned from the retained window.
                </div>
              )}
            </div>
          )}
          <div className="pager">
            <span>{view?.data.length ?? 0} loaded</span>
            <button
              className="btn btn-secondary"
              disabled={!previous.length || loading}
              onClick={() => {
                setCursor(previous.at(-1));
                setPrevious(previous.slice(0, -1));
              }}
            >
              Previous
            </button>
            <button
              className="btn btn-secondary"
              disabled={!view?.hasMore || loading}
              onClick={() => {
                setPrevious([...previous, cursor]);
                setCursor(view?.next ?? undefined);
              }}
            >
              Next
            </button>
          </div>
      </>
      {q("event") && sessionKey && (
        <EventDrawer id={q("event")} onClose={() => query({ event: "" })} />
      )}
    </div>
  );
}
type EventLoad<T> =
  | { status: "loading" }
  | { status: "success"; data: T }
  | { status: "error"; error: string };

function EventDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { request } = useGateway();
  const um = useUserManagement();
  const [detail, setDetail] = useState<EventLoad<ControlEvent>>({
    status: "loading",
  });
  const [timeline, setTimeline] = useState<EventLoad<readonly ControlEvent[]>>({
    status: "loading",
  });
  const event = detail.status === "success" ? detail.data : null;
  const [tab, setTab] = useState("Summary");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setDetail({ status: "loading" });
    setTimeline({ status: "loading" });
    void request(client.controlEventDetailRequest(id), abort.signal)
      .then(client.parseControlEvent)
      .then((value) => {
        if (!abort.signal.aborted)
          setDetail({ status: "success", data: value });
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted)
          setDetail({ status: "error", error: e instanceof Error ? e.message : 'The request failed.' });
      });
    return () => abort.abort();
  }, [id, request, revision]);
  useEffect(() => {
    if (tab !== "Timeline" || !event || timeline.status !== "loading") return;
    const abort = new AbortController();
    if (!event.correlation.operationId) {
      setTimeline({ status: "success", data: [] });
      return;
    }
    void request(
      client.controlEventsRequest({
        operationId: event.correlation.operationId,
        limit: 200,
      }),
      abort.signal,
    )
      .then(client.parseControlEventList)
      .then((view) => {
        if (!abort.signal.aborted)
          setTimeline({
            status: "success",
            data: [...view.data].sort((a, b) => a.sequence - b.sequence),
          });
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted)
          setTimeline({ status: "error", error: e instanceof Error ? e.message : 'The request failed.' });
      });
    return () => abort.abort();
  }, [event, tab, timeline.status, request]);
  return (
    <Drawer title="Event details" subtitle={id} onClose={onClose} wide>
      <Tabs
        values={["Summary", "Timeline", "Raw"]}
        active={tab}
        onChange={setTab}
      />
      <ErrorMessage
        error={detail.status === "error" ? detail.error : ""}
        retry={() => setRevision((v) => v + 1)}
      />
      {detail.status === "loading" ? (
        <Loading />
      ) : (
        event && (
          <>
            {tab === "Summary" && (
              <KeyValues
                values={[
                  ["Event type", event.eventType],
                  ["Category", event.category],
                  ["Severity", event.severity],
                  ["Source", event.source],
                  ["Occurred", client.formatAbsoluteDate(event.occurredAt)],
                  ["Recorded", client.formatAbsoluteDate(event.recordedAt)],
                  ["Sequence", event.sequence],
                  [
                    "Actor",
                    um !== null ? (
                      <ActorLabel kind={event.actor.kind} id={event.actor.id} />
                    ) : (
                      <>
                        {event.actor.kind} · <Fingerprint id={event.actor.id} />
                      </>
                    ),
                  ],
                  [
                    "Resource",
                    event.resource ? (
                      <>
                        <code className="mono">{event.resource.type}</code> · {event.resource.id}
                      </>
                    ) : (
                      "—"
                    ),
                  ],
                  ["Action", <code className="mono">{String(data(event).action ?? "—")}</code>],
                  ["Outcome", <Outcome event={event} />],
                  ["Reason code", String(data(event).reasonCode ?? "—")],
                  [
                    "Changed fields",
                    changed(event).map((field) => (
                      <span key={field} className="tag">
                        {field}
                      </span>
                    )),
                  ],
                  [
                    "Revisions",
                    Object.entries(event.revisions ?? {})
                      .map(([key, value]) => `${key} ${short(value)}`)
                      .join(" → "),
                  ],
                  ["Operation id", event.correlation.operationId],
                  ["Request id", event.correlation.requestId],
                  ["Caused by", short(event.correlation.causationEventId)],
                ]}
              />
            )}
            {tab === "Timeline" &&
              (timeline.status === "loading" ? (
                <Loading />
              ) : timeline.status === "error" ? (
                <ErrorMessage
                  error={timeline.error}
                  retry={() => setTimeline({ status: "loading" })}
                />
              ) : (
                <SmallTable
                  title={`Operation ${short(event.correlation.operationId)}`}
                  headers={["Seq", "At", "Event type", "Outcome / stage"]}
                  rows={timeline.data.map((e) => [
                    e.sequence,
                    client.formatAbsoluteDate(e.occurredAt),
                    e.eventType,
                    outcome(e) || String(data(e).stage ?? ""),
                  ])}
                />
              ))}
            {tab === "Raw" && <Raw value={event} />}
          </>
        )
      )}
    </Drawer>
  );
}
