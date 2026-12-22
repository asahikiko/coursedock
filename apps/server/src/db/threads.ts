import type { ThreadVisibility } from '@coursedock/contracts';
import type { Db } from './index.ts';
import { nowIso } from './index.ts';

/** Profile columns joined for whoever a row belongs to, enough to name and picture them. */
export type AuthorColumns = {
  author_nickname: string | null;
  author_legal_name: string | null;
  author_email: string | null;
  author_avatar: string | null;
  author_staff_role: 'student' | 'institute_ta' | null;
  author_affiliation: string | null;
};

export type ChatRow = AuthorColumns & {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
  updated_at: string;
  last_route_id: string | null;
  last_effort: string | null;
  /** Derived from v1's `group_id`, `is_public` and `audience_affiliation` columns. */
  visibility: ThreadVisibility;
  /** The project group a `group` chat is shared with (v1 `group_id`), else null. */
  group_id: number | null;
  group_name: string | null;
  /** Institute code of a TA-queue question (v1 `audience_affiliation`), else null. */
  institute: string | null;
  pinned_global: number;
  locked: number;
  /** A course admin pinned, locked or otherwise acted on this thread; an institute TA may not undo it. */
  moderated_by_admin: number;
  /** The viewer's own chat_prefs row (or the owner's when no viewer is named), folded with the announcement's staff decisions. */
  pinned: number;
  archived: number;
  /** Set on a delivered course announcement; the row may be gone if staff retracted it. */
  announcement_id: number | null;
  /** Reply-mode snapshot taken at delivery (0 = replies are saved for staff, no AI turn). */
  announcement_ai_enabled: number | null;
  announcement_deadline: string | null;
  /** 1 when the announcement is an attendance check (`announcements.attendance`); 0 once it is withdrawn. */
  announcement_attendance: number;
  /** 1 while course staff pin the announcement (`pin_until` forever or in the future). */
  staff_pinned: number;
  /** The assignment this chat was released for, or null. A v1-released one also carries the announcement it came through. */
  assignment_id: number | null;
  /** The exam this chat belongs to (docs/exams.md), or null. */
  exam_id: number | null;
  /** On the session of one exam problem: that problem's place on the owner's paper. Null on the exam's own chat. */
  exam_item: number | null;
  /** A branch: the root chat this one was forked from (one level deep, so the root has no parent of its own). */
  parent_chat_id: number | null;
  parent_title: string | null;
  /** Branches forked from this chat; 0 on a branch. */
  branch_count: number;
  /** On a branch: how many messages were copied in at the fork (they open the transcript). */
  inherited_count: number;
  /** On a branch: the title of the chat the messages were copied from (the root or a sibling), null once it is gone. */
  inherited_from_title: string | null;
  /** Non-deleted user and assistant messages. */
  message_count: number;
  /** The opening post's first 200 characters. */
  excerpt: string | null;
};

/**
 * Pinned and archived are the viewer's preferences for ordinary chats. For an
 * announcement chat the announcement itself decides too: staff pin it for
 * every recipient with `pin_until`, and it counts as archived once staff
 * archive it or its `auto_archive_at` passes. Both are computed here against
 * the current time so nothing has to run on a schedule.
 */
const COLS = `
  c.id, c.user_id, c.title, c.created_at, c.updated_at, c.last_route_id, c.last_effort,
  CASE WHEN c.group_id IS NOT NULL THEN 'group' WHEN c.is_public = 0 THEN 'private' WHEN c.audience_affiliation IS NULL THEN 'course' ELSE 'institute' END AS visibility,
  CASE WHEN c.is_public = 1 THEN c.audience_affiliation END AS institute,
  c.group_id, g.name AS group_name,
  c.pinned_global, c.locked, c.moderated_by_admin,
  c.announcement_id, c.announcement_ai_enabled, a.deadline AS announcement_deadline,
  CASE WHEN a.attendance IS NOT NULL THEN 1 ELSE 0 END AS announcement_attendance, c.assignment_id, c.exam_id, c.exam_item, c.parent_chat_id, pc.title AS parent_title,
  (SELECT COUNT(*) FROM chats b WHERE b.parent_chat_id = c.id) AS branch_count,
  CASE WHEN c.parent_chat_id IS NULL THEN 0 ELSE
    (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.inherited_from_chat_id IS NOT NULL AND m.deleted = 0 AND m.role IN ('user', 'assistant')) END AS inherited_count,
  CASE WHEN c.parent_chat_id IS NULL THEN NULL ELSE
    (SELECT s.title FROM messages m JOIN chats s ON s.id = m.inherited_from_chat_id WHERE m.chat_id = c.id AND m.inherited_from_chat_id IS NOT NULL ORDER BY m.id LIMIT 1) END AS inherited_from_title,
  CASE WHEN a.pin_until = 'forever' OR a.pin_until > @now THEN 1 ELSE 0 END AS staff_pinned,
  CASE WHEN COALESCE(p.pinned, 0) = 1 OR a.pin_until = 'forever' OR a.pin_until > @now THEN 1 ELSE 0 END AS pinned,
  CASE WHEN COALESCE(p.archived, 0) = 1 OR a.archived = 1 OR a.auto_archive_at <= @now THEN 1 ELSE 0 END AS archived,
  au.nickname AS author_nickname, au.legal_name AS author_legal_name, au.email AS author_email, au.avatar AS author_avatar,
  au.staff_role AS author_staff_role, au.affiliation AS author_affiliation,
  (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.deleted = 0 AND m.role IN ('user', 'assistant')) AS message_count,
  (SELECT substr(m.content, 1, 200) FROM messages m WHERE m.chat_id = c.id AND m.role = 'user' AND m.deleted = 0 ORDER BY m.id LIMIT 1) AS excerpt`;

/** `@viewer` picks whose preferences are joined; null means the owner's, which is what a private chat's caller expects. */
const FROM = `FROM chats c
  LEFT JOIN users au ON au.id = c.user_id
  LEFT JOIN chats pc ON pc.id = c.parent_chat_id
  LEFT JOIN chat_prefs p ON p.chat_id = c.id AND p.user_id = COALESCE(@viewer, c.user_id)
  LEFT JOIN announcements a ON a.id = c.announcement_id
  LEFT JOIN groups g ON g.id = c.group_id`;

export function threadsRepo(db: Db) {
  // The sidebar: the viewer's own private chats plus every chat of the groups they are in (membership decides, not who opened it).
  const listPrivate = db.prepare(
    `SELECT ${COLS} ${FROM} WHERE c.is_public = 0 AND c.exam_item IS NULL AND ((c.group_id IS NULL AND c.user_id = @userId)
        OR c.group_id IN (SELECT gm.group_id FROM group_members gm WHERE gm.user_id = @userId))
      ORDER BY pinned DESC, c.updated_at DESC, c.id DESC`,
  );
  const listCourse = db.prepare(
    `SELECT ${COLS} ${FROM} WHERE c.is_public = 1 AND c.audience_affiliation IS NULL AND c.group_id IS NULL
      ORDER BY c.pinned_global DESC, c.updated_at DESC, c.id DESC`,
  );
  const listInstitute = db.prepare(
    `SELECT ${COLS} ${FROM} WHERE c.is_public = 1 AND c.audience_affiliation = @institute AND c.group_id IS NULL
      ORDER BY c.pinned_global DESC, c.updated_at DESC, c.id DESC`,
  );
  const get = db.prepare(`SELECT ${COLS} ${FROM} WHERE c.id = @id`);
  const listGroup = db.prepare(`SELECT ${COLS} ${FROM} WHERE c.group_id = @groupId ORDER BY c.id`);
  // The student's chat for an assignment: the root of the family v1 delivered, or the one v2 created.
  const assignmentChat = db.prepare(
    `SELECT ${COLS} ${FROM} WHERE c.assignment_id = @assignmentId AND c.user_id = @userId AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL
      ORDER BY c.id LIMIT 1`,
  );
  const assignmentChats = db.prepare(`SELECT c.id, c.user_id FROM chats c WHERE c.assignment_id = ? AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL ORDER BY c.id`);
  const insert = db.prepare(`INSERT INTO chats (user_id, title, is_public, audience_affiliation) VALUES (?, ?, ?, ?)`);
  const insertGroup = db.prepare(`INSERT INTO chats (user_id, group_id, title) VALUES (?, ?, ?)`);
  const insertAssignment = db.prepare(`INSERT INTO chats (user_id, title, assignment_id) VALUES (?, ?, ?)`);
  // A recipient's own chat for an exam (exam_item NULL): the rules and the list of problems, and the record of delivery.
  // The sessions of the problems are chats too (exam_item set); they are reached through the exam, never listed in the sidebar.
  const examChat = db.prepare(
    `SELECT ${COLS} ${FROM} WHERE c.exam_id = @examId AND c.user_id = @userId AND c.exam_item IS NULL AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL
      ORDER BY c.id LIMIT 1`,
  );
  const examChats = db.prepare(`SELECT c.id, c.user_id FROM chats c WHERE c.exam_id = ? AND c.exam_item IS NULL AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL ORDER BY c.id`);
  const examChatsOfUser = db.prepare(`SELECT c.id, c.exam_id FROM chats c WHERE c.user_id = ? AND c.exam_id IS NOT NULL AND c.exam_item IS NULL AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL ORDER BY c.id`);
  const examItemChats = db.prepare(`SELECT c.id FROM chats c WHERE c.exam_id = ? AND c.user_id = ? AND c.exam_item IS NOT NULL ORDER BY c.id`);
  const insertExam = db.prepare(`INSERT INTO chats (user_id, title, exam_id) VALUES (?, ?, ?)`);
  const insertExamItem = db.prepare(`INSERT INTO chats (user_id, title, exam_id, exam_item) VALUES (?, ?, ?, ?)`);
  // A branch row carries only its parent: the assignment, announcement, workspace and repository are the root's.
  const insertBranch = db.prepare(`INSERT INTO chats (user_id, parent_chat_id, title, last_route_id, last_effort) VALUES (?, ?, ?, ?, ?)`);
  const branchIds = db.prepare(`SELECT id FROM chats WHERE parent_chat_id = ? ORDER BY id`);
  const touch = db.prepare(`UPDATE chats SET updated_at = datetime('now') WHERE id = ?`);
  const setTitle = db.prepare(`UPDATE chats SET title = ?, title_auto = ? WHERE id = ?`);
  const setRoute = db.prepare(`UPDATE chats SET last_route_id = ?, last_effort = ? WHERE id = ?`);
  const setModeration = db.prepare(
    `UPDATE chats SET pinned_global = COALESCE(?, pinned_global), locked = COALESCE(?, locked),
       moderated_by_admin = MAX(moderated_by_admin, ?) WHERE id = ?`,
  );
  const upsertPref = db.prepare(
    `INSERT INTO chat_prefs (user_id, chat_id, pinned, archived) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, chat_id) DO UPDATE SET pinned = excluded.pinned, archived = excluded.archived`,
  );
  const del = db.prepare(`DELETE FROM chats WHERE id = ?`);
  return {
    /** The viewer's private chats, announcements included, and the chats of their groups, for the sidebar. */
    listForUser: (userId: number) => listPrivate.all({ userId, viewer: userId, now: nowIso() }) as ChatRow[],
    /** Every chat shared with one group, oldest first, with the viewer's preferences. */
    listForGroup: (groupId: number, viewerId: number) => listGroup.all({ groupId, viewer: viewerId, now: nowIso() }) as ChatRow[],
    /** One board: every course-wide post, or one institute's TA-queue questions. Pinned first, then most recent. */
    listDiscussions: (visibility: 'course' | 'institute', institute: string | null, viewerId: number) =>
      (visibility === 'course'
        ? listCourse.all({ viewer: viewerId, now: nowIso() })
        : listInstitute.all({ institute, viewer: viewerId, now: nowIso() })) as ChatRow[],
    /** Any v2 thread by id, with the viewer's (or, unnamed, the owner's) preferences; readability is the policy's decision, not this lookup's. */
    get: (id: number, viewerId: number | null = null) => (get.get({ id, viewer: viewerId, now: nowIso() }) as ChatRow | undefined) ?? null,
    createForAssignment: (userId: number, assignmentId: number, title: string) => Number(insertAssignment.run(userId, title, assignmentId).lastInsertRowid),
    assignmentChatFor: (assignmentId: number, userId: number) => (assignmentChat.get({ assignmentId, userId, viewer: userId, now: nowIso() }) as ChatRow | undefined) ?? null,
    /** Every recipient's root chat for an assignment: who it was delivered to. */
    assignmentChats: (assignmentId: number) => assignmentChats.all(assignmentId) as Array<{ id: number; user_id: number }>,
    createForExam: (userId: number, examId: number, title: string) => Number(insertExam.run(userId, title, examId).lastInsertRowid),
    examChatFor: (examId: number, userId: number) => (examChat.get({ examId, userId, viewer: userId, now: nowIso() }) as ChatRow | undefined) ?? null,
    /** Every recipient's chat for an exam: who it was delivered to. */
    examChats: (examId: number) => examChats.all(examId) as Array<{ id: number; user_id: number }>,
    /** The exams one account received. */
    examChatsOfUser: (userId: number) => examChatsOfUser.all(userId) as Array<{ id: number; exam_id: number }>,
    /** The session of one problem of one student's paper. */
    createForExamItem: (userId: number, examId: number, position: number, title: string) => Number(insertExamItem.run(userId, title, examId, position).lastInsertRowid),
    /** The problem sessions one student holds for an exam. */
    examItemChatIds: (examId: number, userId: number) => (examItemChats.all(examId, userId) as Array<{ id: number }>).map((r) => r.id),
    /** A branch under `rootId`, with the picker state of the chat it forks so the next turn reopens on the same model. */
    createBranch: (userId: number, rootId: number, title: string, picker: { routeId: string | null; effort: string | null }) =>
      Number(insertBranch.run(userId, rootId, title, picker.routeId, picker.effort).lastInsertRowid),
    /** The branches forked from a root, oldest first. */
    branchIds: (rootId: number) => (branchIds.all(rootId) as Array<{ id: number }>).map((r) => r.id),
    create: (userId: number, title = 'New chat', opts: { visibility: Exclude<ThreadVisibility, 'group'>; institute: string | null } = { visibility: 'private', institute: null }) =>
      Number(insert.run(userId, title, opts.visibility === 'private' ? 0 : 1, opts.visibility === 'institute' ? opts.institute : null).lastInsertRowid),
    /** A chat shared with a project group; `userId` is who opened it, membership decides who reads it. */
    createInGroup: (userId: number, groupId: number, title = 'New chat') => Number(insertGroup.run(userId, groupId, title).lastInsertRowid),
    touch: (id: number) => touch.run(id),
    setTitle: (id: number, title: string, auto: boolean) => setTitle.run(title, auto ? 1 : 0, id),
    setLastRoute: (id: number, routeId: string, effort: string) => setRoute.run(routeId, effort, id),
    /** Pin or lock. `adminMark` records that a course admin decided, which outranks the institute TA afterwards. */
    setModeration: (id: number, patch: { pinnedGlobal?: boolean; locked?: boolean; adminMark: boolean }) =>
      setModeration.run(
        patch.pinnedGlobal === undefined ? null : patch.pinnedGlobal ? 1 : 0,
        patch.locked === undefined ? null : patch.locked ? 1 : 0,
        patch.adminMark ? 1 : 0,
        id,
      ),
    setPrefs: (userId: number, chatId: number, pinned: boolean, archived: boolean) =>
      upsertPref.run(userId, chatId, pinned ? 1 : 0, archived ? 1 : 0),
    delete: (id: number) => del.run(id).changes > 0,
  };
}
