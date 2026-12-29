import type { WorkspacesState } from './state.js';
import { type AuthzResource, type ControlPrincipal, principalUserId, type KeyOwner, invalid, keyResource, isRecord } from '../contract/index.js';
import { type KeyTemplate, findTemplate } from './model.js';

/**
 * The resource a `workspace` row authorizes against: the workspace itself.
 * An unknown one is undefined, which the gate answers 404, as it does one
 * outside the caller's reach.
 */
export function workspaceResource(params: Readonly<Record<string, string>>, vs: WorkspacesState): AuthzResource | undefined {
  const workspaceId = params['workspaceId'] ?? '';
  return vs.workspaces.has(workspaceId) ? { workspaceId } : undefined;
}

/**
 * A workspace's spend as a principal reaches it: the workspace, as the
 * principal's own spend there. A reader of the whole workspace's spend
 * reaches it, and so does a developer, whose `spend.read` there covers their
 * own keys; the report then shows that reader those keys alone.
 */
export function spendReach(workspaceId: string, principal: ControlPrincipal): AuthzResource {
  return { workspaceId, userId: principalUserId(principal) };
}

/** What a workspace's spend report authorizes against (`spendReach`); an unknown workspace is undefined, so 404. */
export function workspaceSpendResource(params: Readonly<Record<string, string>>, vs: WorkspacesState, principal: ControlPrincipal): AuthzResource | undefined {
  const workspaceId = params['workspaceId'] ?? '';
  return vs.workspaces.has(workspaceId) ? spendReach(workspaceId, principal) : undefined;
}

/**
 * The template a key preview names and the owner its key would have: the
 * caller's own personal key, or the workspace's. The gate and the handler
 * both read it, so the two never disagree about what is previewed.
 */
export function keyPreviewTarget(workspaceId: string, body: Record<string, unknown>, principal: ControlPrincipal): { readonly template: KeyTemplate | undefined; readonly owner: KeyOwner } {
  const template = body['templateId'] === undefined ? undefined : typeof body['templateId'] === 'string' ? findTemplate(body['templateId']) : undefined;
  if (body['templateId'] !== undefined && template === undefined) throw invalid('templateId', 'templateId names no template');
  const kind = body['owner'] ?? (template?.kind === 'workspace' ? 'workspace' : 'personal');
  if (kind !== 'personal' && kind !== 'workspace') throw invalid('owner', 'owner is personal or workspace');
  if (kind === 'workspace') return { template, owner: { kind: 'service', userId: null, workspaceId } };
  if (principal.kind !== 'user') throw invalid('owner', 'only a signed-in person holds a personal key');
  return { template, owner: { kind: 'personal', userId: principal.userId, workspaceId } };
}

/**
 * What a key preview is authorized against: where its key would land,
 * exactly as `key_body` authorizes the mint of its draft. Never undefined,
 * and it never asks whether the workspace exists: an unknown workspace is
 * refused exactly as one out of reach, `permission` field and all.
 */
export function keyPreviewResource(params: Readonly<Record<string, string>>, body: unknown, principal: ControlPrincipal): AuthzResource {
  return keyResource(keyPreviewTarget(params['workspaceId'] ?? '', isRecord(body) ? body : {}, principal).owner);
}
