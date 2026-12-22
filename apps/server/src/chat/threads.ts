import { attachmentsRepo } from '../db/attachments.ts';
import { attachmentDto } from './uploads.ts';
import type { Author, ChatMessage, ThreadSummary } from '@coursedock/contracts';
import { isDiscussion, isShared } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { displayNameOf, type Actor } from '../auth/actor.ts';
import type { AuthorColumns, ChatRow } from '../db/threads.ts';
import { parseParts, type MessageRow } from '../db/messages.ts';
import { can, type MessageResource, type ThreadResource } from '../policy/authorize.ts';
import { avatarUrlFor } from '../profile/avatars.ts';
import { threadAssignment } from '../assignments/service.ts';
import { threadExam } from '../exams/service.ts';
import { branchRefusal } from './branches.ts';

/**
 * The bridge between rows and the policy: builds the resources `authorize`
 * decides on, the DTOs the browser renders (with the permissions already
 * decided), and tells everyone who can see a thread that it changed.
 */

/** Course admins by id, for provenance checks. One query per request. */
export const adminIdsOf = (deps: AppDeps) => deps.users.adminIds(deps.env.adminEmails);

/** SQLite's datetime('now') is UTC without a zone marker. */
export const sqliteUtcMs = (value: string) => new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`).getTime();

/** Markdown reduced to its words, for a board's one-line title and excerpt. */
export const plainText = (markdown: string) =>
  markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>)\s*/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** A discussion's title when the author gave none: the opening post's first words, as v1 titled posts. */
export const titleFromContent = (content: string, fallback = 'New post') => plainText(content).slice(0, 60) || fallback;

export function threadResource(deps: AppDeps, thread: ChatRow, actor: Actor, adminIds: Set<number>): ThreadResource {
  const discussion = isDiscussion(thread.visibility);
  return {
    kind: 'thread',
    ownerId: thread.user_id,
    visibility: thread.visibility,
    institute: thread.institute,
    groupId: thread.group_id,
    // Current membership, looked up per request: leaving a group closes its chats at once.
    member: thread.group_id !== null && deps.groups.isMember(thread.group_id, actor.id),
    locked: Boolean(thread.locked),
    adminTouched: discussion && (Boolean(thread.moderated_by_admin) || adminIds.has(thread.user_id)),
    // Only an institute TA's decisions depend on this, so only they pay for the lookup.
    adminReplied: discussion && actor.role === 'institute_ta' && deps.messages.authorIds(thread.id).some((id) => adminIds.has(id)),
  };
}

export function messageResource(thread: ThreadResource, m: MessageRow, adminIds: Set<number>): MessageResource {
  return {
    kind: 'message',
    thread,
    authorId: m.user_id,
    ageMs: Math.max(0, Date.now() - sqliteUtcMs(m.created_at)),
    adminTouched: Boolean(m.moderated_by_admin) || (m.user_id !== null && adminIds.has(m.user_id)),
  };
}

function authorOf(deps: AppDeps, row: AuthorColumns, id: number | null, actor: Actor, adminIds: Set<number>): Author | null {
  if (id === null || !row.author_email) return null;
  const institute = row.author_affiliation && deps.config.institutes[row.author_affiliation] ? row.author_affiliation : null;
  return {
    id,
    name: displayNameOf({ nickname: row.author_nickname, legal_name: row.author_legal_name, email: row.author_email }),
    avatarUrl: avatarUrlFor(id, row.author_avatar),
    staff: adminIds.has(id) || (row.author_staff_role === 'institute_ta' && institute !== null),
    me: id === actor.id,
  };
}

export function threadSummary(deps: AppDeps, thread: ChatRow, actor: Actor, opts: { adminIds: Set<number>; running: boolean }): ThreadSummary {
  const resource = threadResource(deps, thread, actor, opts.adminIds);
  const discussion = isDiscussion(thread.visibility);
  // An assignment chat carries its standing for the sidebar and archives itself once closed and handed in. v1 delivered
  // assignments through announcements, so such a chat also carries an announcement id; the assignment wins.
  const assignment = threadAssignment(deps, thread);
  return {
    id: thread.id,
    title: thread.title,
    createdAt: thread.created_at,
    updatedAt: thread.updated_at,
    pinned: Boolean(thread.pinned),
    archived: Boolean(thread.archived) || Boolean(assignment?.autoArchived),
    running: opts.running,
    visibility: thread.visibility,
    institute: thread.institute,
    instituteLabel: thread.institute ? deps.config.institutes[thread.institute]?.label ?? thread.institute : null,
    author: discussion ? authorOf(deps, thread, thread.user_id, actor, opts.adminIds) : null,
    pinnedGlobal: Boolean(thread.pinned_global),
    locked: Boolean(thread.locked),
    replyCount: discussion ? Math.max(0, thread.message_count - 1) : 0,
    excerpt: discussion && thread.excerpt ? plainText(thread.excerpt).slice(0, 160) || null : null,
    announcement: (assignment || thread.announcement_id === null) ? null : { id: thread.announcement_id, deadline: thread.announcement_deadline, aiEnabled: thread.announcement_ai_enabled !== 0, pinnedByStaff: Boolean(thread.staff_pinned), attendance: Boolean(thread.announcement_attendance) },
    assignment,
    exam: threadExam(deps, thread),
    group: thread.group_id === null ? null : { id: thread.group_id, name: thread.group_name ?? 'Group' },
    // A branch row is bare (docs/branches.md): the sidebar places it under its root, and the root's cards are not repeated.
    branch: thread.parent_chat_id === null ? null : { rootId: thread.parent_chat_id, rootTitle: thread.parent_title ?? 'the original chat', inheritedCount: thread.inherited_count, inheritedFromTitle: thread.inherited_from_title },
    branchCount: thread.branch_count,
    permissions: {
      post: can(actor, 'thread.post', resource),
      rename: can(actor, 'thread.rename', resource),
      moderate: can(actor, 'thread.moderate', resource),
      delete: can(actor, 'thread.delete', resource),
      // Only the owner reads a private chat, so readability is the ownership check.
      branch: branchRefusal(thread) === null && can(actor, 'thread.post', resource),
      copyToGroup: copyRefusal(deps, thread, actor) === null,
    },
  };
}

/**
 * Why a chat cannot be copied into a project group, or null when it can: v1's
 * "Copy to <group>" takes a student's own private chat, never a shared one, a
 * course-delivered one (announcement or assignment, students only) or a
 * branch of one, since those carry course content the group did not receive.
 */
export function copyRefusal(deps: AppDeps, thread: ChatRow, actor: Actor): string | null {
  if (thread.visibility !== 'private') return isShared(thread.visibility) ? 'Only your own private chats can be copied to a group.' : null;
  if (actor.role === 'admin') return null;
  const root = thread.parent_chat_id === null ? thread : deps.threads.get(thread.parent_chat_id) ?? thread;
  if (root.assignment_id !== null) return 'Assignment chats cannot be copied to a group.';
  if (root.exam_id !== null) return 'Exam chats cannot be copied to a group.';
  if (root.announcement_id !== null) return 'Announcement chats cannot be copied to a group.';
  return null;
}

export function messageDto(deps: AppDeps, thread: ThreadResource, m: MessageRow, actor: Actor, adminIds: Set<number>): ChatMessage {
  const resource = messageResource(thread, m, adminIds);
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    parts: parseParts(m),
    ...(m.role === 'user' ? { attachments: attachmentsRepo(deps.db).ofMessage(m.id).map((a) => attachmentDto(m.chat_id, a)) } : {}),
    createdAt: m.created_at,
    status: m.status,
    durationMs: m.duration_ms,
    author: m.role === 'user' ? authorOf(deps, m, m.user_id, actor, adminIds) : null,
    endorsed: Boolean(m.endorsed),
    editedAt: m.edited_at,
    deleted: Boolean(m.deleted),
    inherited: m.inherited_from_chat_id !== null,
    permissions: {
      edit: !m.deleted && can(actor, 'message.edit', resource),
      delete: !m.deleted && m.status !== 'running' && can(actor, 'message.delete', resource),
      endorse: !m.deleted && m.status !== 'running' && can(actor, 'message.endorse', resource),
    },
  };
}

/** Why a moderation request was refused, in the words v1 used. */
export function moderationRefusal(actor: Actor, thread: ThreadResource, touched = thread.adminTouched): string {
  if (thread.visibility === 'private') return 'Only discussions can be moderated.';
  if (actor.role === 'student') return 'Only course staff can moderate posts.';
  if (thread.visibility === 'course' && actor.role !== 'admin') return 'Course-wide posts are moderated by course admins.';
  if (touched) return 'A course admin acted on this. Ask an admin to change it.';
  return 'Not allowed';
}

/**
 * Everyone who can see the thread learns that something in it changed and
 * refetches: the sidebar for a private chat, every member's sidebar and open
 * chat for a group chat, the board and the open thread for a discussion. Ids
 * only; the payload never carries content.
 */
export function notifyThread(deps: AppDeps, thread: Pick<ChatRow, 'id' | 'user_id' | 'visibility' | 'institute' | 'group_id'>) {
  const event = { type: 'thread', chatId: thread.id, visibility: thread.visibility, institute: thread.institute };
  if (thread.visibility === 'private') deps.bus.emit(thread.user_id, event);
  else if (thread.visibility === 'group') { for (const id of thread.group_id !== null ? deps.groups.memberIds(thread.group_id) : [thread.user_id]) deps.bus.emit(id, event); }
  else if (thread.visibility === 'course') deps.bus.broadcast(event, 'all');
  else if (thread.institute) deps.bus.broadcast(event, { institute: thread.institute });
}
