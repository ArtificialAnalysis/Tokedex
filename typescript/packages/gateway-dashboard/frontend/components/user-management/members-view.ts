// What the Members page (`members-page.tsx`) and its view of one workspace
// (`WorkspaceMembers`) decide, without React: which tabs the reader gets,
// which workspaces the row above the people offers and when it shows, when
// Invite teammate is offered, and who is offered a member's role there and
// what changing it sends.

import { meAllows, type RoleAssignmentsBody } from '../../../src/user-management/shared.js';
import type { MeView, RoleAssignmentView, UserView } from '../../../src/user-management/shared-dto.js';
import {
  ALL_WORKSPACES,
  invitesInto,
  managesAssignment,
  memberChangeOffer,
  memberChangePlan,
  type MemberRow,
  type WorkspaceAccessView,
  type WorkspaceStage,
  type WorkspaceRole,
  type WorkspaceView,
} from '../../../src/user-management/workspaces.js';

export type MembersTab = 'people' | 'invites' | 'sign-in';

/** The page's tabs: everyone's people tab, the invites for a reader of people, and the sign-in settings for a reader of them. */
export function membersTabs(can: (permission: string) => boolean): readonly MembersTab[] {
  return ['people', ...(can('users.read') ? (['invites'] as const) : []), ...(can('identity.read') ? (['sign-in'] as const) : [])];
}

/**
 * The workspaces the row above the people offers: those whose people the
 * reader reads. An org reader gets every workspace they see; a workspace
 * admin, only the ones they run, though they may work in others.
 */
export function memberWorkspaces<T extends Pick<WorkspaceView, 'id'>>(workspaces: readonly T[], me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): readonly T[] {
  return workspaces.filter((workspace) => meAllows(me, 'users.read', { workspaceId: workspace.id, userId: null }));
}

/**
 * Whether the row of workspaces shows: when there is more than one to choose
 * between, and for the one a workspace admin runs, who manages its people
 * only from there.
 */
export function showsWorkspaceChips(count: number, stage: WorkspaceStage): boolean {
  return count > 1 || (count === 1 && stage === 'scoped');
}

/** The workspace the people are narrowed to (the `workspace` parameter), while the row offers it; otherwise everyone (''). */
export function narrowedWorkspace(offered: readonly Pick<WorkspaceView, 'id'>[], asked: string): string {
  return offered.some((workspace) => workspace.id === asked) ? asked : '';
}

/**
 * Which workspace's people the page asks for: the one the `workspace`
 * parameter names (`all` for everyone, chosen on the row); else everyone
 * while a person's drawer is open (`person`, the `user` parameter), since a
 * link to a person opens them over everyone; else, while the row shows, the
 * workspace the sidebar has selected, so Members follows it as every
 * workspace page does; else everyone.
 */
export function membersAsked(param: string, selected: string | null, chips: boolean, person = false): string {
  if (param !== '') return param === ALL_WORKSPACES ? '' : param;
  if (person) return '';
  return chips && selected !== null && selected !== ALL_WORKSPACES ? selected : '';
}

/**
 * Whether Invite teammate is offered: with the people narrowed to a
 * workspace, while the reader may invite into it, whatever they may do
 * elsewhere (its drawer invites there); with everyone, to whoever may invite
 * (the organisation's drawer asks where).
 */
export function offersInvite(narrowed: Pick<WorkspaceView, 'status' | 'detail'> | null, canInvite: boolean): boolean {
  return narrowed !== null ? invitesInto(narrowed) : canInvite;
}

/** An invite refusal names an existing person only to an organisation-wide reader; keep that boundary when linking to their access. */
export function existingMemberAccessHref(userId: unknown, workspaceId: string | null, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): string | null {
  if (typeof userId !== 'string' || userId === '' || !meAllows(me, 'users.read', {})) return null;
  const query = new URLSearchParams({ workspace: ALL_WORKSPACES, user: userId, userTab: 'access' });
  if (workspaceId !== null && workspaceId !== '' && workspaceId !== ALL_WORKSPACES) {
    query.set('ws', workspaceId);
    query.set('addWorkspace', workspaceId);
  }
  return `/members/?${query.toString()}`;
}

/** A hand-off may suggest a workspace to add, but only an offered, unarchived one not already assigned can be chosen. */
export function workspaceToAdd(asked: string, workspaces: readonly Pick<WorkspaceView, 'id' | 'status'>[], entries: readonly { readonly workspaceId: string }[]): string {
  return workspaces.some((workspace) => workspace.id === asked && workspace.status !== 'archived') && !entries.some((entry) => entry.workspaceId === asked) ? asked : '';
}

/** Whether the reader manages the people of a workspace (its role select and Remove): an org manager of workspaces, or whoever edits its rules. */
export function managesMembers(can: (permission: string) => boolean, access: Pick<WorkspaceAccessView, 'editRules'> | undefined): boolean {
  return can('users.manage') && (can('workspaces.manage') || access?.editRules === true);
}

/** Whether a member's row offers the role select and Remove, rather than their role in words. */
export function offersRoleSelect(row: Pick<MemberRow, 'user' | 'assignment' | 'idp'>, manages: boolean, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): boolean {
  return manages && memberChangeOffer(row, me);
}

/**
 * What choosing a new role in the select (or Remove, a null role) sends,
 * planned on the person as just read: every role the reader manages in the
 * workspace, with the change in place, or why nothing is sent.
 */
export function memberRoleChange(fresh: UserView, row: Pick<MemberRow, 'user' | 'assignment'>, workspaceId: string, role: WorkspaceRole | null, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null, now: number): { readonly body: RoleAssignmentsBody } | { readonly problem: string } {
  return memberChangePlan(fresh, row, workspaceId, role, (assignment: RoleAssignmentView) => managesAssignment(me, assignment), now);
}
