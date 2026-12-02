// The fields of a SQLite trace row that follow the spans it holds: its status,
// times and project. Each write settles them, so a span that is replaced or
// moves to another trace leaves nothing of its own behind; a scoped read
// checks a session's row against them, so one some other writer left stale
// is not listed. Each expression reads the row as `traces`.

const SPANS = 'FROM spans s WHERE s.trace_id = traces.id';

export const TRACE_FIELDS_FROM_SPANS = {
  status: `CASE WHEN EXISTS (SELECT 1 ${SPANS} AND s.status = 'error') THEN 'error' ELSE 'ok' END`,
  started_at: `(SELECT MIN(s.started_at) ${SPANS})`,
  ended_at: `(SELECT MAX(s.ended_at) ${SPANS})`,
  project_id: `(SELECT s.project_id ${SPANS} AND s.project_id IS NOT NULL ORDER BY s.started_at, s.id LIMIT 1)`,
  project_name: `(SELECT s.project_name ${SPANS} AND s.project_name IS NOT NULL ORDER BY s.started_at, s.id LIMIT 1)`,
} as const;

/** Whether the row agrees with its spans on every field above. */
export const TRACE_FIELDS_AGREE_SQL = `(traces.status = ${TRACE_FIELDS_FROM_SPANS.status} AND traces.started_at IS ${TRACE_FIELDS_FROM_SPANS.started_at} AND traces.ended_at IS ${TRACE_FIELDS_FROM_SPANS.ended_at} AND traces.project_id IS ${TRACE_FIELDS_FROM_SPANS.project_id} AND traces.project_name IS ${TRACE_FIELDS_FROM_SPANS.project_name})`;

/** Settles a trace's status, and, while it holds a span, its times and project. */
export const SETTLE_TRACE_SQL = [
  `UPDATE traces SET status = ${TRACE_FIELDS_FROM_SPANS.status} WHERE id = ?`,
  `UPDATE traces SET started_at = ${TRACE_FIELDS_FROM_SPANS.started_at}, ended_at = ${TRACE_FIELDS_FROM_SPANS.ended_at}, project_id = ${TRACE_FIELDS_FROM_SPANS.project_id}, project_name = ${TRACE_FIELDS_FROM_SPANS.project_name} WHERE id = ? AND EXISTS (SELECT 1 ${SPANS})`,
] as const;
