import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ReplayFallback } from "../mock/types.ts";

/**
 * Which ModelGroup members could never have served a cell.
 *
 * With their admissions diagnostic on, both gateway variants log, for every
 * ModelGroup request, a digest of what admission read (method, path,
 * fidelity policy and body bytes) and whether each candidate admitted it,
 * with a closed code where one refused. Each cell's request-budget proxy
 * computes the same digest for every request it forwards. Joining the two
 * tells the suite which members no request the cell sent admitted, so a
 * replay of their recordings was never possible and the cell's predicted
 * replay fallbacks can drop them. A request the target served with no
 * record is a named error on the cell's row, never a guess. Responses carry
 * no request id to join on; once one ships, the join moves to it.
 */

const ADMISSION_LOG_ENV = "AA_ROUTER_INTEGRATION_ADMISSION_LOG";
/** How long a cell waits for the gateways' records of the requests it sent. */
const ADMISSION_WAIT_MS = 2_000;
const ADMISSION_POLL_MS = 50;

type Admission = { groupId: string; admitted: boolean; code?: string };
/** One ModelGroup request as a gateway logged it. */
type AdmissionRecord = {
  requestDigest: string;
  admissions: readonly Admission[];
};
/** One request a cell's client sent the target, as its proxy forwarded it. */
type SentRequest = {
  method: string;
  path: string;
  /** The admission digest the gateway variants compute for this request. */
  digest: string;
  /** The target's status, once it answered. */
  status?: number;
  /** When the proxy took the request, and when its answer's head arrived. */
  sentAt?: number;
  answeredAt?: number;
  /**
   * Whether the replay double saw a provider exchange for one of the cell's
   * candidates while the request was in flight; undefined when unknown.
   */
  reachedProvider?: boolean;
};

const EXCHANGE_LEDGER_ENV = "AA_ROUTER_INTEGRATION_EXCHANGE_LEDGER";
/** The replay double's `GET /_ledger/<id>` id for its exchange log. */
const EXCHANGE_LEDGER_ID = "exchanges";

/** One provider exchange the replay double saw, when it arrived. */
type ProviderExchange = { at: number; model: string };

/** The replay double's log of every provider exchange it saw. */
function createExchangeLedger(now = Date.now) {
  const exchanges: ProviderExchange[] = [];
  return {
    record: (request: { model?: string | undefined }) => {
      exchanges.push({ at: now(), model: request.model ?? "" });
    },
    entries: () => [...exchanges],
  };
}

/** The double's exchange log, or undefined when it cannot be read. */
async function readProviderExchanges(origin: string | undefined) {
  if (origin === undefined) return undefined;
  try {
    const response = await fetch(`${origin}/_ledger/${EXCHANGE_LEDGER_ID}`);
    const value: unknown = await response.json();
    if (!response.ok || !Array.isArray(value)) return undefined;
    return (value as unknown[]).every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as ProviderExchange).at === "number" &&
        typeof (entry as ProviderExchange).model === "string",
    )
      ? (value as ProviderExchange[])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a provider exchange for one of `models` arrived while `request`
 * was in flight, or undefined without the times or the log. The run holds
 * a joined cell's candidate models exclusively, so no other cell's exchange
 * falls in the window.
 */
function reachedProvider(
  request: SentRequest,
  exchanges: readonly ProviderExchange[] | undefined,
  models: ReadonlySet<string>,
) {
  const { sentAt, answeredAt } = request;
  if (
    exchanges === undefined ||
    sentAt === undefined ||
    answeredAt === undefined
  ) {
    return undefined;
  }
  return exchanges.some(
    (exchange) =>
      models.has(exchange.model) &&
      sentAt <= exchange.at &&
      exchange.at <= answeredAt,
  );
}

const DIGEST = /^[0-9a-f]{64}$/u;
const GROUP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
// A closed admission code: an underscored one such as fidelity_unsupported,
// or a public reason such as reasoning-summary-unadmitted.
const CODE = /^[a-z][a-z0-9_-]{0,63}$/u;

/**
 * The admission digest of a request: sha256 over its method, path, the
 * fidelity header as the gateway variants parse it (trimmed, empty when absent) and
 * its body bytes, each part but the body ended by a newline.
 */
function admissionDigest(
  method: string,
  path: string,
  fidelityHeader: string | string[] | undefined,
  body: readonly Uint8Array[],
) {
  const header = Array.isArray(fidelityHeader)
    ? fidelityHeader.join(", ")
    : fidelityHeader;
  const hash = createHash("sha256").update(
    `${method}\n${path.split("?", 1)[0] ?? ""}\n${header?.trim() ?? ""}\n`,
  );
  for (const chunk of body) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * A record from closed fields only, or undefined when any field is off
 * shape. A dropped record reads as a missing one.
 */
function admissionRecord(
  digest: unknown,
  admissions: unknown,
  keys: { groupId: string; admitted: string; code: string },
): AdmissionRecord | undefined {
  if (
    typeof digest !== "string" ||
    !DIGEST.test(digest) ||
    !Array.isArray(admissions)
  ) {
    return undefined;
  }
  const parsed: Admission[] = [];
  for (const entry of admissions as unknown[]) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const fields = entry as Record<string, unknown>;
    const groupId = fields[keys.groupId];
    const admitted = fields[keys.admitted];
    const code = fields[keys.code];
    if (
      typeof groupId !== "string" ||
      !GROUP_ID.test(groupId) ||
      typeof admitted !== "boolean" ||
      (code !== undefined && (typeof code !== "string" || !CODE.test(code)))
    ) {
      return undefined;
    }
    parsed.push({
      groupId,
      admitted,
      ...(typeof code === "string" ? { code } : {}),
    });
  }
  return { requestDigest: digest, admissions: parsed };
}

const CAMEL = { groupId: "groupId", admitted: "admitted", code: "code" };

/** The record a compiled gateway log entry carries, if any. */
function admissionRecordFromGatewayEntry(entry: object) {
  const fields = entry as Record<string, unknown>;
  if (fields.requestDigest === undefined) return undefined;
  return admissionRecord(
    fields.requestDigest,
    fields.modelGroupAdmissions,
    CAMEL,
  );
}

const WORKER_MARKER = '{"aa_model_group_admissions":1';
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu;

/** The record a line of the Worker's output carries, if any. */
function admissionRecordFromWorkerLine(line: string) {
  const plain = line.replace(ANSI_ESCAPE, "");
  const start = plain.indexOf(WORKER_MARKER);
  if (start < 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(plain.slice(start).trim());
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  return admissionRecord(fields.request_digest, fields.admissions, {
    groupId: "group_id",
    admitted: "admitted",
    code: "code",
  });
}

/** Appends one record to the run's admission log. */
function appendAdmissionRecord(path: string, record: AdmissionRecord) {
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/**
 * A listener for the Worker process's output that appends each admission
 * line it carries to the run's log. Only the record's closed fields are
 * written, never the line itself.
 */
function workerAdmissionSink(path: string) {
  let pending = "";
  return (chunk: unknown) => {
    pending += String(chunk);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const record = admissionRecordFromWorkerLine(line);
      if (record !== undefined) appendAdmissionRecord(path, record);
    }
  };
}

async function readAdmissionLog(path: string) {
  const text = await readFile(path, "utf8").catch(() => "");
  const records: AdmissionRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      const record = admissionRecord(
        value.requestDigest,
        value.admissions,
        CAMEL,
      );
      if (record !== undefined) records.push(record);
    } catch {
      // A line cut short by a concurrent append reads as missing.
    }
  }
  return records;
}

/** Whether a request can reach ModelGroup admission: a token count cannot. */
function admissionBearing(request: SentRequest) {
  const path = request.path.split("?", 1)[0] ?? "";
  return request.method === "POST" && !path.endsWith("/count_tokens");
}

/**
 * Whether the target served the request: anything but a 4xx answer the
 * replay double shows reached no provider. A gateway can refuse before
 * admission with a 4xx, but a provider's 4xx is relayed after it, with no
 * serving-deployment header. A served request must have a record.
 */
function served(request: SentRequest) {
  return (
    request.status === undefined ||
    request.status < 400 ||
    request.status >= 500 ||
    request.reachedProvider !== false
  );
}

function recordsByDigest(records: readonly AdmissionRecord[]) {
  const byDigest = new Map<string, AdmissionRecord[]>();
  for (const record of records) {
    byDigest.set(record.requestDigest, [
      ...(byDigest.get(record.requestDigest) ?? []),
      record,
    ]);
  }
  return byDigest;
}

/** The requests that could reach admission the log holds too few records for. */
function unrecordedRequests(
  sent: readonly SentRequest[],
  records: readonly AdmissionRecord[],
) {
  const logged = recordsByDigest(records);
  const seen = new Map<string, number>();
  return sent.filter(admissionBearing).filter((request) => {
    const count = (seen.get(request.digest) ?? 0) + 1;
    seen.set(request.digest, count);
    return (logged.get(request.digest)?.length ?? 0) < count;
  });
}

/**
 * The run's admission records once the log holds one for every request the
 * cell sent that could reach admission, or whatever it holds when the wait
 * runs out.
 */
async function awaitAdmissions(
  path: string,
  sent: readonly SentRequest[],
  {
    waitMs = ADMISSION_WAIT_MS,
    pollMs = ADMISSION_POLL_MS,
    now = Date.now,
    sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const deadline = now() + waitMs;
  for (;;) {
    const records = await readAdmissionLog(path);
    if (unrecordedRequests(sent, records).length === 0 || now() >= deadline) {
      return records;
    }
    await sleep(pollMs);
  }
}

/** What joining a cell's requests to the gateways' admission records found. */
type AdmissionJoin =
  | {
      outcome: "joined";
      /** The requests the cell sent that reached admission. */
      requests: number;
      /** The candidates no record of those requests admits. */
      unadmitted: readonly string[];
      /** 4xx answers with no record: refused before admission. */
      refusedBeforeAdmission?: number;
    }
  | { outcome: "no_evidence"; requests: number }
  | { outcome: "error"; requests: number; error: string };

/**
 * The candidates no admission record of the cell's requests admits, or the
 * error that stops the join. Every served request must have a record. A 4xx
 * answer still without one once the wait is over, and that reached no
 * provider, was refused before admission, so it reached no candidate and
 * leaves the join; with no
 * recorded request left there is no evidence, and nothing is dropped. A
 * record may leave a candidate out: on a continuation turn pinned to one
 * member the engine evaluates only that member. A candidate no record
 * admits could not have served any of the cell's requests.
 */
function admissionJoin(
  candidates: readonly string[],
  sent: readonly SentRequest[],
  records: readonly AdmissionRecord[],
): AdmissionJoin {
  const bearing = sent.filter(admissionBearing);
  const requests = bearing.length;
  const unrecorded = unrecordedRequests(sent, records);
  const missing = unrecorded.filter(served);
  if (missing.length > 0) {
    return {
      outcome: "error",
      requests,
      error: `${String(missing.length)} of the ${String(requests)} requests the cell sent that could reach ModelGroup admission have no admission record: ${missing
        .map(
          (request) =>
            `${request.method} ${request.path} (${request.status === undefined ? "no answer" : String(request.status)}, digest ${request.digest.slice(0, 12)})`,
        )
        .join(", ")}`,
    };
  }
  const reached = requests - unrecorded.length;
  if (reached === 0) {
    return { outcome: "no_evidence", requests };
  }
  const logged = recordsByDigest(records);
  const admitted = new Set(
    bearing.flatMap((request) =>
      (logged.get(request.digest) ?? []).flatMap((record) =>
        record.admissions
          .filter((admission) => admission.admitted)
          .map((admission) => admission.groupId),
      ),
    ),
  );
  return {
    outcome: "joined",
    requests: reached,
    unadmitted: candidates.filter((groupId) => !admitted.has(groupId)),
    ...(unrecorded.length === 0
      ? {}
      : { refusedBeforeAdmission: unrecorded.length }),
  };
}

/**
 * The predicted fallbacks without the models only unadmitted candidates
 * could have reached. A model another candidate also reaches stays.
 */
function admittedReplayFallback(
  fallback: readonly ReplayFallback[],
  candidates: readonly {
    groupId: string;
    upstreamModelIds: readonly string[];
  }[],
  unadmitted: ReadonlySet<string>,
) {
  const kept = new Set(
    candidates
      .filter((candidate) => !unadmitted.has(candidate.groupId))
      .flatMap((candidate) => candidate.upstreamModelIds),
  );
  const unreachable = new Set(
    candidates
      .filter((candidate) => unadmitted.has(candidate.groupId))
      .flatMap((candidate) => candidate.upstreamModelIds)
      .filter((model) => !kept.has(model)),
  );
  return fallback.filter((entry) => !unreachable.has(entry.requested_model));
}

export type { AdmissionJoin, AdmissionRecord, ProviderExchange, SentRequest };
export {
  ADMISSION_LOG_ENV,
  EXCHANGE_LEDGER_ENV,
  EXCHANGE_LEDGER_ID,
  createExchangeLedger,
  reachedProvider,
  readProviderExchanges,
  admissionDigest,
  admissionJoin,
  admissionRecordFromGatewayEntry,
  admissionRecordFromWorkerLine,
  admittedReplayFallback,
  appendAdmissionRecord,
  awaitAdmissions,
  readAdmissionLog,
  workerAdmissionSink,
};
