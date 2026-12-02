import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { RESULT_CLASSIFICATIONS } from "./classify.ts";
import type { EvidenceRow, RunManifest } from "./types.ts";

const SECRET_PATTERNS = Object.freeze([
  /aar_dev_np\.devh_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}/gu,
  /\btokedex_vk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{43}/gu,
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/gu,
  /\bAIza[A-Za-z0-9_-]{20,}\b/gu,
  /\bxai-[A-Za-z0-9_-]{16,}\b/gu,
  /\bfw_[A-Za-z0-9_-]{16,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/giu,
]);

function redact(
  value: unknown,
  secrets: readonly (string | undefined)[] = [],
  known: KnownValues = NO_KNOWN_VALUES,
) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0)
      text = text.split(secret).join("[redacted]");
  }
  if (known.has(text)) return text;
  for (const pattern of SECRET_PATTERNS)
    text = text.replace(pattern, "[redacted]");
  return text;
}

/**
 * Strings a key pattern can match that are not secrets: the deployment and
 * Group ids of the compiled catalogue a run served (xai-responses--grok-4.7--b
 * looks like an xAI key). Only a string that is exactly one of them skips the
 * key patterns; anything that merely contains one is redacted as before, and
 * an explicit secret is always redacted.
 */
type KnownValues = ReadonlySet<string>;

const NO_KNOWN_VALUES: KnownValues = new Set();

/** Every string in a JSON value, object keys included. */
function jsonStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, entry]) => [
      key,
      ...jsonStrings(entry),
    ]);
  }
  return [];
}

function sanitize<T>(
  value: T,
  secrets: readonly (string | undefined)[],
  known: KnownValues,
): T {
  const each = (entry: unknown): unknown => {
    if (typeof entry === "string") {
      return redact(entry, secrets, known);
    }
    if (Array.isArray(entry)) return entry.map(each);
    if (entry !== null && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry).map(([key, field]) => [
          redact(key, secrets, known),
          each(field),
        ]),
      );
    }
    return entry;
  };
  return each(JSON.parse(JSON.stringify(value))) as T;
}

function assertSanitized(
  value: unknown,
  secrets: readonly (string | undefined)[] = [],
  known: KnownValues = NO_KNOWN_VALUES,
) {
  for (const text of jsonStrings(JSON.parse(JSON.stringify(value) ?? "null"))) {
    for (const secret of secrets) {
      if (
        typeof secret === "string" &&
        secret.length > 0 &&
        text.includes(secret)
      ) {
        throw new Error("evidence contains an explicit secret");
      }
    }
    if (known.has(text)) continue;
    for (const pattern of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(text))
        throw new Error("evidence matches a secret pattern");
    }
  }
}

function classifyFailure({
  status,
  body,
  clientOutput = "",
  providerDispatched = false,
  gatewayAttempted = true,
}: {
  status?: number;
  body?: string;
  clientOutput?: string;
  providerDispatched?: boolean;
  gatewayAttempted?: boolean;
}) {
  const bodyObserved = typeof body === "string";
  const bodyText = bodyObserved ? body : "";
  const text = `${bodyText}\n${clientOutput}`;
  if (!gatewayAttempted) return "client_execution_failure";
  if (
    status === undefined &&
    !providerDispatched &&
    /\btimed out\b/iu.test(clientOutput)
  ) {
    return "client_execution_failure";
  }
  let workerErrorEnvelope = false;
  try {
    const parsed = JSON.parse(bodyText);
    workerErrorEnvelope =
      parsed?.type === "error" ||
      (typeof parsed?.error === "object" && parsed.error !== null);
  } catch {}
  if (!workerErrorEnvelope) {
    const envelopeText = bodyObserved ? bodyText : String(clientOutput);
    workerErrorEnvelope =
      /invalid_request_error|permission_error|permission_denied|invalid_api_key|["']type["']\s*:\s*["']error["']/iu.test(
        envelopeText,
      );
  }
  if (
    !providerDispatched &&
    !workerErrorEnvelope &&
    /PermissionDeniedError|Your request was blocked|error code:\s*1\d{3}/iu.test(
      text,
    )
  ) {
    return "cloudflare_edge_admission_failure";
  }
  if (
    status === 403 &&
    !workerErrorEnvelope &&
    ((bodyObserved &&
      (!bodyText.trim().startsWith("{") ||
        /forbidden|plain[ -]?text|error code:\s*403|http\s+403/iu.test(
          bodyText,
        ))) ||
      /PermissionDeniedError|Your request was blocked/iu.test(text))
  ) {
    return "cloudflare_edge_admission_failure";
  }
  if (
    /native automatic compaction event was absent|native context summarization was not observed/iu.test(
      text,
    )
  ) {
    return "client_compaction_unavailable";
  }
  if (
    /semantic marker was absent|did not preserve the earlier code|native tool execution or post-tool final answer was absent|native shell completion or post-tool final answer was absent|native Bash use, successful tool result, or post-tool answer was absent/iu.test(
      text,
    )
  ) {
    return "provider_semantic_failure";
  }
  if (
    /router\.continuation\.affinity_unavailable|affinity_unavailable/iu.test(
      text,
    )
  ) {
    return "routing_or_affinity_failure";
  }
  if (
    /continuation|previous_response_id|store_not_supported|lifecycle_not_supported/iu.test(
      text,
    )
  ) {
    return providerDispatched
      ? "gateway_state_or_persistence_failure"
      : "gateway_admission_failure";
  }
  if (
    [502, 503, 504].some((candidate) => candidate === status) &&
    // A Worker still starting also says "retry shortly"; no provider was
    // involved. Google bodies carry the message but no string code.
    !/release_not_ready|release is still starting/iu.test(text) &&
    /all deployments for model .* temporarily cooled down|retry shortly/iu.test(
      text,
    )
  ) {
    return "external_provider_transient";
  }
  if (
    /fidelity|cannot be represented|unsupported_request/iu.test(text) ||
    (status === 400 &&
      /request cannot be served faithfully by any configured provider profile/iu.test(
        text,
      ))
  ) {
    return providerDispatched
      ? "provider_output_projection_failure"
      : "sdk_ir_fidelity_failure";
  }
  const providerText = String(body);
  if (providerDispatched && status === 429) {
    return "external_rate_limit";
  }
  if (!providerDispatched && status === 429) {
    return "gateway_rate_limit";
  }
  if (
    providerDispatched &&
    [502, 503, 504].some((candidate) => candidate === status) &&
    /provider|upstream|overloaded|temporar(?:y|ily)|timeout|connection reset/iu.test(
      providerText,
    )
  ) {
    return "external_provider_transient";
  }
  if (
    providerDispatched &&
    (/provider|upstream|api.?key|authentication/iu.test(text) ||
      (status !== undefined && status >= 400))
  ) {
    return "provider_request_failure";
  }
  if (status !== undefined && status >= 400) return "gateway_admission_failure";
  // Nothing observed puts the failure at the gateway, so it is not blamed.
  return "inconclusive";
}

async function readAttempts<T = EvidenceRow>(path: string): Promise<T[]> {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      return [];
    throw error;
  }
  return raw
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

function latestAttempts<T extends { cell_id: string }>(
  attempts: readonly T[],
): Map<string, T> {
  const latest: Map<string, T> = new Map();
  for (const attempt of attempts) latest.set(attempt.cell_id, attempt);
  return latest;
}

/**
 * Stamps each attempt row of a marked cell with the fallback recordings its
 * prediction shares with what the replay double served, after the run: a
 * legacy replay learns which fallbacks it served only once every cell has
 * run, and only per fixture and model, not per cell. A row known not to
 * have reached a provider met no recording, so it stays unmarked. Returns
 * the cells it stamped.
 */
async function markReplayFallbacks(
  path: string,
  marked: ReadonlyMap<string, readonly unknown[]>,
): Promise<ReadonlySet<string>> {
  const rows = await readAttempts<Record<string, unknown>>(path);
  const stamped = new Set<string>();
  if (marked.size === 0 || rows.length === 0) return stamped;
  const next = rows.map((row) => {
    const cellId = String(row["cell_id"]);
    const fallbacks = marked.get(cellId);
    if (fallbacks === undefined || row["provider_dispatched"] === false) {
      return row;
    }
    stamped.add(cellId);
    return { ...row, replay_fallback: fallbacks };
  });
  await writeFile(
    path,
    next.map((row) => `${JSON.stringify(row)}\n`).join(""),
    {
      encoding: "utf8",
      mode: 0o600,
    },
  );
  return stamped;
}

async function appendEvidence<T>(
  path: string,
  evidence: T,
  secrets: readonly (string | undefined)[] = [],
  known: KnownValues = NO_KNOWN_VALUES,
): Promise<T> {
  const sanitized = sanitize(evidence, secrets, known);
  assertSanitized(sanitized, secrets, known);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${JSON.stringify(sanitized)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return sanitized;
}

async function writeJson(
  path: string,
  value: unknown,
  secrets: readonly (string | undefined)[] = [],
) {
  const sanitized = sanitize(value, secrets, NO_KNOWN_VALUES);
  assertSanitized(sanitized, secrets);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(sanitized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/** Text with every secret redacted, checked fail-closed, then written. */
async function writeText(
  path: string,
  text: string,
  secrets: readonly (string | undefined)[] = [],
) {
  const sanitized = redact(text, secrets);
  assertSanitized(sanitized, secrets);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, sanitized, { encoding: "utf8", mode: 0o600 });
  return sanitized;
}

// A name that says it holds a credential: OPENAI_API_KEY,
// AA_ROUTER_MATRIX_KEY, CLOUDFLARE_ANALYTICS_TOKEN,
// GHTOKEN, and the like. Plurals and longer words (MAX_TOKENS,
// TOKENIZER_PATH, KEYBOARD_LAYOUT) are not.
const CREDENTIAL_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD)(?:_|$)/u;
// A *_ENV_VAR variable names another variable; it holds no secret itself.
const VARIABLE_POINTER = /_ENV_VAR$/u;
// Shorter values are flags, not credentials; redacting them would erase
// ordinary text from the evidence.
const SHORTEST_CREDENTIAL = 8;

/** The values of an environment's credential-named variables. */
function credentialSecrets(environment: NodeJS.ProcessEnv) {
  return Object.entries(environment).flatMap(([name, value]) =>
    CREDENTIAL_NAME.test(name) &&
    !VARIABLE_POINTER.test(name) &&
    typeof value === "string" &&
    value.length >= SHORTEST_CREDENTIAL
      ? [value]
      : [],
  );
}

async function ensureRunManifest(
  path: string,
  manifest: RunManifest,
  secrets: readonly (string | undefined)[] = [],
): Promise<RunManifest> {
  let existing: RunManifest | undefined;
  try {
    existing = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
      throw error;
  }
  if (existing === undefined) {
    await writeJson(path, manifest, secrets);
    return manifest;
  }
  for (const field of [
    "schema",
    "run_id",
    "phase",
    "commit_sha",
    "target_kind",
    "target_base_url",
    "target_label",
    "target_model",
    "target_protocol",
    "model_discovery_sha256",
    "manifest_sha256",
    "complete_cell_count",
    "compaction_test_context_window",
    "compaction_test_auto_compact_token_limit",
    "context_window_tokens",
    "context_window_source",
    "smoke_deployment",
  ]) {
    if (existing[field] !== manifest[field])
      throw new Error(`resumed run manifest changed ${field}`);
  }
  return existing;
}

function validateEvidenceRow(
  row: Record<string, unknown>,
  expectedCell: { id: string } | undefined = undefined,
) {
  const requiredStrings = [
    "run_id",
    "timestamp",
    "commit_sha",
    "phase",
    "cell_id",
    "scenario",
    "client",
    "protocol",
    "slug",
    "fidelity",
    "classification",
    "boundary",
    "reason",
  ];
  for (const field of requiredStrings) {
    if (typeof row?.[field] !== "string" || row[field].length === 0)
      throw new Error(`evidence row is missing ${field}`);
  }
  if (!RESULT_CLASSIFICATIONS.some((value) => value === row.classification))
    throw new Error(`unknown evidence classification: ${row.classification}`);
  if (expectedCell !== undefined && row.cell_id !== expectedCell.id)
    throw new Error("evidence row does not match its matrix cell");
  if (
    typeof row.gateway_attempted !== "boolean" ||
    (typeof row.provider_dispatched !== "boolean" &&
      row.provider_dispatched !== "unknown")
  )
    throw new Error("evidence row lacks its dispatch findings");
  if (
    row.classification === "pass" &&
    (!row.gateway_attempted || row.provider_dispatched !== true)
  )
    throw new Error("a pass must traverse the gateway and a real provider");
  if (
    row.classification !== "pass" &&
    (typeof row.supportability !== "object" || row.supportability === null)
  )
    throw new Error("a non-pass row requires a supportability assessment");
  return true;
}

function noMockEnvironment(source = process.env) {
  const forbidden = [
    "AA_ROUTER_LOCAL_PROVIDER",
    "AA_ROUTER_LOCAL_PROVIDER_STUB",
    "AA_ROUTER_MOCK_PROVIDER",
    "AA_ROUTER_FAKE_PROVIDER",
  ];
  for (const name of forbidden) {
    if (source[name])
      throw new Error(`${name} is forbidden for endpoint integration runs`);
  }
  return true;
}

export {
  appendEvidence,
  assertSanitized,
  classifyFailure,
  ensureRunManifest,
  latestAttempts,
  markReplayFallbacks,
  noMockEnvironment,
  credentialSecrets,
  readAttempts,
  redact,
  sanitize,
  validateEvidenceRow,
  writeJson,
  writeText,
};
