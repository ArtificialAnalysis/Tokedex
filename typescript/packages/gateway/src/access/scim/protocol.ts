// SCIM 2.0 on the wire (RFC 7643, RFC 7644): the error shape, the filters
// identity providers send, and the User attributes the gateway keeps.
//
// Parsing is lenient where providers differ and strict where a value would be
// lost. Entra without `aadOptscim062020` sends PascalCase `op`s, booleans as
// "True"/"False" strings and dotted keys in a path-less replace; all of these
// are read. An attribute the gateway does not keep (`title`, `addresses[…]`,
// the enterprise extension) is ignored rather than refused, so a provider's
// default mapping never fails a push. Only input that cannot be parsed is a
// 400, and a change to `id`, or to `externalId` once it is set, is
// `mutability`.

import { normalizeEmail } from '../identity/records.js';
import type { ScimEmail, ScimProfile } from './records.js';
import { VISIBLE_TEXT } from '../../limits/entities.js';

export const SCIM_CONTENT_TYPE = 'application/scim+json';
export const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCHEMA_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';

/** The most results one list page returns, as the service provider config advertises. */
export const SCIM_MAX_RESULTS = 200;
const SCIM_MAX_EMAILS = 5;
const MAX_ATTRIBUTE_LENGTH = 256;

export type ScimType = 'invalidFilter' | 'invalidPath' | 'invalidSyntax' | 'invalidValue' | 'mutability' | 'uniqueness' | 'tooMany';

/** A refusal in SCIM's shape: an HTTP status, an optional `scimType`, and a detail that names no secret. */
export class ScimError extends Error {
  constructor(readonly status: 400 | 401 | 404 | 409 | 413 | 429 | 503, readonly scimType: ScimType | null, detail: string) {
    super(detail);
  }

  body(): Record<string, unknown> {
    return { schemas: [SCHEMA_ERROR], status: String(this.status), ...(this.scimType === null ? {} : { scimType: this.scimType }), detail: this.message };
  }
}

export function badRequest(scimType: ScimType, detail: string): ScimError {
  return new ScimError(400, scimType, detail);
}

// ── Filters ──────────────────────────────────────────────────────────────────

/** `attr eq "value"` clauses joined by `and`: every filter a provider sends to find a user or a group. */
export type ScimFilter = readonly { readonly attribute: string; readonly value: string }[];

/**
 * Parse a filter of `eq` clauses on the named attributes (matched without
 * regard to case, as RFC 7643 names them), joined by `and`. Anything else is
 * `invalidFilter`, so a provider never reads an unfiltered list as a match.
 */
export function parseFilter(raw: string, attributes: readonly string[]): ScimFilter {
  const clauses: { attribute: string; value: string }[] = [];
  let rest = raw.trim();
  for (;;) {
    const head = /^([A-Za-z][A-Za-z0-9._:-]*)\s+eq\s+"/i.exec(rest);
    if (head === null) throw badRequest('invalidFilter', 'a filter is attr eq "value" clauses joined by and');
    const attribute = attributes.find((name) => name.toLowerCase() === head[1]!.toLowerCase());
    if (attribute === undefined) throw badRequest('invalidFilter', `filtering on ${head[1]} is not supported; use ${attributes.join(' or ')}`);
    let index = head[0].length;
    let value = '';
    for (;;) {
      const char = rest[index];
      if (char === undefined) throw badRequest('invalidFilter', 'a filter value is not closed');
      if (char === '"') break;
      if (char === '\\') {
        const escaped = rest[index + 1];
        if (escaped === undefined) throw badRequest('invalidFilter', 'a filter value is not closed');
        value += escaped;
        index += 2;
        continue;
      }
      value += char;
      index += 1;
    }
    clauses.push({ attribute, value });
    rest = rest.slice(index + 1).trim();
    if (rest === '') return clauses;
    const and = /^and\s+/i.exec(rest);
    if (and === null) throw badRequest('invalidFilter', 'filter clauses are joined by and');
    rest = rest.slice(and[0].length);
  }
}

export interface ListWindow {
  readonly startIndex: number;
  readonly count: number;
}

/** `startIndex` (1-based) and `count`, clamped as RFC 7644 §3.4.2.4 says: below 1 is 1, a negative count is 0. */
export function parseWindow(query: URLSearchParams): ListWindow {
  const number = (name: string, fallback: number): number => {
    const raw = query.get(name);
    if (raw === null || raw === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) throw badRequest('invalidValue', `${name} is an integer`);
    return parsed;
  };
  return { startIndex: Math.max(1, number('startIndex', 1)), count: Math.min(SCIM_MAX_RESULTS, Math.max(0, number('count', 100))) };
}

/** One page of `matches`, each rendered only once it is on the page. */
export function listResponse<T>(matches: readonly T[], window: ListWindow, render: (match: T) => unknown): Record<string, unknown> {
  const page = matches.slice(window.startIndex - 1, window.startIndex - 1 + window.count).map(render);
  return { schemas: [SCHEMA_LIST], totalResults: matches.length, startIndex: window.startIndex, itemsPerPage: page.length, Resources: page };
}

// ── Users ────────────────────────────────────────────────────────────────────

/** What a User resource says, as the gateway keeps it. `active` is absent when the resource does not say. */
export interface ScimUserInput {
  readonly userName: string;
  readonly externalId: string | null;
  readonly profile: ScimProfile;
  readonly active: boolean | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An attribute by name, without regard to case. */
function attribute(source: Record<string, unknown>, name: string): unknown {
  const key = Object.keys(source).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : source[key];
}

function text(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('invalidValue', `${name} is a string`);
  const trimmed = value.trim();
  if (trimmed.length > MAX_ATTRIBUTE_LENGTH) throw badRequest('invalidValue', `${name} is at most ${MAX_ATTRIBUTE_LENGTH} characters`);
  if (trimmed === '') return null;
  // No control, format or line-separator character: a NUL the store refuses, or a direction override in a name.
  if (!VISIBLE_TEXT.test(trimmed)) throw badRequest('invalidValue', `${name} holds a character that is not visible text`);
  return trimmed;
}

/** A SCIM boolean, or Entra's "True"/"False" strings. */
function scimBoolean(value: unknown, name: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw badRequest('invalidValue', `${name} is a boolean`);
}

function parseEmails(value: unknown): readonly ScimEmail[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest('invalidValue', 'emails is a list');
  if (value.length > SCIM_MAX_EMAILS) throw badRequest('invalidValue', `emails holds at most ${SCIM_MAX_EMAILS} addresses`);
  return value.map((entry, index) => {
    if (!isObject(entry)) throw badRequest('invalidValue', `emails[${index}] is an object`);
    const raw = text(attribute(entry, 'value'), `emails[${index}].value`);
    if (raw === null) throw badRequest('invalidValue', `emails[${index}].value is required`);
    const primary = attribute(entry, 'primary');
    return { value: raw, type: text(attribute(entry, 'type'), `emails[${index}].type`)?.toLowerCase() ?? null, primary: primary === undefined ? false : scimBoolean(primary, `emails[${index}].primary`) };
  });
}

/** A whole User resource, as a POST or a PUT sends it. */
export function parseUserResource(body: unknown): ScimUserInput {
  if (!isObject(body)) throw badRequest('invalidSyntax', 'the body is a User resource');
  const userName = text(attribute(body, 'userName'), 'userName');
  if (userName === null) throw badRequest('invalidValue', 'userName is required');
  const name = attribute(body, 'name');
  if (name !== undefined && name !== null && !isObject(name)) throw badRequest('invalidValue', 'name is an object');
  const active = attribute(body, 'active');
  return {
    userName,
    externalId: text(attribute(body, 'externalId'), 'externalId'),
    profile: {
      givenName: isObject(name) ? text(attribute(name, 'givenName'), 'name.givenName') : null,
      familyName: isObject(name) ? text(attribute(name, 'familyName'), 'name.familyName') : null,
      displayName: text(attribute(body, 'displayName'), 'displayName'),
      emails: parseEmails(attribute(body, 'emails')),
    },
    active: active === undefined || active === null ? undefined : scimBoolean(active, 'active'),
  };
}

/**
 * The address a provider's record gives the person: the primary email, else
 * the work one, else `userName` when it is an address, else the first email.
 * Never verified: only a signed ID token proves an address.
 */
export function personEmail(input: Pick<ScimUserInput, 'userName' | 'profile'>): string {
  const emails = input.profile.emails;
  const raw = (emails.find((email) => email.primary) ?? emails.find((email) => email.type === 'work'))?.value
    ?? (input.userName.includes('@') ? input.userName : emails[0]?.value);
  if (raw === undefined) throw badRequest('invalidValue', 'the user has no email address: send emails, or a userName that is one');
  try {
    return normalizeEmail(raw);
  } catch {
    throw badRequest('invalidValue', 'the user\'s email address is not one the gateway accepts');
  }
}

/** The name the person is shown by: `displayName`, else given and family names, else `userName`. */
export function personDisplayName(input: Pick<ScimUserInput, 'userName' | 'profile'>): string {
  const { displayName, givenName, familyName } = input.profile;
  const joined = [givenName, familyName].filter((part): part is string => part !== null).join(' ');
  return (displayName ?? (joined === '' ? input.userName : joined)).slice(0, 80);
}

// ── PATCH ────────────────────────────────────────────────────────────────────

export interface ScimPatchOperation {
  readonly op: 'add' | 'replace' | 'remove';
  readonly path: string | null;
  readonly value: unknown;
}

export function parsePatch(body: unknown): readonly ScimPatchOperation[] {
  if (!isObject(body)) throw badRequest('invalidSyntax', 'the body is a PatchOp message');
  const operations = attribute(body, 'Operations');
  if (!Array.isArray(operations) || operations.length === 0) throw badRequest('invalidSyntax', 'Operations is a non-empty list');
  if (operations.length > 1000) throw badRequest('tooMany', 'a PatchOp carries at most 1000 operations');
  return operations.map((raw, index) => {
    if (!isObject(raw)) throw badRequest('invalidSyntax', `Operations[${index}] is an object`);
    const op = attribute(raw, 'op');
    if (typeof op !== 'string' || !/^(add|replace|remove)$/i.test(op)) throw badRequest('invalidSyntax', `Operations[${index}].op is add, replace or remove`);
    const path = attribute(raw, 'path');
    if (path !== undefined && path !== null && typeof path !== 'string') throw badRequest('invalidPath', `Operations[${index}].path is a string`);
    return { op: op.toLowerCase() as ScimPatchOperation['op'], path: typeof path === 'string' && path.trim() !== '' ? path.trim() : null, value: attribute(raw, 'value') };
  });
}

/** A User as the gateway holds it, which PATCH operations rewrite one at a time. */
export interface ScimUserAttributes {
  userName: string;
  externalId: string | null;
  givenName: string | null;
  familyName: string | null;
  displayName: string | null;
  emails: ScimEmail[];
  active: boolean;
  /** Whether the request said `active` at all, even to repeat it: a lifecycle write, which a record in conflict refuses. */
  activeSent: boolean;
}

const EMAIL_FILTER_PATH = /^emails\[\s*type\s+eq\s+"([^"]*)"\s*\](?:\.value)?$/i;

/**
 * Apply one attribute's change. `path` is a bare or dotted attribute name, or
 * Entra's `emails[type eq "work"].value`; anything the gateway does not keep
 * is ignored.
 */
function applyAttribute(state: ScimUserAttributes, op: ScimPatchOperation['op'], path: string, value: unknown): void {
  const lower = path.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, '');
  const remove = op === 'remove';
  switch (lower) {
    case 'id':
      throw badRequest('mutability', 'id is assigned by the gateway');
    case 'username': {
      const next = remove ? null : text(value, 'userName');
      if (next === null) throw badRequest('invalidValue', 'userName is required');
      state.userName = next;
      return;
    }
    case 'externalid': {
      const next = remove ? null : text(value, 'externalId');
      if (next !== state.externalId) throw badRequest('mutability', 'externalId cannot change once it is set');
      return;
    }
    case 'active':
      if (remove) throw badRequest('invalidValue', 'active cannot be removed');
      state.active = scimBoolean(value, 'active');
      state.activeSent = true;
      return;
    case 'displayname':
      state.displayName = remove ? null : text(value, 'displayName');
      return;
    case 'name.givenname':
      state.givenName = remove ? null : text(value, 'name.givenName');
      return;
    case 'name.familyname':
      state.familyName = remove ? null : text(value, 'name.familyName');
      return;
    case 'name':
      if (remove) {
        state.givenName = null;
        state.familyName = null;
        return;
      }
      if (!isObject(value)) throw badRequest('invalidValue', 'name is an object');
      if (attribute(value, 'givenName') !== undefined) state.givenName = text(attribute(value, 'givenName'), 'name.givenName');
      if (attribute(value, 'familyName') !== undefined) state.familyName = text(attribute(value, 'familyName'), 'name.familyName');
      return;
    case 'emails':
      if (remove) {
        state.emails = [];
        return;
      }
      state.emails = op === 'add' ? [...state.emails.filter((email) => !parseEmails(value).some((added) => added.value === email.value)), ...parseEmails(value)] : [...parseEmails(value)];
      if (state.emails.length > SCIM_MAX_EMAILS) throw badRequest('invalidValue', `emails holds at most ${SCIM_MAX_EMAILS} addresses`);
      return;
    default: {
      // Matched on the path without its schema, so the schema-qualified form is the same path.
      const typed = EMAIL_FILTER_PATH.exec(lower);
      if (typed === null) return;
      const type = typed[1]!.toLowerCase();
      const others = state.emails.filter((email) => email.type !== type);
      if (remove) {
        state.emails = others;
        return;
      }
      const address = text(value, path);
      if (address === null) throw badRequest('invalidValue', `${path} is an address`);
      const before = state.emails.find((email) => email.type === type);
      state.emails = [...others, { value: address, type, primary: before?.primary ?? others.length === 0 }];
      if (state.emails.length > SCIM_MAX_EMAILS) throw badRequest('invalidValue', `emails holds at most ${SCIM_MAX_EMAILS} addresses`);
    }
  }
}

/** Apply every operation in order to a copy of `state`: the caller commits the result whole or not at all. */
export function applyUserPatch(before: ScimUserAttributes, operations: readonly ScimPatchOperation[]): ScimUserAttributes {
  const state: ScimUserAttributes = { ...before, emails: [...before.emails] };
  for (const operation of operations) {
    if (operation.path !== null) {
      applyAttribute(state, operation.op, operation.path, operation.value);
      continue;
    }
    if (operation.op === 'remove') throw badRequest('invalidSyntax', 'remove needs a path');
    if (!isObject(operation.value)) throw badRequest('invalidSyntax', 'an operation without a path carries an object of attributes');
    for (const [key, value] of Object.entries(operation.value)) {
      if (key.toLowerCase() === 'schemas') continue;
      applyAttribute(state, operation.op, key, value);
    }
  }
  return state;
}

// ── Groups ───────────────────────────────────────────────────────────────────

export const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';

/**
 * The most members one group holds: a provider's largest group, pushed whole,
 * is one commit that writes each member's roles and budgets. On Postgres a
 * first push of 5,000 took 6 seconds and of 10,000 took 41.
 */
export const SCIM_MAX_GROUP_MEMBERS = 5_000;

/** What a Group resource says. `members` is absent when the resource does not say (Okta's POST sends `[]`). */
export interface ScimGroupInput {
  readonly displayName: string;
  readonly externalId: string | null;
  readonly members: readonly string[] | undefined;
}

/** Member ids from `[{ value }]`, each named once. */
function memberIds(value: unknown, name: string): readonly string[] {
  if (value === undefined || value === null) return [];
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length > SCIM_MAX_GROUP_MEMBERS) throw badRequest('tooMany', `a group holds at most ${SCIM_MAX_GROUP_MEMBERS} members`);
  const ids = entries.map((entry, index) => {
    const raw = isObject(entry) ? attribute(entry, 'value') : undefined;
    if (typeof raw !== 'string' || raw.trim() === '') throw badRequest('invalidValue', `${name}[${index}].value is a member's id`);
    return raw.trim();
  });
  return [...new Set(ids)];
}

/** A whole Group resource, as a POST or a PUT sends it. */
export function parseGroupResource(body: unknown): ScimGroupInput {
  if (!isObject(body)) throw badRequest('invalidSyntax', 'the body is a Group resource');
  const displayName = text(attribute(body, 'displayName'), 'displayName');
  if (displayName === null) throw badRequest('invalidValue', 'displayName is required');
  const members = attribute(body, 'members');
  return { displayName, externalId: text(attribute(body, 'externalId'), 'externalId'), members: members === undefined ? undefined : memberIds(members, 'members') };
}

/** A Group as the gateway holds it, which PATCH operations rewrite one at a time. */
export interface ScimGroupAttributes {
  displayName: string;
  externalId: string | null;
  members: Set<string>;
}

const MEMBER_FILTER_PATH = /^members\[\s*value\s+eq\s+"([^"]*)"\s*\]$/i;

function applyGroupAttribute(state: ScimGroupAttributes, op: ScimPatchOperation['op'], path: string, value: unknown): void {
  const lower = path.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:group:/, '');
  const remove = op === 'remove';
  switch (lower) {
    case 'id':
      throw badRequest('mutability', 'id is assigned by the gateway');
    case 'displayname': {
      const next = remove ? null : text(value, 'displayName');
      if (next === null) throw badRequest('invalidValue', 'displayName is required');
      state.displayName = next;
      return;
    }
    case 'externalid': {
      const next = remove ? null : text(value, 'externalId');
      if (state.externalId !== null && next !== state.externalId) throw badRequest('mutability', 'externalId cannot change once it is set');
      state.externalId = next;
      return;
    }
    case 'members': {
      // Entra removes a member as `remove members` with a value naming it; with no value, every member goes.
      if (remove && (value === undefined || value === null)) {
        state.members.clear();
        return;
      }
      const ids = memberIds(value, 'members');
      if (remove) for (const id of ids) state.members.delete(id);
      else if (op === 'add') for (const id of ids) state.members.add(id);
      else state.members = new Set(ids);
      if (state.members.size > SCIM_MAX_GROUP_MEMBERS) throw badRequest('tooMany', `a group holds at most ${SCIM_MAX_GROUP_MEMBERS} members`);
      return;
    }
    default: {
      const member = MEMBER_FILTER_PATH.exec(path);
      if (member === null) return;
      if (!remove) throw badRequest('invalidPath', 'a members filter path only removes a member');
      state.members.delete(member[1]!);
    }
  }
}

/**
 * Apply every operation in order to a copy of `state`: the caller commits the
 * result whole or not at all. Okta's rename names the group's own `id` beside
 * `displayName` in a path-less replace; that id is read as no change, and any
 * other is refused.
 */
export function applyGroupPatch(before: ScimGroupAttributes, operations: readonly ScimPatchOperation[], groupId: string): ScimGroupAttributes {
  const state: ScimGroupAttributes = { ...before, members: new Set(before.members) };
  for (const operation of operations) {
    if (operation.path !== null) {
      applyGroupAttribute(state, operation.op, operation.path, operation.value);
      continue;
    }
    if (operation.op === 'remove') throw badRequest('invalidSyntax', 'remove needs a path');
    if (!isObject(operation.value)) throw badRequest('invalidSyntax', 'an operation without a path carries an object of attributes');
    for (const [key, value] of Object.entries(operation.value)) {
      if (key.toLowerCase() === 'schemas' || (key.toLowerCase() === 'id' && value === groupId)) continue;
      applyGroupAttribute(state, operation.op, key, value);
    }
  }
  return state;
}
