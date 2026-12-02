// How access records map onto the relational tables the embedded SQLite store
// and the Postgres adapter share: one column per scalar, JSON as text on the
// way in, timestamps as ISO strings on the way in. Both backends write these
// values and read their rows back through one mapper, so a record cannot
// round-trip differently between them. A codec absorbs the one difference in
// what the drivers hand back (SQLite: text; pg: parsed jsonb and `Date`).

import type { AccessJson, EphemeralDraft, EphemeralRecord, StoredAccessKey, StoredEntity, StoredKeySecret } from './access-store.js';

export interface AccessRowCodec {
  /** A JSON column's value as the driver returns it. */
  readonly json: (value: unknown) => AccessJson;
  /** A timestamp column's value as the driver returns it, as ISO-8601 UTC with milliseconds. */
  readonly time: (value: unknown) => string;
}

/** For drivers that return JSON and timestamps as the text they were written as (SQLite). */
export const TEXT_ROW_CODEC: AccessRowCodec = {
  json: (value) => JSON.parse(value as string) as AccessJson,
  time: (value) => value as string,
};

/** What a driver hands back for a row: the same columns, types unknown. */
export type RowAsRead<T> = { readonly [K in keyof T]: unknown };

export interface AccessKeyRowValues {
  readonly key_id: string;
  readonly key_type: StoredAccessKey['type'];
  readonly name: string;
  readonly description: string | null;
  readonly status: StoredAccessKey['status'];
  readonly owner_kind: StoredAccessKey['owner']['kind'];
  readonly owner_user_id: string | null;
  readonly workspace_id: string | null;
  readonly created_at: string;
  readonly created_by_kind: string;
  readonly created_by_id: string | null;
  readonly updated_at: string;
  readonly expires_at: string | null;
  readonly disabled_at: string | null;
  readonly revoked_at: string | null;
  readonly revoked_reason: string | null;
  readonly allowed_models: string | null;
  readonly allowed_providers: string | null;
  readonly grants: string | null;
  readonly preset: string | null;
  readonly limits: string;
  readonly tags: string;
  readonly extensions: string;
  readonly held_by: string | null;
  readonly record_revision: number;
}

export interface AccessSecretRowValues {
  readonly key_id: string;
  readonly generation: number;
  readonly format: StoredKeySecret['format'];
  readonly verifier: string | null;
  readonly created_at: string;
  readonly not_after: string | null;
  readonly retired_at: string | null;
}

export interface AccessEntityRowValues {
  readonly namespace: string;
  readonly kind: string;
  readonly id: string;
  readonly unique_key: string | null;
  readonly parent_id: string | null;
  readonly status: string | null;
  readonly body: string;
  readonly record_revision: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

export interface EphemeralRowValues {
  readonly namespace: string;
  readonly kind: string;
  readonly id: string;
  readonly parent_id: string | null;
  readonly body: string;
  readonly expires_at: string;
  readonly version: number;
}

function jsonText(value: AccessJson): string {
  return JSON.stringify(value);
}

function nullableJsonText(value: AccessJson | null): string | null {
  return value === null ? null : JSON.stringify(value);
}

function text(value: unknown): string {
  return String(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableTime(value: unknown, codec: AccessRowCodec): string | null {
  return value === null || value === undefined ? null : codec.time(value);
}

function nullableJson(value: unknown, codec: AccessRowCodec): AccessJson | null {
  return value === null || value === undefined ? null : codec.json(value);
}

function integer(value: unknown): number {
  return Number(value);
}

export function accessKeyRowValues(key: Omit<StoredAccessKey, 'recordRevision'>, recordRevision: number): AccessKeyRowValues {
  return {
    key_id: key.keyId,
    key_type: key.type,
    name: key.name,
    description: key.description,
    status: key.status,
    owner_kind: key.owner.kind,
    owner_user_id: key.owner.userId,
    workspace_id: key.owner.workspaceId,
    created_at: key.createdAt,
    created_by_kind: key.createdBy.kind,
    created_by_id: key.createdBy.id,
    updated_at: key.updatedAt,
    expires_at: key.expiresAt,
    disabled_at: key.disabledAt,
    revoked_at: key.revokedAt,
    revoked_reason: key.revokedReason,
    allowed_models: key.allowedModels === null ? null : jsonText(key.allowedModels),
    allowed_providers: key.allowedProviders === null ? null : jsonText(key.allowedProviders),
    grants: nullableJsonText(key.grants),
    preset: key.preset,
    limits: jsonText(key.limits),
    tags: jsonText(key.tags),
    extensions: jsonText(key.extensions),
    held_by: key.heldBy === null ? null : jsonText({ userId: key.heldBy.userId, viaKeyId: key.heldBy.viaKeyId, label: key.heldBy.label }),
    record_revision: recordRevision,
  };
}

export function accessSecretRowValues(key: Pick<StoredAccessKey, 'keyId' | 'secrets'>): readonly AccessSecretRowValues[] {
  return key.secrets.map((secret) => ({
    key_id: key.keyId,
    generation: secret.generation,
    format: secret.format,
    verifier: secret.verifier,
    created_at: secret.createdAt,
    not_after: secret.notAfter,
    retired_at: secret.retiredAt,
  }));
}

/** `secrets` are the key's secret rows, in generation order. */
export function storedAccessKeyFromRow(row: RowAsRead<AccessKeyRowValues>, secrets: readonly RowAsRead<AccessSecretRowValues>[], codec: AccessRowCodec): StoredAccessKey {
  const heldBy = nullableJson(row.held_by, codec) as { userId: string | null; viaKeyId: string | null; label: string | null } | null;
  return {
    keyId: text(row.key_id),
    type: text(row.key_type) as StoredAccessKey['type'],
    name: text(row.name),
    description: nullableText(row.description),
    status: text(row.status) as StoredAccessKey['status'],
    owner: {
      kind: text(row.owner_kind) as StoredAccessKey['owner']['kind'],
      userId: nullableText(row.owner_user_id),
      workspaceId: nullableText(row.workspace_id),
    },
    createdAt: codec.time(row.created_at),
    createdBy: { kind: text(row.created_by_kind), id: nullableText(row.created_by_id) },
    updatedAt: codec.time(row.updated_at),
    expiresAt: nullableTime(row.expires_at, codec),
    disabledAt: nullableTime(row.disabled_at, codec),
    revokedAt: nullableTime(row.revoked_at, codec),
    revokedReason: nullableText(row.revoked_reason),
    allowedModels: nullableJson(row.allowed_models, codec) as string[] | null,
    allowedProviders: nullableJson(row.allowed_providers, codec) as string[] | null,
    grants: nullableJson(row.grants, codec),
    preset: nullableText(row.preset),
    limits: codec.json(row.limits) as StoredAccessKey['limits'],
    tags: codec.json(row.tags) as string[],
    extensions: codec.json(row.extensions) as StoredAccessKey['extensions'],
    secrets: secrets.map((secret) => ({
      generation: integer(secret.generation),
      format: text(secret.format) as StoredKeySecret['format'],
      verifier: nullableText(secret.verifier),
      createdAt: codec.time(secret.created_at),
      notAfter: nullableTime(secret.not_after, codec),
      retiredAt: nullableTime(secret.retired_at, codec),
    })),
    heldBy: heldBy === null ? null : { userId: heldBy.userId, viaKeyId: heldBy.viaKeyId, label: heldBy.label },
    recordRevision: integer(row.record_revision),
  };
}

export function accessEntityRowValues(entity: Omit<StoredEntity, 'recordRevision'>, recordRevision: number): AccessEntityRowValues {
  return {
    namespace: entity.namespace,
    kind: entity.kind,
    id: entity.id,
    unique_key: entity.uniqueKey,
    parent_id: entity.parentId,
    status: entity.status,
    body: jsonText(entity.body),
    record_revision: recordRevision,
    created_at: entity.createdAt,
    updated_at: entity.updatedAt,
    deleted_at: entity.deletedAt,
  };
}

export function storedEntityFromRow(row: RowAsRead<AccessEntityRowValues>, codec: AccessRowCodec): StoredEntity {
  return {
    namespace: text(row.namespace),
    kind: text(row.kind),
    id: text(row.id),
    uniqueKey: nullableText(row.unique_key),
    parentId: nullableText(row.parent_id),
    status: nullableText(row.status),
    body: codec.json(row.body) as StoredEntity['body'],
    createdAt: codec.time(row.created_at),
    updatedAt: codec.time(row.updated_at),
    deletedAt: nullableTime(row.deleted_at, codec),
    recordRevision: integer(row.record_revision),
  };
}

export function ephemeralRowValues(record: EphemeralDraft, version: number): EphemeralRowValues {
  return {
    namespace: record.namespace,
    kind: record.kind,
    id: record.id,
    parent_id: record.parentId,
    body: jsonText(record.body),
    expires_at: record.expiresAt,
    version,
  };
}

export function ephemeralFromRow(row: RowAsRead<EphemeralRowValues>, codec: AccessRowCodec): EphemeralRecord {
  return {
    namespace: text(row.namespace),
    kind: text(row.kind),
    id: text(row.id),
    parentId: nullableText(row.parent_id),
    body: codec.json(row.body) as EphemeralRecord['body'],
    expiresAt: codec.time(row.expires_at),
    version: integer(row.version),
  };
}
