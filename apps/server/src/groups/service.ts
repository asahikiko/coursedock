import type { Group, GroupInvitation } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { displayNameOf, type Actor } from '../auth/actor.ts';
import { avatarUrlFor } from '../profile/avatars.ts';
import type { GroupRow, InvitationRow } from '../db/groups.ts';
import type { GroupResource } from '../policy/authorize.ts';
import { removeThreadWorkspaces } from '../sandbox/workspace.ts';

/**
 * Project groups (docs/groups.md): the rules v1 enforced around the rows in
 * `db/groups.ts`, and the DTOs the browser renders.
 */

export const groupResource = (deps: AppDeps, g: GroupRow, actor: Actor): GroupResource =>
  ({ kind: 'group', createdBy: g.created_by, member: deps.groups.isMember(g.id, actor.id) });

/** Every institute currently represented in a group; '' for a member who has not chosen one. */
const affiliationsOf = (deps: AppDeps, groupId: number) => [...new Set(deps.groups.members(groupId).map((m) => m.affiliation ?? ''))];

/**
 * Project groups stay inside one institute. A shared group chat is the one
 * place a student can talk to a classmate the institute boundary otherwise
 * separates, so membership may not cross it. Groups formed before this rule
 * keep working; what is refused is growing them. Returns why `user` may not
 * join, or null when they may.
 */
export function joinRefusal(deps: AppDeps, groupId: number, user: { affiliation: string | null }): string | null {
  if (!user.affiliation) return 'Choose your institute before joining a project group.';
  const codes = affiliationsOf(deps, groupId);
  const foreign = codes.filter((code) => code !== user.affiliation);
  if (!foreign.length) return null;
  const label = codes.length === 1 ? deps.config.institutes[foreign[0]!]?.label : null;
  return label ? `That group belongs to ${label}; project groups stay within one institute.` : 'That group already spans institutes. Ask course staff to split it before adding anyone.';
}

export function groupJson(deps: AppDeps, g: GroupRow, actor: Actor): Group {
  const members = deps.groups.members(g.id);
  const codes = [...new Set(members.map((m) => m.affiliation ?? ''))];
  const institute = codes.length === 1 && codes[0] && deps.config.institutes[codes[0]] ? codes[0] : null;
  return {
    id: g.id,
    name: g.name,
    createdAt: g.created_at,
    createdBy: g.created_by,
    mine: g.created_by !== null && g.created_by === actor.id,
    member: members.some((m) => m.user_id === actor.id),
    institute,
    instituteLabel: institute ? deps.config.institutes[institute]!.label : null,
    // `mixed` marks the groups formed before single-institute membership was enforced, so staff can find and split them.
    mixed: codes.length > 1,
    members: members.map((m) => ({ userId: m.user_id, displayName: displayNameOf({ nickname: m.nickname, legal_name: m.legal_name, email: m.email }), email: m.email, avatarUrl: avatarUrlFor(m.user_id, m.avatar), me: m.user_id === actor.id })),
  };
}

export const invitationJson = (i: InvitationRow): GroupInvitation => ({
  id: i.id,
  group: { id: i.group_id, name: i.group_name },
  from: { id: i.from_user, displayName: displayNameOf({ nickname: i.from_nickname, legal_name: i.from_legal_name, email: i.from_email }) },
  createdAt: i.created_at,
});

/** Removes a group with its shared chats and their workspaces. Callers refuse first while any of those chats is answering. */
export function deleteGroup(deps: AppDeps, groupId: number): { chatIds: number[]; memberIds: number[] } {
  const chatIds = deps.groups.chatIds(groupId);
  const memberIds = deps.groups.memberIds(groupId);
  deps.groups.delete(groupId);
  for (const id of chatIds) removeThreadWorkspaces(deps.env.dataDir, id);
  return { chatIds, memberIds };
}

/** Tells accounts their groups (and so their sidebar) changed; ids only, they refetch. */
export function notifyGroups(deps: AppDeps, userIds: Iterable<number>, groupId: number) {
  for (const id of new Set(userIds)) {
    deps.bus.emit(id, { type: 'groups', groupId });
    deps.bus.emit(id, { type: 'chats' });
  }
}
