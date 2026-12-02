// The organisation's policy as a file: export, then plan and apply.
//
// A policy file is the whole organisation (the org layer and budgets, and
// every workspace's metadata, guardrail, rules, budgets and
// identity-provider bindings, and the models restricted to some workspaces),
// keyed by workspace slug. It never carries a
// key, a secret or who holds which role, so an apply can never mint a key or
// grant a person anything directly; binding a group to a role is the one
// thing in it that widens access, and the review flags every such change.
// Workspaces and models missing from a file are left as they are (no prune).
//
// Parsing is hardened as the providers file is not: a size cap, unique keys,
// a small alias budget, no prototype-shaped keys, and a strict narrower that
// refuses every unknown field with the line and column it sits at.

import { LineCounter, isMap, isSeq, parseDocument, stringify } from 'yaml';
import { AccessApiError, isModelId, isRecord, isUpstreamProviderId, newEntityId, type AccessJson } from '../contract/index.js';
import { findWorkspace, withModelAccess, withProviderAccess, type BudgetSetting, type PolicyDocument, type WorkspaceDocument } from './document.js';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SLUG,
  WORKSPACE_PURPOSES,
  canonicalBindings,
  moneyText,
  parseIdpBindings,
  parseMoneyCap,
  parseName,
  parsePolicyLayer,
  parseSlug,
  parseTags,
  policyLayerView,
  type WorkspacePurpose,
} from './model.js';

export const POLICY_FILE_MAX_BYTES = 512 * 1024;
const MAX_ALIASES = 50;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function budgetView(setting: BudgetSetting | null): AccessJson {
  return setting === null ? null : { window: setting.window, limit: moneyText(setting.limitNanoUsd) };
}

/** The file form of a document: money in USD, bindings sorted, the Default workspace first. */
export function documentFile(document: PolicyDocument): Record<string, AccessJson> {
  return {
    version: 1,
    org: {
      policy: policyLayerView(document.org.policy),
      budget: budgetView(document.org.budget),
      keyBudgetDefault: budgetView(document.org.keyBudgetDefault),
      lockIdpBindings: document.org.lockIdpBindings,
    },
    workspaces: document.workspaces.map((workspace) => ({
      id: workspace.id,
      slug: workspace.slug,
      name: workspace.name,
      purpose: workspace.purpose,
      tags: [...workspace.tags],
      status: workspace.status,
      guardrail: policyLayerView(workspace.guardrail),
      rules: policyLayerView(workspace.rules),
      budget: budgetView(workspace.budget),
      keyBudgetDefault: budgetView(workspace.keyBudgetDefault),
      idpBindings: canonicalBindings(workspace.idpBindings).map((binding) => ({ providerId: binding.providerId, group: binding.group, role: binding.role })),
    })),
    // Only the restricted models and providers, and only when there is one: any other is in every workspace.
    ...(document.modelAccess.length === 0 ? {} : { modelAccess: document.modelAccess.map((access) => ({ model: access.modelId, workspaces: access.workspaceIds.map((id) => findWorkspace(document, id)?.slug ?? id) })) }),
    ...(document.providerAccess.length === 0 ? {} : { providerAccess: document.providerAccess.map((access) => ({ provider: access.providerId, workspaces: access.workspaceIds.map((id) => findWorkspace(document, id)?.slug ?? id) })) }),
  };
}

export function exportYaml(document: PolicyDocument): string {
  return `# Tokedex organisation policy. Plan with POST /control/v1/policy/plan; apply the reviewed plan with POST /control/v1/policy/apply.\n${stringify(documentFile(document), { lineWidth: 0 })}`;
}

/** Where a path sits in the file, for an error a person can find. */
interface Located {
  readonly line: number;
  readonly column: number;
}

class FileError extends Error {
  constructor(readonly path: readonly (string | number)[], message: string) {
    super(message);
  }
}

function fileInvalid(message: string, path: string, at: Located): AccessApiError {
  return new AccessApiError('policy_file_invalid', `line ${at.line}, column ${at.column}: ${message}`, { param: path, extra: { line: at.line, column: at.column, path } });
}

function pathText(path: readonly (string | number)[]): string {
  return path.map((segment) => (typeof segment === 'number' ? `[${segment}]` : `.${segment}`)).join('').replace(/^\./, '');
}

/** Walk the parsed file refusing prototype-shaped keys, before anything reads it. */
function assertPlainKeys(value: unknown, path: (string | number)[]): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPlainKeys(entry, [...path, index]));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new FileError([...path, key], `the key ${key} is not allowed`);
    assertPlainKeys(entry, [...path, key]);
  }
}

function narrowKnown(raw: Record<string, unknown>, allowed: readonly string[], path: (string | number)[]): void {
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    const secret = /token|secret|key$/i.test(key) && key !== 'keyBudgetDefault';
    throw new FileError([...path, key], secret ? `unknown field \`${key}\` — policy files never carry secrets` : `unknown field \`${key}\``);
  }
}

/** Re-throw a field parser's refusal at the file path it refused. */
function at<T>(path: (string | number)[], parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof AccessApiError) {
      const param = error.details.param ?? '';
      const segments = param.split(/\.|\[(\d+)\]/).filter((segment) => segment !== undefined && segment !== '').map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment));
      // A parser names paths from its own root; the first segment is that root.
      throw new FileError([...path, ...segments.slice(1)], error.message);
    }
    throw error;
  }
}

function budgetSetting(raw: unknown, path: (string | number)[]): BudgetSetting | null {
  if (raw === null || raw === undefined) return null;
  return at(path, () => parseMoneyCap(raw, 'budget'));
}

function parseWorkspaceEntry(raw: unknown, index: number, current: PolicyDocument, now: number, providers: readonly string[]): WorkspaceDocument {
  const path: (string | number)[] = ['workspaces', index];
  if (!isRecord(raw)) throw new FileError(path, 'a workspace is a mapping');
  narrowKnown(raw, ['id', 'slug', 'name', 'purpose', 'tags', 'status', 'guardrail', 'rules', 'budget', 'keyBudgetDefault', 'idpBindings'], path);
  const slug = at([...path, 'slug'], () => parseSlug(raw['slug'], 'slug'));
  const existing = current.workspaces.find((workspace) => workspace.slug === slug);
  if (raw['id'] !== undefined && raw['id'] !== existing?.id) throw new FileError([...path, 'id'], existing === undefined ? 'a new workspace takes no id; one is minted on apply' : `id does not match the workspace whose slug is ${slug}`);
  const purpose = raw['purpose'] ?? null;
  if (purpose !== null && !(WORKSPACE_PURPOSES as readonly unknown[]).includes(purpose)) throw new FileError([...path, 'purpose'], `purpose is one of ${WORKSPACE_PURPOSES.join(', ')}`);
  const status = raw['status'] ?? existing?.status ?? 'active';
  if (status !== 'active' && status !== 'paused' && status !== 'archived') throw new FileError([...path, 'status'], 'status is active or paused');
  if ((existing?.status === 'archived') !== (status === 'archived')) throw new FileError([...path, 'status'], 'archiving and restoring are their own actions, not a policy file\'s');
  const entry: WorkspaceDocument = {
    id: existing?.id ?? newEntityId('ws', now),
    slug,
    name: at([...path, 'name'], () => parseName(raw['name'], 'name')),
    purpose: purpose as WorkspacePurpose | null,
    tags: raw['tags'] === undefined ? [] : at([...path, 'tags'], () => parseTags(raw['tags'], 'tags')),
    status,
    statusReason: existing?.statusReason ?? null,
    guardrail: at([...path, 'guardrail'], () => parsePolicyLayer(raw['guardrail'], 'guardrail', 'api')),
    rules: at([...path, 'rules'], () => parsePolicyLayer(raw['rules'], 'rules', 'api')),
    budget: budgetSetting(raw['budget'], [...path, 'budget']),
    keyBudgetDefault: budgetSetting(raw['keyBudgetDefault'], [...path, 'keyBudgetDefault']),
    idpBindings: raw['idpBindings'] === undefined ? [] : at([...path, 'idpBindings'], () => parseIdpBindings(raw['idpBindings'], 'idpBindings', { configured: providers, held: existing?.idpBindings ?? [] })),
  };
  if (existing?.status === 'archived') {
    // As on the bindings route, an archived workspace gains no binding: it
    // would grant nothing there, and a restore would bring it to life with
    // no review of its own. Each is judged as parsed (a role spelled
    // workspace_admin is admin), found by its provider and group since the
    // parsed bindings are sorted, and refused where the file has it.
    const sent = (raw['idpBindings'] ?? []) as readonly Record<string, unknown>[];
    const added = sent.findIndex((binding) => {
      const parsed = entry.idpBindings.find((candidate) => candidate.providerId === binding['providerId'] && candidate.group === binding['group'])!;
      return !existing.idpBindings.some((held) => held.providerId === parsed.providerId && held.group === parsed.group && held.role === parsed.role);
    });
    if (added >= 0) throw new FileError([...path, 'idpBindings', added], 'an archived workspace gains no binding until it is restored');
  }
  return entry;
}

/**
 * What the gateway serves, which a newly restricted model or provider must
 * be: undefined before a catalogue loads, when any id is taken as written.
 */
export interface ServedIds {
  readonly model: (modelId: string) => boolean;
  readonly provider: (providerId: string) => boolean;
}

function parseFile(value: unknown, current: PolicyDocument, now: number, providers: readonly string[], served: ServedIds | undefined): PolicyDocument {
  if (!isRecord(value)) throw new FileError([], 'a policy file is a mapping of version, org and workspaces');
  narrowKnown(value, ['version', 'org', 'workspaces', 'modelAccess', 'providerAccess'], []);
  if (value['version'] !== 1) throw new FileError(['version'], 'version is 1');
  const org = value['org'];
  if (!isRecord(org)) throw new FileError(['org'], 'org is a mapping of policy, budget, keyBudgetDefault and lockIdpBindings');
  narrowKnown(org, ['policy', 'budget', 'keyBudgetDefault', 'lockIdpBindings'], ['org']);
  const lock = org['lockIdpBindings'] ?? false;
  if (typeof lock !== 'boolean') throw new FileError(['org', 'lockIdpBindings'], 'lockIdpBindings is true or false');
  const workspacesRaw = value['workspaces'] ?? [];
  if (!Array.isArray(workspacesRaw)) throw new FileError(['workspaces'], 'workspaces is a list');
  const parsed = workspacesRaw.map((entry, index) => parseWorkspaceEntry(entry, index, current, now, providers));
  const slugs = new Set<string>();
  parsed.forEach((workspace, index) => {
    if (slugs.has(workspace.slug)) throw new FileError(['workspaces', index, 'slug'], `slug ${workspace.slug} appears twice`);
    slugs.add(workspace.slug);
  });
  // No prune: a workspace the file leaves out stays as it is.
  const workspaces = current.workspaces.map((workspace) => parsed.find((entry) => entry.id === workspace.id) ?? workspace);
  for (const created of parsed) if (findWorkspace(current, created.id) === undefined) workspaces.push(created);
  const defaultEntry = workspaces.find((workspace) => workspace.id === DEFAULT_WORKSPACE_ID);
  if (defaultEntry !== undefined && defaultEntry.slug !== DEFAULT_WORKSPACE_SLUG) throw new FileError(['workspaces'], 'the Default workspace keeps the slug default');
  const parsedDocument: PolicyDocument = {
    org: {
      policy: at(['org', 'policy'], () => parsePolicyLayer(org['policy'], 'policy', 'api')),
      lockIdpBindings: lock,
      budget: budgetSetting(org['budget'], ['org', 'budget']),
      keyBudgetDefault: budgetSetting(org['keyBudgetDefault'], ['org', 'keyBudgetDefault']),
    },
    workspaces,
    modelAccess: current.modelAccess,
    providerAccess: current.providerAccess,
  };
  const withModels = parseRestrictions(value['modelAccess'], parsedDocument, {
    section: 'modelAccess',
    field: 'model',
    valid: isModelId,
    what: 'a model id',
    held: (document, id) => document.modelAccess.find((access) => access.modelId === id)?.workspaceIds,
    served: served?.model,
    unserved: 'is not a model this gateway serves',
    apply: withModelAccess,
  });
  return parseRestrictions(value['providerAccess'], withModels, {
    section: 'providerAccess',
    field: 'provider',
    valid: isUpstreamProviderId,
    what: 'a provider id',
    held: (document, id) => document.providerAccess.find((access) => access.providerId === id)?.workspaceIds,
    served: served?.provider,
    unserved: 'is not a provider this gateway routes to',
    apply: withProviderAccess,
  });
}

interface RestrictionSection {
  readonly section: 'modelAccess' | 'providerAccess';
  readonly field: 'model' | 'provider';
  readonly valid: (value: unknown) => value is string;
  readonly what: string;
  /** The workspaces a restricted one is in now; undefined when it is not restricted. */
  readonly held: (document: PolicyDocument, id: string) => readonly string[] | undefined;
  readonly served: ((id: string) => boolean) | undefined;
  readonly unserved: string;
  readonly apply: (document: PolicyDocument, id: string, workspaceIds: readonly string[] | null) => PolicyDocument;
}

/**
 * The file's `modelAccess` or `providerAccess`: each entry a model (or
 * provider) and the slugs of the workspaces it is in (`[]` for none), or
 * `all` to lift its restriction. One the file leaves out keeps its access. A
 * newly restricted one must be one the gateway serves; one restricted
 * already may change whatever the catalogue says now.
 */
function parseRestrictions(raw: unknown, document: PolicyDocument, spec: RestrictionSection): PolicyDocument {
  if (raw === undefined || raw === null) return document;
  if (!Array.isArray(raw)) throw new FileError([spec.section], `${spec.section} is a list of { ${spec.field}, workspaces }`);
  const seen = new Set<string>();
  let next = document;
  raw.forEach((entry: unknown, index) => {
    const path: (string | number)[] = [spec.section, index];
    if (!isRecord(entry)) throw new FileError(path, `an entry is a mapping of ${spec.field} and workspaces`);
    narrowKnown(entry, [spec.field, 'workspaces'], path);
    const id = entry[spec.field];
    if (!spec.valid(id)) throw new FileError([...path, spec.field], `${spec.field} is ${spec.what}`);
    if (seen.has(id)) throw new FileError([...path, spec.field], `${spec.field} ${id} appears twice`);
    seen.add(id);
    const listed = entry['workspaces'];
    if (listed === 'all') {
      next = spec.apply(next, id, null);
      return;
    }
    const held = spec.held(document, id);
    if (spec.served !== undefined && held === undefined && !spec.served(id)) throw new FileError([...path, spec.field], `${id} ${spec.unserved}`);
    if (!Array.isArray(listed)) throw new FileError([...path, 'workspaces'], 'workspaces is a list of workspace slugs, or all');
    const ids = listed.map((slug: unknown, at) => {
      const workspace = typeof slug === 'string' ? next.workspaces.find((candidate) => candidate.slug === slug) : undefined;
      if (workspace === undefined) throw new FileError([...path, 'workspaces', at], `${String(slug)} is not a workspace slug in this organisation or file`);
      // As on the route: an archived workspace that has it already (listed, or while it is in every workspace) may stay, so an exported file applies as it is.
      if (workspace.status === 'archived' && held !== undefined && !held.includes(workspace.id)) throw new FileError([...path, 'workspaces', at], `${workspace.slug} is archived; it gains no ${spec.field} until it is restored`);
      return workspace.id;
    });
    next = spec.apply(next, id, [...new Set(ids)]);
  });
  return next;
}

/**
 * Parse a policy file against the current document and the identity
 * providers the providers file configures, which a new or changed binding
 * must name. Every refusal is 400 `policy_file_invalid` with the line,
 * column and path it names.
 */
export function parsePolicyFile(text: string, current: PolicyDocument, now: number, providers: readonly string[], served?: ServedIds): PolicyDocument {
  if (Buffer.byteLength(text, 'utf8') > POLICY_FILE_MAX_BYTES) {
    throw new AccessApiError('policy_file_invalid', `a policy file is at most ${POLICY_FILE_MAX_BYTES / 1024} KiB`, { param: 'document', extra: { line: 1, column: 1, path: '' } });
  }
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { uniqueKeys: true, lineCounter, prettyErrors: false });
  const located = (offset: number | undefined): Located => {
    const position = lineCounter.linePos(offset ?? 0);
    return { line: position.line, column: position.col };
  };
  const firstError = document.errors[0];
  if (firstError !== undefined) throw fileInvalid(firstError.message.split('\n')[0] ?? 'the file is not valid YAML', '', located(firstError.pos[0]));
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: MAX_ALIASES });
  } catch (error) {
    throw fileInvalid(error instanceof Error ? error.message : 'the file could not be read', '', { line: 1, column: 1 });
  }
  try {
    assertPlainKeys(value, []);
    return parseFile(value, current, now, providers, served);
  } catch (error) {
    if (!(error instanceof FileError)) throw error;
    // The deepest node the path reaches, so a missing field points at its parent.
    let segments = [...error.path];
    let node: unknown = undefined;
    while (segments.length > 0) {
      node = document.getIn(segments, true);
      if (node !== undefined) break;
      segments = segments.slice(0, -1);
    }
    const range = (node as { range?: [number, number, number] } | undefined)?.range ?? (isMap(document.contents) || isSeq(document.contents) ? document.contents.range : undefined);
    throw fileInvalid(error.message, pathText(error.path), located(range?.[0]));
  }
}
