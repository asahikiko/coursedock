import crypto from 'node:crypto';
import type { Db } from '../db/index.ts';
import type { AssignmentAudience, AssignmentInput } from '@coursedock/contracts';

/** A row of v1's `assignments` table. */
export type AssignmentRow = {
  id: number;
  created_by: number;
  announcement_id: number | null;
  title: string;
  instructions: string;
  ai_instructions: string | null;
  state: 'draft' | 'published' | 'closed' | 'grading' | 'released' | 'archived';
  release_at: string;
  due_at: string;
  late_due_at: string | null;
  allow_late: number;
  allow_resubmission: number;
  audience_json: string;
  max_points_milli: number;
  definition_version: number;
  published_at: string | null;
  closed_at: string | null;
  released_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export type QuestionRow = { id: string; assignment_id: number; title: string; prompt: string; max_points_milli: number; sort_order: number; is_bonus: number };

export type SubmissionRow = {
  id: number;
  assignment_id: number;
  user_id: number;
  version: number;
  root_chat_id: number;
  status: 'on_time' | 'late';
  note: string | null;
  submitted_at: string;
  effective_due_at: string | null;
  effective_late_due_at: string | null;
  superseded_at: string | null;
  repository_id: number | null;
  repository_full_name: string | null;
  branch_name: string | null;
  commit_sha: string | null;
  snapshot_dir: string;
  submission_manifest_path: string | null;
  preprocessing_status: string | null;
  repository_capture_mode: string;
  created_at: string;
};

export type ArtifactRow = {
  id: string;
  submission_id: number;
  snapshot_message_id: string | null;
  source_attachment_id: string | null;
  kind: 'attachment' | 'repository_file' | 'repository_commit';
  name: string;
  mime: string | null;
  size: number;
  stored_path: string | null;
  extracted_text: string | null;
  sha256: string | null;
  repository_path: string | null;
  sort_order: number;
};

export type SnapshotChatRow = { id: number; submission_id: number; source_chat_id: number; parent_source_chat_id: number | null; title: string; sort_order: number };
export type SnapshotMessageRow = { id: string; snapshot_chat_id: number; source_message_id: number; role: string; author_type: string; author_user_id: number | null; content: string; created_at: string; sort_order: number };

const now = () => new Date().toISOString();

/**
 * Reads v1's audience JSON. v1 wrote `{type, emails?, label?}`; anything it
 * cannot make sense of is treated as everyone, which is what v1 did too.
 */
export function parseAudience(json: string): AssignmentAudience {
  try {
    const a = JSON.parse(json);
    if (a?.type === 'users' && Array.isArray(a.emails)) return { type: 'users', emails: a.emails.map((e: unknown) => String(e).toLowerCase()) };
    if (a?.type === 'institutes' && Array.isArray(a.institutes)) return { type: 'institutes', institutes: a.institutes.map(String) };
  } catch { /* fall through */ }
  return { type: 'everyone' };
}

/** v1's audience shape, with the label v1's admin page shows. */
export function audienceJson(a: AssignmentAudience): string {
  if (a.type === 'users') return JSON.stringify({ type: 'users', emails: a.emails, label: `Individuals: ${a.emails.join(', ')}` });
  if (a.type === 'institutes') return JSON.stringify({ type: 'institutes', institutes: a.institutes, label: `Institutes: ${a.institutes.join(', ')}` });
  return JSON.stringify({ type: 'everyone', label: 'Everyone' });
}

export function assignmentsRepo(db: Db) {
  const get = db.prepare('SELECT * FROM assignments WHERE id = ?');
  const listAll = db.prepare('SELECT * FROM assignments ORDER BY due_at DESC, id DESC');
  const listDue = db.prepare(`SELECT * FROM assignments WHERE state = 'published' AND julianday(release_at) <= julianday('now') ORDER BY id`);
  const listForUser = db.prepare(
    `SELECT a.* FROM assignments a JOIN chats c ON c.assignment_id = a.id
      WHERE c.user_id = ? AND c.group_id IS NULL AND c.is_public = 0 AND c.parent_chat_id IS NULL AND a.state != 'draft'
      GROUP BY a.id ORDER BY a.due_at, a.id`,
  );
  const questionsOf = db.prepare('SELECT * FROM assignment_questions WHERE assignment_id = ? ORDER BY sort_order, id');
  const insert = db.prepare(
    `INSERT INTO assignments (created_by, title, instructions, ai_instructions, release_at, due_at, late_due_at, allow_late, allow_resubmission, audience_json, max_points_milli)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE assignments SET title = ?, instructions = ?, ai_instructions = ?, release_at = ?, due_at = ?, late_due_at = ?, allow_late = ?, allow_resubmission = ?,
        audience_json = ?, max_points_milli = ?, definition_version = definition_version + 1, updated_at = ? WHERE id = ?`,
  );
  const setState = (column: 'published_at' | 'closed_at' | 'archived_at') => db.prepare(`UPDATE assignments SET state = ?, ${column} = ?, updated_at = ? WHERE id = ?`);
  const stateStmts = { published_at: setState('published_at'), closed_at: setState('closed_at'), archived_at: setState('archived_at') };
  const del = db.prepare(`DELETE FROM assignments WHERE id = ? AND state = 'draft'`);
  const delQuestionsNotIn = (assignmentId: number, keep: string[]) =>
    db.prepare(`DELETE FROM assignment_questions WHERE assignment_id = ?${keep.length ? ` AND id NOT IN (${keep.map(() => '?').join(',')})` : ''}`).run(assignmentId, ...keep);
  const parkQuestionOrder = db.prepare('UPDATE assignment_questions SET sort_order = sort_order + 100000 WHERE assignment_id = ?');
  const upsertQuestion = db.prepare(
    `INSERT INTO assignment_questions (id, assignment_id, title, prompt, max_points_milli, sort_order, is_bonus) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, prompt = excluded.prompt, max_points_milli = excluded.max_points_milli, sort_order = excluded.sort_order, is_bonus = excluded.is_bonus`,
  );

  const extensionOf = db.prepare('SELECT extension_millis FROM assignment_extensions WHERE assignment_id = ? AND user_id = ?');
  const extensionsOf = db.prepare('SELECT user_id, extension_millis, updated_by, updated_at FROM assignment_extensions WHERE assignment_id = ?');
  const putExtension = db.prepare(
    `INSERT INTO assignment_extensions (assignment_id, user_id, extension_millis, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(assignment_id, user_id) DO UPDATE SET extension_millis = excluded.extension_millis, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  );
  const delExtension = db.prepare('DELETE FROM assignment_extensions WHERE assignment_id = ? AND user_id = ?');

  const activeSubmission = db.prepare(
    `SELECT * FROM assignment_submissions WHERE assignment_id = ? AND user_id = ? AND superseded_at IS NULL ORDER BY version DESC LIMIT 1`,
  );
  const activeSubmissions = db.prepare(`SELECT * FROM assignment_submissions WHERE assignment_id = ? AND superseded_at IS NULL`);
  const submissionsOf = db.prepare('SELECT * FROM assignment_submissions WHERE assignment_id = ? AND user_id = ? ORDER BY version DESC');
  const getSubmission = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?');
  const insertSubmission = db.prepare(
    `INSERT INTO assignment_submissions
       (assignment_id, user_id, version, root_chat_id, status, note, submitted_at, effective_due_at, effective_late_due_at,
        repository_id, repository_full_name, branch_name, commit_sha, repository_capture_mode, snapshot_dir, submission_manifest_path, preprocessing_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const supersede = db.prepare('UPDATE assignment_submissions SET superseded_at = ? WHERE id = ?');
  const insertSnapshotChat = db.prepare('INSERT INTO submission_snapshot_chats (submission_id, source_chat_id, parent_source_chat_id, title, sort_order) VALUES (?, ?, ?, ?, ?)');
  const insertSnapshotMessage = db.prepare(
    `INSERT INTO submission_snapshot_messages (id, submission_id, snapshot_chat_id, source_message_id, role, author_type, author_user_id, content, created_at, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertArtifact = db.prepare(
    `INSERT INTO submission_artifacts (id, submission_id, snapshot_message_id, source_attachment_id, kind, name, mime, size, stored_path, extracted_text, sha256, repository_path, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const artifactsOf = db.prepare('SELECT * FROM submission_artifacts WHERE submission_id = ? ORDER BY sort_order, id');
  const artifactCounts = db.prepare('SELECT submission_id, COUNT(*) AS n FROM submission_artifacts WHERE submission_id IN (SELECT id FROM assignment_submissions WHERE assignment_id = ?) GROUP BY submission_id');
  const getArtifact = db.prepare('SELECT * FROM submission_artifacts WHERE id = ? AND submission_id = ?');
  const snapshotChatsOf = db.prepare('SELECT * FROM submission_snapshot_chats WHERE submission_id = ? ORDER BY sort_order, id');
  const snapshotMessagesOf = db.prepare('SELECT * FROM submission_snapshot_messages WHERE submission_id = ? ORDER BY snapshot_chat_id, sort_order, id');

  const writeDefinition = (id: number, input: AssignmentInput) => {
    const questions = input.questions.map((q, i) => ({ ...q, id: q.id ?? `question_${crypto.randomUUID()}`, order: i }));
    delQuestionsNotIn(id, questions.map((q) => q.id));
    parkQuestionOrder.run(id); // reordering must not trip UNIQUE (assignment_id, sort_order) midway
    for (const q of questions) upsertQuestion.run(q.id, id, q.title, q.prompt, q.maxPointsMilli, q.order, q.bonus ? 1 : 0);
  };
  // v1's column holds the regular maximum; bonus questions add on top of it.
  const maxPoints = (input: AssignmentInput) => input.questions.reduce((s, q) => s + (q.bonus ? 0 : q.maxPointsMilli), 0);

  return {
    get: (id: number) => (get.get(id) as AssignmentRow | undefined) ?? null,
    listAll: () => listAll.all() as AssignmentRow[],
    /** Published assignments whose release time has passed: what the delivery sweep works through. */
    listDue: () => listDue.all() as AssignmentRow[],
    /** Assignments a user has a chat for, soonest due first. */
    listForUser: (userId: number) => listForUser.all(userId) as AssignmentRow[],
    questionsOf: (id: number) => questionsOf.all(id) as QuestionRow[],
    create: (createdBy: number, input: AssignmentInput) => {
      const id = Number(insert.run(createdBy, input.title, input.instructions, input.aiInstructions || null, input.releaseAt, input.dueAt, input.lateDueAt,
        input.allowLate ? 1 : 0, input.allowResubmission ? 1 : 0, audienceJson(input.audience), maxPoints(input)).lastInsertRowid);
      writeDefinition(id, input);
      return id;
    },
    update: (id: number, input: AssignmentInput) => {
      update.run(input.title, input.instructions, input.aiInstructions || null, input.releaseAt, input.dueAt, input.lateDueAt,
        input.allowLate ? 1 : 0, input.allowResubmission ? 1 : 0, audienceJson(input.audience), maxPoints(input), now(), id);
      writeDefinition(id, input);
    },
    setState: (id: number, state: 'published' | 'closed' | 'archived') => {
      const column = state === 'published' ? 'published_at' : state === 'closed' ? 'closed_at' : 'archived_at';
      stateStmts[column].run(state, now(), now(), id);
    },
    deleteDraft: (id: number) => del.run(id).changes > 0,

    extensionFor: (assignmentId: number, userId: number) => (extensionOf.get(assignmentId, userId) as { extension_millis: number } | undefined)?.extension_millis ?? 0,
    extensionsOf: (assignmentId: number) => extensionsOf.all(assignmentId) as Array<{ user_id: number; extension_millis: number; updated_by: number; updated_at: string }>,
    setExtension: (assignmentId: number, userId: number, millis: number, by: number) => putExtension.run(assignmentId, userId, millis, by, now()),
    clearExtension: (assignmentId: number, userId: number) => delExtension.run(assignmentId, userId).changes > 0,

    activeSubmission: (assignmentId: number, userId: number) => (activeSubmission.get(assignmentId, userId) as SubmissionRow | undefined) ?? null,
    activeSubmissions: (assignmentId: number) => activeSubmissions.all(assignmentId) as SubmissionRow[],
    submissionsOf: (assignmentId: number, userId: number) => submissionsOf.all(assignmentId, userId) as SubmissionRow[],
    getSubmission: (id: number) => (getSubmission.get(id) as SubmissionRow | undefined) ?? null,
    insertSubmission: (s: {
      assignmentId: number; userId: number; version: number; rootChatId: number; status: 'on_time' | 'late'; note: string | null; submittedAt: string;
      effectiveDueAt: string; effectiveLateDueAt: string | null; repository: { id: number; fullName: string; branch: string | null; commitSha: string } | null;
      snapshotDir: string; manifestPath: string | null;
    }) => Number(insertSubmission.run(
      s.assignmentId, s.userId, s.version, s.rootChatId, s.status, s.note, s.submittedAt, s.effectiveDueAt, s.effectiveLateDueAt,
      s.repository?.id ?? null, s.repository?.fullName ?? null, s.repository?.branch ?? null, s.repository?.commitSha ?? null, 'reference',
      s.snapshotDir, s.manifestPath, null,
    ).lastInsertRowid),
    supersede: (id: number, at: string) => supersede.run(at, id),
    insertSnapshotChat: (submissionId: number, sourceChatId: number, parentSourceChatId: number | null, title: string, order: number) =>
      Number(insertSnapshotChat.run(submissionId, sourceChatId, parentSourceChatId, title, order).lastInsertRowid),
    insertSnapshotMessage: (m: { id: string; submissionId: number; snapshotChatId: number; sourceMessageId: number; role: string; authorType: string; authorUserId: number | null; content: string; createdAt: string; order: number }) =>
      insertSnapshotMessage.run(m.id, m.submissionId, m.snapshotChatId, m.sourceMessageId, m.role, m.authorType, m.authorUserId, m.content, m.createdAt, m.order),
    insertArtifact: (a: { id: string; submissionId: number; snapshotMessageId: string | null; sourceAttachmentId: string | null; kind: ArtifactRow['kind']; name: string; mime: string | null; size: number; storedPath: string | null; extractedText: string | null; sha256: string | null; repositoryPath: string | null; order: number }) =>
      insertArtifact.run(a.id, a.submissionId, a.snapshotMessageId, a.sourceAttachmentId, a.kind, a.name, a.mime, a.size, a.storedPath, a.extractedText, a.sha256, a.repositoryPath, a.order),
    artifactsOf: (submissionId: number) => artifactsOf.all(submissionId) as ArtifactRow[],
    artifactCounts: (assignmentId: number) => new Map((artifactCounts.all(assignmentId) as Array<{ submission_id: number; n: number }>).map((r) => [r.submission_id, r.n])),
    getArtifact: (id: string, submissionId: number) => (getArtifact.get(id, submissionId) as ArtifactRow | undefined) ?? null,
    snapshotChatsOf: (submissionId: number) => snapshotChatsOf.all(submissionId) as SnapshotChatRow[],
    snapshotMessagesOf: (submissionId: number) => snapshotMessagesOf.all(submissionId) as SnapshotMessageRow[],

    /** v1's admin setting for the per-file upload ceiling, when its table exists in this database. */
    maxUploadBytes: (fallback: number) => {
      try { return (db.prepare('SELECT max_upload_bytes FROM submission_preprocessing_settings WHERE id = 1').get() as { max_upload_bytes: number } | undefined)?.max_upload_bytes ?? fallback; } catch { return fallback; }
    },
  };
}
