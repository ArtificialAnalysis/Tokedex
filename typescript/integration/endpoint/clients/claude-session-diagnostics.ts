import { createHash } from "node:crypto";
import { open, opendir } from "node:fs/promises";
import { join } from "node:path";

export type JsonRecord = Record<string, unknown>;
export type ContentFingerprint =
  { byte_length: number; sha256: string } | { serialization_failed: true };
export type ClaudeSnapshotPhase =
  { kind: "seed"; seed_index: number } | { kind: "failure" };
export type ClaudeMetadataRecord = {
  type: "assistant" | "attachment" | "system" | "user";
  uuid: string;
  parent_uuid?: string;
  content?: ContentFingerprint;
  compact_metadata: boolean;
  compact_summary: boolean;
  logical_parent_uuid?: string | undefined;
};
export type ClaudeSessionFile = {
  byte_length: number;
  captured_byte_length: number;
  truncated: boolean;
  short_read: boolean;
  records: ClaudeMetadataRecord[];
};
export type ClaudeSessionScan = {
  files_read: number;
  rows_read: number;
  parse_failures: number;
  read_failures: number;
  row_limit_reached?: true;
  file_limit_reached?: true;
  directory_limit_reached?: true;
  directory_entry_limit_reached?: true;
};
export type ClaudeSessionLimits = {
  max_files: number;
  max_rows: number;
  max_file_bytes: number;
  max_directories: number;
  max_directory_entries: number;
  max_depth: number;
};
export type ClaudeSessionSnapshot = {
  schema: "aa-router.claude-session-metadata/v1";
  phase: ClaudeSnapshotPhase;
  limits: ClaudeSessionLimits;
  scan: ClaudeSessionScan;
  files: ClaudeSessionFile[];
};
export type ClaudeCompactionDiagnostics = {
  schema: "aa-router.claude-compaction-diagnostics/v1";
  snapshots: ClaudeSessionSnapshot[];
};
export type TraversalState = {
  directories: number;
  directory_limit_reached?: true;
  directory_entry_limit_reached?: true;
};

const ERROR_DIAGNOSTICS: WeakMap<object, ClaudeCompactionDiagnostics> =
  new WeakMap();
const MAX_FILES = 4;
const MAX_ROWS = 32;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_DIRECTORIES = 8;
const MAX_DIRECTORY_ENTRIES = 24;
const MAX_DEPTH = 4;
const ALLOWED_TYPES = new Set(["assistant", "attachment", "system", "user"]);
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function fingerprint(value: unknown): ContentFingerprint | undefined {
  if (value === undefined) return undefined;
  try {
    const serialized =
      typeof value === "string" ? value : JSON.stringify(value);
    if (typeof serialized !== "string") return { serialization_failed: true };
    const bytes = Buffer.from(serialized, "utf8");
    return {
      byte_length: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch {
    return { serialization_failed: true };
  }
}

function metadataRecord(record: unknown): ClaudeMetadataRecord | undefined {
  if (!isRecord(record)) {
    return undefined;
  }
  const source = record;
  const recordType = source.type;
  if (
    typeof recordType !== "string" ||
    !ALLOWED_TYPES.has(recordType) ||
    !validUuid(source.uuid)
  ) {
    return undefined;
  }
  const type: ClaudeMetadataRecord["type"] =
    recordType as ClaudeMetadataRecord["type"];
  const parentUuid = validUuid(source.parentUuid)
    ? source.parentUuid
    : undefined;
  const message = isRecord(source.message) ? source.message : undefined;
  const content = fingerprint(message?.content ?? source.content);
  return {
    type,
    uuid: source.uuid,
    ...(parentUuid === undefined ? {} : { parent_uuid: parentUuid }),
    ...(content === undefined ? {} : { content }),
    compact_metadata: source.compactMetadata !== undefined,
    compact_summary: source.isCompactSummary === true,
    logical_parent_uuid: validUuid(source.logicalParentUuid)
      ? source.logicalParentUuid
      : undefined,
  };
}

async function sessionFiles(
  root: string,
  remaining: number,
  state: TraversalState,
  depth: number = 0,
): Promise<string[]> {
  if (state.directories >= MAX_DIRECTORIES || depth > MAX_DEPTH) {
    state.directory_limit_reached = true;
    return [];
  }
  state.directories += 1;
  const directory = await opendir(root);
  const files: string[] = [];
  let entries = 0;
  for await (const entry of directory) {
    entries += 1;
    if (entries > MAX_DIRECTORY_ENTRIES) {
      state.directory_entry_limit_reached = true;
      break;
    }
    if (files.length >= remaining) break;
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      files.push(
        ...(await sessionFiles(
          path,
          remaining - files.length,
          state,
          depth + 1,
        )),
      );
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(path);
    }
  }
  return files;
}

function emptySnapshot(phase: ClaudeSnapshotPhase): ClaudeSessionSnapshot {
  return {
    schema: "aa-router.claude-session-metadata/v1",
    phase,
    limits: {
      max_files: MAX_FILES,
      max_rows: MAX_ROWS,
      max_file_bytes: MAX_FILE_BYTES,
      max_directories: MAX_DIRECTORIES,
      max_directory_entries: MAX_DIRECTORY_ENTRIES,
      max_depth: MAX_DEPTH,
    },
    scan: { files_read: 0, rows_read: 0, parse_failures: 0, read_failures: 0 },
    files: [],
  };
}

/**
 * Read only bounded Claude session jsonl metadata. This deliberately visits
 * the session directories, never the surrounding Claude configuration.
 */
async function captureClaudeSessionMetadata({
  home,
  phase,
  sessionId,
}: {
  home: string;
  phase: ClaudeSnapshotPhase;
  sessionId: string;
}): Promise<ClaudeSessionSnapshot> {
  const snapshot = emptySnapshot(phase);
  try {
    const candidates: string[] = [];
    const traversal: TraversalState = { directories: 0 };
    try {
      candidates.push(
        ...(await sessionFiles(
          join(home, "claude", "projects"),
          MAX_FILES,
          traversal,
        )),
      );
    } catch {
      snapshot.scan.read_failures += 1;
    }
    for (const path of candidates.slice(0, MAX_FILES)) {
      if (snapshot.scan.rows_read >= MAX_ROWS) {
        snapshot.scan.row_limit_reached = true;
        break;
      }
      try {
        const handle = await open(path, "r");
        let info;
        let source;
        let bytesRead;
        try {
          info = await handle.stat();
          if (!info.isFile()) continue;
          const capturedLength = Math.min(info.size, MAX_FILE_BYTES);
          source = Buffer.alloc(capturedLength);
          ({ bytesRead } = await handle.read(source, 0, capturedLength, 0));
        } finally {
          await handle.close();
        }
        if (!info.isFile()) continue;
        const shortRead = bytesRead < Math.min(info.size, MAX_FILE_BYTES);
        const truncated = info.size > MAX_FILE_BYTES || shortRead;
        const text = source.subarray(0, bytesRead).toString("utf8");
        const records: ClaudeMetadataRecord[] = [];
        for (const line of text.split("\n")) {
          if (snapshot.scan.rows_read >= MAX_ROWS) {
            snapshot.scan.row_limit_reached = true;
            break;
          }
          if (line.length === 0) continue;
          snapshot.scan.rows_read += 1;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            snapshot.scan.parse_failures += 1;
            continue;
          }
          if (parsed === null || typeof parsed !== "object") continue;
          if (parsed.sessionId !== sessionId) continue;
          const record = metadataRecord(parsed);
          if (record !== undefined) records.push(record);
        }
        snapshot.files.push({
          byte_length: info.size,
          captured_byte_length: bytesRead,
          truncated,
          short_read: shortRead,
          records,
        });
        snapshot.scan.files_read += 1;
      } catch {
        snapshot.scan.read_failures += 1;
      }
    }
    if (candidates.length >= MAX_FILES) snapshot.scan.file_limit_reached = true;
    if (traversal.directory_limit_reached)
      snapshot.scan.directory_limit_reached = true;
    if (traversal.directory_entry_limit_reached)
      snapshot.scan.directory_entry_limit_reached = true;
  } catch {
    snapshot.scan.read_failures += 1;
  }
  return snapshot;
}

function attachClaudeCompactionDiagnostics(
  error: unknown,
  diagnostics: ClaudeCompactionDiagnostics,
) {
  if (
    error === null ||
    (typeof error !== "object" && typeof error !== "function")
  )
    return;
  ERROR_DIAGNOSTICS.set(error, diagnostics);
}

function claudeCompactionDiagnostics(
  error: unknown,
): ClaudeCompactionDiagnostics | undefined {
  return error !== null &&
    (typeof error === "object" || typeof error === "function")
    ? ERROR_DIAGNOSTICS.get(error)
    : undefined;
}

export {
  attachClaudeCompactionDiagnostics,
  captureClaudeSessionMetadata,
  claudeCompactionDiagnostics,
};
