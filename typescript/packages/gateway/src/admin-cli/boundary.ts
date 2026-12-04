// What an administration verb's operation returns to the command runner:
// refusals as plain kinds and messages, and results under names the
// whole-result output mask reads as public.
import { isGatewayError, type GatewayErrorKind } from '@tokedex/engine';
import { describeError } from '../access/contract/http.js';
import { AdminStrategyValidationError } from '../compiled/admin-intent-errors.js';
import { AuditUnavailableError } from '../control-plane/mutation-coordinator.js';

export interface AdminFailure {
  /**
   * A gateway error kind; `Internal` for an unexpected failure; or
   * `ResultWithheld` when the operation finished, a write included, but its
   * result could not be given public field names and is not returned.
   */
  readonly kind: GatewayErrorKind | 'Internal' | 'ResultWithheld';
  readonly message: string;
  /** Strategy validation problems, when an operator strategy was refused. */
  readonly problems?: ReadonlyArray<{ readonly path: string; readonly code: string; readonly message: string }>;
}

function pendingMigrations(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || error.name !== 'PendingMigrationsError') return undefined;
  const pending: unknown = (error as { pending?: unknown }).pending;
  return Array.isArray(pending) && pending.every((name) => typeof name === 'string') ? pending : undefined;
}

/** A result that would name one field twice once renamed; it is withheld whole. */
export class ResultNamesCollide extends Error {
  constructor() {
    super('the result could not be given public field names, so it was withheld');
    this.name = 'ResultNamesCollide';
  }
}

export function adminFailure(error: unknown): AdminFailure {
  if (error instanceof ResultNamesCollide) return { kind: 'ResultWithheld', message: error.message };
  if (error instanceof AdminStrategyValidationError) {
    return { kind: error.kind, message: error.message, problems: error.problems.map(({ path, code, message }) => ({ path, code, message })) };
  }
  if (isGatewayError(error)) return { kind: error.kind, message: describeError(error) };
  if (error instanceof AuditUnavailableError) return { kind: 'ServiceUnavailable', message: describeError(error) };
  // The adapter's own text names a server environment variable, which the
  // output mask reads as credential-shaped; this says the same without one.
  const pending = pendingMigrations(error);
  if (pending !== undefined) {
    return { kind: 'Configuration', message: `the database schema is behind this gateway: pending migration(s) ${pending.join(', ')}. Run \`tokedex-gateway migrate\` to apply them.` };
  }
  if (error instanceof Error && error.message.startsWith('corrupted migrations:')) {
    return { kind: 'Configuration', message: `the database migration history does not match this gateway (${error.message}); nothing was migrated.` };
  }
  const inner = error instanceof AggregateError ? (error.errors as unknown[]).map(describeError) : [];
  return { kind: 'Internal', message: [describeError(error), ...inner].join('; ') };
}

// Result fields whose names the whole-result output mask reads as secrets
// (they contain "key" or "credential"), so their public values would print as
// a mask and, as aliases, blank the same ids elsewhere. Renamed only here: the
// HTTP structures and the review digests computed over them are unchanged.
const PUBLIC_FIELD_NAMES: Readonly<Record<string, string>> = {
  addressKeys: 'scopedAddresses',
  // The virtual keys that still name each removed or changed address.
  keyIds: 'affectedIds',
  keyId: 'id',
  // The access-store scopes a catalogue review read, and whether it could read them.
  keyScopes: 'accessScopes',
  keyScopesUnavailable: 'accessScopesUnavailable',
  sortKeys: 'sortCriteria',
  credentialSources: 'bindingSources',
};

/**
 * A copy of `value` under public field names, each defined as an own field so
 * a `__proto__` name is copied rather than setting a prototype. Throws
 * `ResultNamesCollide` for a rename that would name a field twice.
 */
export function publicFieldNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicFieldNames);
  if (value === null || typeof value !== 'object') return value;
  const fields: Record<string, unknown> = {};
  for (const [name, child] of Object.entries(value)) {
    const renamed = Object.hasOwn(PUBLIC_FIELD_NAMES, name) ? PUBLIC_FIELD_NAMES[name]! : name;
    if (Object.hasOwn(fields, renamed) || (renamed !== name && Object.hasOwn(value, renamed))) throw new ResultNamesCollide();
    Object.defineProperty(fields, renamed, { value: publicFieldNames(child), enumerable: true, writable: true, configurable: true });
  }
  return fields;
}
