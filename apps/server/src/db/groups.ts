import type { Db } from './index.ts';

/**
 * Project groups: v1's `groups`, `group_members` and `group_invitations`
 * rows, read and written in place (docs/groups.md). A group is a named set of
 * students; its members share the chats whose `chats.group_id` names it.
 * Rules (who may join, single-institute membership, who may delete) live in
 * `groups/service.ts` and `policy/authorize.ts`; this is storage only.
 */
export type GroupRow = {
  id: number;
  name: string;
  created_at: string;
  /** NULL for a group course staff manage: admin-created, or its creator left and nobody remained (v1's rule). */
  created_by: number | null;
};

export type GroupMemberRow = {
  user_id: number;
  email: string;
  nickname: string | null;
  legal_name: string | null;
  avatar: string | null;
  affiliation: string | null;
  disabled: number;
};

export type InvitationRow = {
  id: number;
  group_id: number;
  group_name: string;
  from_user: number;
  from_nickname: string | null;
  from_legal_name: string | null;
  from_email: string;
  to_user: number;
  status: 'pending' | 'accepted' | 'declined';
  created_at: string;
};

const GROUP_COLS = 'g.id, g.name, g.created_at, g.created_by';
const MEMBER_COLS = 'u.id AS user_id, u.email, u.nickname, u.legal_name, u.avatar, u.affiliation, u.disabled';
const INVITATION_COLS = `i.id, i.group_id, g.name AS group_name, i.from_user, f.nickname AS from_nickname, f.legal_name AS from_legal_name, f.email AS from_email,
  i.to_user, i.status, i.created_at`;
const INVITATION_FROM = 'FROM group_invitations i JOIN groups g ON g.id = i.group_id JOIN users f ON f.id = i.from_user';

export function groupsRepo(db: Db) {
  const get = db.prepare(`SELECT ${GROUP_COLS} FROM groups g WHERE g.id = ?`);
  const byName = db.prepare(`SELECT ${GROUP_COLS} FROM groups g WHERE g.name = ?`);
  const listAll = db.prepare(`SELECT ${GROUP_COLS} FROM groups g ORDER BY g.name`);
  const listForUser = db.prepare(`SELECT ${GROUP_COLS} FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = ? ORDER BY g.name`);
  const insert = db.prepare('INSERT INTO groups (name, created_by) VALUES (?, ?)');
  const del = db.prepare('DELETE FROM groups WHERE id = ?');
  const setCreatedBy = db.prepare('UPDATE groups SET created_by = ? WHERE id = ?');
  const members = db.prepare(`SELECT ${MEMBER_COLS} FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY u.email`);
  const memberIds = db.prepare('SELECT user_id FROM group_members WHERE group_id = ? ORDER BY user_id');
  const isMember = db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?');
  const addMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)');
  const removeMember = db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?');
  const chatIds = db.prepare('SELECT id FROM chats WHERE group_id = ? ORDER BY id');
  const deleteChats = db.prepare('DELETE FROM chats WHERE group_id = ?');
  const pendingFor = db.prepare(`SELECT ${INVITATION_COLS} ${INVITATION_FROM} WHERE i.to_user = ? AND i.status = 'pending' ORDER BY i.id DESC`);
  const pending = db.prepare(`SELECT ${INVITATION_COLS} ${INVITATION_FROM} WHERE i.id = ? AND i.status = 'pending'`);
  const pendingExists = db.prepare("SELECT 1 FROM group_invitations WHERE group_id = ? AND to_user = ? AND status = 'pending'");
  const insertInvitation = db.prepare('INSERT INTO group_invitations (group_id, from_user, to_user) VALUES (?, ?, ?)');
  const setStatus = db.prepare('UPDATE group_invitations SET status = ? WHERE id = ?');
  const sentSince = db.prepare('SELECT COUNT(*) AS n FROM group_invitations WHERE from_user = ? AND created_at > ?');
  return {
    get: (id: number) => (get.get(id) as GroupRow | undefined) ?? null,
    byName: (name: string) => (byName.get(name) as GroupRow | undefined) ?? null,
    listAll: () => listAll.all() as GroupRow[],
    /** The groups this account belongs to, by name. */
    listForUser: (userId: number) => listForUser.all(userId) as GroupRow[],
    create: (name: string, createdBy: number | null) => Number(insert.run(name, createdBy).lastInsertRowid),
    /** Removes the group and, through the cascade, its memberships and invitations; its chats go explicitly (a v1-era file has no cascade for them). */
    delete: (id: number) => {
      deleteChats.run(id);
      return del.run(id).changes > 0;
    },
    setCreatedBy: (id: number, userId: number | null) => setCreatedBy.run(userId, id),
    members: (groupId: number) => members.all(groupId) as GroupMemberRow[],
    memberIds: (groupId: number) => (memberIds.all(groupId) as Array<{ user_id: number }>).map((r) => r.user_id),
    isMember: (groupId: number, userId: number) => Boolean(isMember.get(groupId, userId)),
    addMember: (groupId: number, userId: number) => addMember.run(groupId, userId).changes > 0,
    removeMember: (groupId: number, userId: number) => removeMember.run(groupId, userId).changes > 0,
    /** Every chat shared with the group, oldest first. */
    chatIds: (groupId: number) => (chatIds.all(groupId) as Array<{ id: number }>).map((r) => r.id),
    /** Invitations waiting for this account's answer, newest first. */
    pendingFor: (userId: number) => pendingFor.all(userId) as InvitationRow[],
    pending: (id: number) => (pending.get(id) as InvitationRow | undefined) ?? null,
    hasPending: (groupId: number, userId: number) => Boolean(pendingExists.get(groupId, userId)),
    invite: (groupId: number, fromUser: number, toUser: number) => Number(insertInvitation.run(groupId, fromUser, toUser).lastInsertRowid),
    setStatus: (id: number, status: 'accepted' | 'declined') => setStatus.run(status, id),
    /** How many invitations an account has sent since `sinceSqlite` (a `datetime('now')`-style UTC stamp), for the daily limit. */
    sentSince: (fromUser: number, sinceSqlite: string) => (sentSince.get(fromUser, sinceSqlite) as { n: number }).n,
  };
}
