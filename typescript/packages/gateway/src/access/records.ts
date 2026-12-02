// Between the access store's records and the service's. The port carries
// ISO-8601 timestamps so every backend stores one sortable shape; the contract
// computes in epoch milliseconds so expiry and grace are plain comparisons.
// The conversion is exact both ways for every record the service writes.

import type { AccessJson, StoredAccessKey, StoredKeySecret } from '@tokedex/ports';
import { iso, isoOrNull, type AccessKeyRecord, type AuditActorKind, type GrantStatement, type KeyOwner, type KeySecret, type RevokeReason } from './contract/index.js';

const ms = (value: string): number => Date.parse(value);
const msOrNull = (value: string | null): number | null => (value === null ? null : ms(value));

function secretFromStored(secret: StoredKeySecret): KeySecret {
  return {
    generation: secret.generation,
    format: secret.format,
    verifier: secret.verifier,
    createdAt: ms(secret.createdAt),
    notAfter: msOrNull(secret.notAfter),
    retiredAt: msOrNull(secret.retiredAt),
  };
}

function secretToStored(secret: KeySecret): StoredKeySecret {
  return {
    generation: secret.generation,
    format: secret.format,
    verifier: secret.verifier,
    createdAt: iso(secret.createdAt),
    notAfter: isoOrNull(secret.notAfter),
    retiredAt: isoOrNull(secret.retiredAt),
  };
}

function ownerFromStored(owner: StoredAccessKey['owner']): KeyOwner {
  return { kind: owner.kind, userId: owner.userId, workspaceId: owner.workspaceId };
}

export function keyRecordFromStored(key: StoredAccessKey): AccessKeyRecord {
  const rpm = key.limits.rpm;
  return {
    keyId: key.keyId,
    type: key.type,
    name: key.name,
    description: key.description,
    status: key.status,
    owner: ownerFromStored(key.owner),
    createdAt: ms(key.createdAt),
    createdBy: { kind: key.createdBy.kind as AuditActorKind, id: key.createdBy.id },
    updatedAt: ms(key.updatedAt),
    expiresAt: msOrNull(key.expiresAt),
    disabledAt: msOrNull(key.disabledAt),
    revokedAt: msOrNull(key.revokedAt),
    revokedReason: key.revokedReason as RevokeReason | null,
    allowedModels: key.allowedModels,
    allowedProviders: key.allowedProviders,
    grants: key.grants as readonly GrantStatement[] | null,
    preset: key.preset,
    limits: { rpm: typeof rpm === 'number' ? rpm : null },
    tags: key.tags,
    extensions: key.extensions,
    secrets: key.secrets.map(secretFromStored),
    heldBy: key.heldBy,
    recordRevision: key.recordRevision,
  };
}

export function keyRecordToStored(record: AccessKeyRecord): Omit<StoredAccessKey, 'recordRevision'> {
  return {
    keyId: record.keyId,
    type: record.type,
    name: record.name,
    description: record.description,
    status: record.status,
    owner: { kind: record.owner.kind, userId: record.owner.userId, workspaceId: record.owner.workspaceId },
    createdAt: iso(record.createdAt),
    createdBy: { kind: record.createdBy.kind, id: record.createdBy.id },
    updatedAt: iso(record.updatedAt),
    expiresAt: isoOrNull(record.expiresAt),
    disabledAt: isoOrNull(record.disabledAt),
    revokedAt: isoOrNull(record.revokedAt),
    revokedReason: record.revokedReason,
    allowedModels: record.allowedModels,
    allowedProviders: record.allowedProviders,
    grants: record.grants as AccessJson | null,
    preset: record.preset,
    limits: { rpm: record.limits.rpm },
    tags: record.tags,
    extensions: record.extensions,
    secrets: record.secrets.map(secretToStored),
    heldBy: record.heldBy,
  };
}
