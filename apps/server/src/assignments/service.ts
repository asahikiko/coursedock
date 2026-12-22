import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { deriveActor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import type { ChatRow } from '../db/threads.ts';
import type { UserRow } from '../db/users.ts';
import { logger } from '../util/log.ts';
import { GRADE_RELEASE_ALL, SUBMISSION_UPLOAD, type AssignmentRecipient, type GradeRelease, type RegradeRequest, type ReleasedGrade, type StaffRegradeRequest, type StaffAssignment, type StudentAssignment, type Submission, type SubmissionArtifact, type ThreadAssignment } from '@coursedock/contracts';
import { parseAudience, type ArtifactRow, type AssignmentRow, type QuestionRow, type SubmissionRow } from './repo.ts';
import { acceptsSubmissions, closedReason, effectiveDeadline, formatMilliPoints, submissionTiming } from './timing.ts';
import { openingMessage } from './instructions.ts';
import { familyRunningById } from '../chat/branches.ts';
import { parseQuestionScores, releaseFor, type RegradeRow, type ReleaseRow } from '../grading/repo.ts';

const log = logger('assignments');

export class SubmissionError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

// ------------------------------------------------------------------ release

/** Who the audience resolves to today. Unknown emails are simply not there yet. */
export function recipientsFor(deps: AppDeps, a: AssignmentRow): UserRow[] {
  const audience = parseAudience(a.audience_json);
  const active = deps.users.listActive();
  if (audience.type === 'everyone') return active;
  if (audience.type === 'institutes') { const set = new Set(audience.institutes); return active.filter((u) => u.affiliation && set.has(u.affiliation)); }
  const set = new Set(audience.emails);
  return active.filter((u) => set.has(u.email.toLowerCase()));
}

/**
 * Gives every recipient without one their assignment chat. Idempotent: the chat
 * is the delivery record, so a recipient who joins the audience later (a new
 * registration, an institute added to the audience) is picked up by the next
 * sweep. Returns the user ids that received a chat this time.
 */
export function deliverAssignment(deps: AppDeps, a: AssignmentRow): number[] {
  if (a.state !== 'published' || new Date(a.release_at).getTime() > Date.now()) return [];
  const existing = new Set(deps.threads.assignmentChats(a.id).map((c) => c.user_id));
  const questions = deps.assignments.questionsOf(a.id);
  const created: number[] = [];
  for (const u of recipientsFor(deps, a)) {
    if (existing.has(u.id)) continue;
    deps.db.exec('BEGIN IMMEDIATE');
    try {
      if (!deps.threads.assignmentChatFor(a.id, u.id)) {
        const chatId = deps.threads.createForAssignment(u.id, a.id, a.title.slice(0, 120));
        deps.messages.insertNote(chatId, openingMessage(a, questions));
        created.push(u.id);
      }
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
  }
  for (const id of created) deps.bus.emit(id, { type: 'chats' });
  if (created.length) log.info('assignment delivered', { id: a.id, recipients: created.length });
  return created;
}

/** The 30-second sweep: every published assignment whose release time has passed. */
export function deliverDueAssignments(deps: AppDeps): void {
  for (const a of deps.assignments.listDue()) {
    try { deliverAssignment(deps, a); } catch (err) { log.error('assignment delivery failed', { id: a.id, error: String((err as Error).message ?? err) }); }
  }
}

// ------------------------------------------------------------- student view

/** The report's limits: one file, bounded by size only (v1's admin setting still overrides the default). */
export const uploadPolicy = (deps: AppDeps) => ({
  maxFiles: SUBMISSION_UPLOAD.maxFiles,
  maxBytes: deps.assignments.maxUploadBytes(SUBMISSION_UPLOAD.defaultMaxBytes),
});

export const receiptOf = (s: SubmissionRow) => `A${s.assignment_id}-S${s.id}-V${s.version}`;
const repositoryOf = (s: SubmissionRow) => (s.commit_sha ? { fullName: s.repository_full_name ?? '', commitSha: s.commit_sha, branch: s.branch_name, captureMode: s.repository_capture_mode || 'snapshot' } : null);
const latestOf = (s: SubmissionRow | null) => (s ? { id: s.id, version: s.version, status: s.status, submittedAt: s.submitted_at, note: s.note ?? '', receipt: receiptOf(s), repository: repositoryOf(s) } : null);

export const questionJson = (q: QuestionRow) => ({ id: q.id, title: q.title, prompt: q.prompt, maxPoints: formatMilliPoints(q.max_points_milli), maxPointsMilli: q.max_points_milli, bonus: Boolean(q.is_bonus) });

/** Points of the bonus questions, on top of the assignment's maximum. */
export const bonusPointsMilli = (questions: QuestionRow[]) => questions.reduce((s, q) => s + (q.is_bonus ? q.max_points_milli : 0), 0);

/** A student's score as they see it, when a release covers their institute; null otherwise. */
export function releasedGrade(deps: AppDeps, a: AssignmentRow, userId: number, institute: string | null, questions = deps.assignments.questionsOf(a.id)): ReleasedGrade | null {
  const release = releaseFor(deps.scores.releasesOf(a.id), institute);
  const score = release ? deps.scores.get(a.id, userId) : null;
  if (!release || !score) return null;
  const perQuestion = new Map(parseQuestionScores(score.questions_json).map((q) => [q.questionId, q]));
  return {
    score: formatMilliPoints(score.score_milli), maxPoints: formatMilliPoints(a.max_points_milli), bonusPoints: formatMilliPoints(bonusPointsMilli(questions)), feedback: score.feedback ?? '',
    questions: questions.map((q) => {
      const v = perQuestion.get(q.id);
      return { questionId: q.id, title: q.title, score: v?.scoreMilli == null ? null : formatMilliPoints(v.scoreMilli), maxPoints: formatMilliPoints(q.max_points_milli), bonus: Boolean(q.is_bonus), feedback: v?.feedback ?? '' };
    }),
    releasedAt: release.released_at, updatedAt: score.updated_at,
  };
}

export const regradeJson = (r: RegradeRow): RegradeRequest => ({
  id: r.id, body: r.body, status: r.status, response: r.response ?? '', createdAt: r.created_at, updatedAt: r.updated_at, resolvedAt: r.resolved_at,
});

/**
 * Where a student stands on regrades: only with a released score. They may write or change
 * a request until the deadline set on the release that covers them, unless staff resolved it.
 */
export function regradeState(deps: AppDeps, a: AssignmentRow, userId: number, institute: string | null, at = new Date()): StudentAssignment['regrade'] {
  const release = releaseFor(deps.scores.releasesOf(a.id), institute);
  if (!release || !deps.scores.get(a.id, userId)) return null;
  const dueAt = deps.scores.regradeWindows(a.id).get(release.institute) ?? null;
  const row = deps.scores.regradeOf(a.id, userId);
  return { dueAt, open: dueAt !== null && at < new Date(dueAt) && row?.status !== 'resolved', request: row ? regradeJson(row) : null };
}

type StudentStanding = {
  extensionMillis: number; effectiveDueAt: string; effectiveLateDueAt: string | null;
  submissionStatus: ThreadAssignment['submissionStatus']; canSubmit: boolean; closed: boolean;
  closedReason: StudentAssignment['closedReason']; autoArchived: boolean; latest: SubmissionRow | null; running: boolean;
};

/** Where one student stands on an assignment right now. */
export function standingFor(deps: AppDeps, a: AssignmentRow, userId: number, chatId: number, at = new Date()): StudentStanding {
  const extensionMillis = deps.assignments.extensionFor(a.id, userId);
  const deadlines = effectiveDeadline(a, extensionMillis);
  const latest = deps.assignments.activeSubmission(a.id, userId);
  const reason = closedReason(a, extensionMillis, at);
  // A branch of the assignment chat writes to the same workspace, so it blocks a submission just the same.
  const running = familyRunningById(deps, chatId) !== null;
  return {
    extensionMillis, effectiveDueAt: deadlines.dueAt, effectiveLateDueAt: deadlines.lateDueAt,
    submissionStatus: latest ? (latest.status === 'late' ? 'submitted_late' : 'submitted_on_time') : 'not_submitted',
    canSubmit: reason === null && (!latest || Boolean(a.allow_resubmission)) && !running,
    closed: reason !== null,
    closedReason: reason,
    autoArchived: a.state === 'archived' || (reason !== null && latest !== null),
    latest, running,
  };
}

/** The sidebar's view of an assignment chat, or null when the chat is not a live assignment root. */
export function threadAssignment(deps: AppDeps, chat: ChatRow): ThreadAssignment | null {
  if (chat.assignment_id === null || chat.parent_chat_id !== null) return null;
  const a = deps.assignments.get(chat.assignment_id);
  if (!a || a.state === 'draft') return null;
  const s = standingFor(deps, a, chat.user_id, chat.id);
  return { id: a.id, title: a.title, state: a.state, effectiveDueAt: s.effectiveDueAt, effectiveLateDueAt: s.effectiveLateDueAt, submissionStatus: s.submissionStatus, canSubmit: s.canSubmit, closed: s.closed, autoArchived: s.autoArchived };
}

export function studentAssignmentJson(deps: AppDeps, a: AssignmentRow, chat: ChatRow, actor: Actor): StudentAssignment {
  const s = standingFor(deps, a, actor.id, chat.id);
  const repo = repositoryBinding(deps, chat.id);
  const questions = deps.assignments.questionsOf(a.id);
  return {
    id: a.id, title: a.title, instructions: a.instructions, state: a.state, releaseAt: a.release_at, dueAt: a.due_at, lateDueAt: a.late_due_at,
    allowLate: Boolean(a.allow_late), allowResubmission: Boolean(a.allow_resubmission), maxPoints: formatMilliPoints(a.max_points_milli),
    bonusPoints: formatMilliPoints(bonusPointsMilli(questions)), questions: questions.map(questionJson),
    rootChatId: chat.id, extensionMillis: s.extensionMillis, effectiveDueAt: s.effectiveDueAt, effectiveLateDueAt: s.effectiveLateDueAt,
    submissionStatus: s.submissionStatus, canSubmit: s.canSubmit, closed: s.closed, closedReason: s.closedReason, autoArchived: s.autoArchived, running: s.running,
    latestSubmission: latestOf(s.latest),
    repository: repo ? { fullName: repo.full_name, branch: repo.branch_name, lastCommitSha: repo.last_commit_sha } : null,
    uploadPolicy: uploadPolicy(deps),
    grade: releasedGrade(deps, a, actor.id, actor.institute, questions),
    regrade: regradeState(deps, a, actor.id, actor.institute),
  };
}

const artifactUrl = (s: SubmissionRow, a: ArtifactRow) => `/api/assignments/${s.assignment_id}/submissions/${s.id}/artifacts/${encodeURIComponent(a.id)}`;

export function artifactJson(s: SubmissionRow, a: ArtifactRow): SubmissionArtifact {
  const source = a.kind === 'attachment' ? (a.source_attachment_id ? 'assignment_chat' : 'direct_upload') : a.kind === 'repository_file' ? 'workspace' : 'repository_commit';
  return { id: a.id, kind: a.kind, name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, repositoryPath: a.repository_path, source, downloadUrl: a.stored_path ? artifactUrl(s, a) : null };
}

export function submissionJson(deps: AppDeps, s: SubmissionRow, opts: { transcript?: boolean } = {}): Submission {
  const out: Submission = {
    id: s.id, assignmentId: s.assignment_id, version: s.version, status: s.status, submittedAt: s.submitted_at, supersededAt: s.superseded_at,
    active: s.superseded_at === null, note: s.note ?? '', receipt: receiptOf(s), repository: repositoryOf(s),
    artifacts: deps.assignments.artifactsOf(s.id).map((a) => artifactJson(s, a)),
  };
  if (opts.transcript) {
    const messages = deps.assignments.snapshotMessagesOf(s.id);
    out.transcript = deps.assignments.snapshotChatsOf(s.id).map((c) => ({
      title: c.title,
      messages: messages.filter((m) => m.snapshot_chat_id === c.id).map((m) => ({ role: m.role, authorType: m.author_type, content: m.content, createdAt: m.created_at })),
    }));
  }
  return out;
}

/** The stored file behind an artifact, if it has one and it is still there. */
export function artifactFile(a: ArtifactRow): { path: string; name: string; mime: string; size: number } | null {
  if (!a.stored_path) return null;
  try {
    const st = fs.statSync(a.stored_path);
    if (!st.isFile()) return null;
    return { path: a.stored_path, name: a.name, mime: a.mime || 'application/octet-stream', size: st.size };
  } catch { return null; }
}

// --------------------------------------------------------------- submission

type RepoBinding = { id: number; full_name: string; branch_name: string; last_commit_sha: string | null };

/** A repository assigned to this account, by `name` or `owner/name`, case-insensitively. */
function namedRepository(deps: AppDeps, userId: number, name: string) {
  const wanted = name.trim().toLowerCase();
  return (deps.db.prepare(`SELECT r.id, r.full_name FROM github_repositories r JOIN github_repository_users ru ON ru.repository_id = r.id
     WHERE ru.user_id = ? AND r.archived = 0 AND (lower(r.name) = ? OR lower(r.full_name) = ?)`).get(userId, wanted, wanted) as { id: number; full_name: string } | undefined) ?? null;
}
function repositoryBinding(deps: AppDeps, chatId: number): RepoBinding | null {
  return (deps.db.prepare(`SELECT r.id, r.full_name, cr.branch_name, cr.last_commit_sha FROM chat_repositories cr JOIN github_repositories r ON r.id = cr.repository_id WHERE cr.chat_id = ? AND r.archived = 0`).get(chatId) as RepoBinding | undefined) ?? null;
}

type SourceMessage = { id: number; role: string; content: string; user_id: number | null; created_at: string; authorType: 'student' | 'ai' | 'system' | 'staff'; order: number; attachments: Array<{ id: string; name: string; mime: string; size: number; stored_path: string; extracted_text: string | null }> };
type SourceChat = { id: number; parent_chat_id: number | null; title: string; order: number; messages: SourceMessage[] };

/**
 * The chat family to freeze: the root and any v1 child sessions, every
 * undeleted message, and v1-era message attachments. The fingerprint detects a
 * chat that changed while files were being copied.
 */
function transcriptSource(deps: AppDeps, root: ChatRow, userId: number): { chats: SourceChat[]; fingerprint: string } {
  const chats = deps.db.prepare(`SELECT id, parent_chat_id, title FROM chats WHERE (id = ? OR parent_chat_id = ?) AND user_id = ? AND group_id IS NULL AND is_public = 0 ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id`).all(root.id, root.id, userId, root.id) as Array<{ id: number; parent_chat_id: number | null; title: string }>;
  const messagesOf = deps.db.prepare(`SELECT id, role, content, user_id, created_at FROM messages WHERE chat_id = ? AND deleted = 0 AND status = 'complete' ORDER BY id`);
  const attachmentsOf = deps.db.prepare(`SELECT id, name, mime, size, stored_path, extracted_text FROM attachments WHERE message_id = ? ORDER BY rowid`);
  let order = 0;
  const out: SourceChat[] = chats.map((chat, chatOrder) => ({
    ...chat, order: chatOrder,
    messages: (messagesOf.all(chat.id) as Array<{ id: number; role: string; content: string; user_id: number | null; created_at: string }>).map((m, i) => ({
      ...m, order: order++,
      authorType: m.role === 'user' ? (m.user_id === userId ? 'student' : 'staff') : m.role === 'system' ? 'system' : chat.id === root.id && i === 0 ? 'staff' : 'ai',
      attachments: attachmentsOf.all(m.id) as SourceMessage['attachments'],
    })),
  }));
  const fingerprint = JSON.stringify(out.map((c) => ({ id: c.id, m: c.messages.map((m) => [m.id, m.attachments.map((a) => a.id)]) })));
  return { chats: out, fingerprint };
}

const safeName = (name: string) => path.basename(String(name || 'file')).replace(/[\\/:\0]/g, '_').slice(0, 120) || 'file';

type StagedArtifact = { id: string; kind: ArtifactRow['kind']; name: string; mime: string | null; size: number; relativePath: string | null; sha256: string | null; repositoryPath: string | null; sourceAttachmentId: string | null; sourceMessageId: number | null; extractedText: string | null };

function copyInto(source: string, destination: string): { size: number; sha256: string } {
  const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new SubmissionError('unsafe_artifact', 'Only regular files can be submitted.');
    const bytes = fs.readFileSync(fd);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes, { mode: 0o600, flag: 'wx' });
    return { size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  } finally { fs.closeSync(fd); }
}

/** Content types for the download of a report; anything else is served as octet-stream, as an attachment. */
const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.zip': 'application/zip', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.ipynb': 'application/x-ipynb+json', '.py': 'text/x-python', '.r': 'text/x-r', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

export type UploadedFile = { name: string; size: number; bytes: () => Promise<Buffer> };

export type SubmitInput = {
  actor: Actor; assignment: AssignmentRow; chat: ChatRow; note: string;
  /** The written report: one file of any format, bounded by size. */
  report: UploadedFile;
  /** The repository and the commit to grade, named by the student; a chat bound to a repository pre-fills its last push in the dialog. */
  repository: { name: string; commitSha: string } | null;
};

/**
 * Freezes the student's current work as one immutable version: the transcript,
 * the commit they name in their course repository, and the report they upload.
 * The working tree is not captured; the commit is the code. Files are staged
 * first, then the rows and the rename commit together, as v1 did.
 */
export async function submit(deps: AppDeps, input: SubmitInput): Promise<SubmissionRow> {
  const { actor, assignment, chat } = input;
  const note = input.note.trim();
  if (note.length > 2000) throw new SubmissionError('invalid_submission_note', 'The note must be at most 2,000 characters.');
  const policy = uploadPolicy(deps);
  const reportName = safeName(input.report.name);
  const tooLarge = () => new SubmissionError('file_too_large', `${reportName} is over ${Math.round(policy.maxBytes / 1048576)} MB.`, 413);
  if (input.report.size === 0) throw new SubmissionError('report_empty', `${reportName} is empty.`);
  if (input.report.size > policy.maxBytes) throw tooLarge();
  const refuse = (a: AssignmentRow, latest: SubmissionRow | null, at: Date) => {
    if (!acceptsSubmissions(a)) return new SubmissionError('assignment_closed', 'This assignment is not accepting submissions.', 409);
    if (latest && !a.allow_resubmission) return new SubmissionError('resubmission_not_allowed', 'This assignment allows one submission only.', 409);
    const timing = submissionTiming(a, deps.assignments.extensionFor(a.id, actor.id), at);
    if (timing.status === 'closed') return new SubmissionError(timing.reason, timing.reason === 'late_cutoff_passed' ? 'The late submission cutoff has passed.' : 'The deadline has passed and late work is not allowed.', 409);
    return null;
  };
  const early = refuse(assignment, deps.assignments.activeSubmission(assignment.id, actor.id), new Date());
  if (early) throw early;
  if (familyRunningById(deps, chat.id)) throw new SubmissionError('turn_in_progress', 'Wait for the AI TA to finish its reply, then submit.', 409);

  const stagingRoot = path.join(deps.env.dataDir, 'assignment-submission-staging');
  const submissionsRoot = path.join(deps.env.dataDir, 'assignment-submissions');
  fs.mkdirSync(stagingRoot, { recursive: true });
  const stage = fs.mkdtempSync(path.join(stagingRoot, 'submission-'));
  const artifacts: StagedArtifact[] = [];
  const warnings: string[] = [];
  let source: ReturnType<typeof transcriptSource>;
  let repository: { id: number; fullName: string; branch: string | null; commitSha: string } | null = null;
  try {
    source = transcriptSource(deps, chat, actor.id);
    // v1-era attachments on messages of this family travel with the transcript.
    for (const c of source.chats) for (const m of c.messages) for (const att of m.attachments) {
      const id = `artifact_${crypto.randomUUID()}`;
      const rel = path.join('attachments', `${id}-${safeName(att.name)}`);
      try {
        const copied = copyInto(att.stored_path, path.join(stage, rel));
        artifacts.push({ id, kind: 'attachment', name: att.name, mime: att.mime, size: copied.size, relativePath: rel, sha256: copied.sha256, repositoryPath: null, sourceAttachmentId: att.id, sourceMessageId: m.id, extractedText: att.extracted_text });
      } catch { warnings.push(`chat attachment ${att.name} could not be copied`); }
    }
    // The report: one file, any format, stored as it came.
    {
      const bytes = await input.report.bytes();
      if (bytes.length === 0) throw new SubmissionError('report_empty', `${reportName} is empty.`);
      if (bytes.length > policy.maxBytes) throw tooLarge();
      const id = `artifact_${crypto.randomUUID()}`;
      const rel = path.join('attachments', `${id}-${reportName}`);
      fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true });
      fs.writeFileSync(path.join(stage, rel), bytes, { mode: 0o600, flag: 'wx' });
      artifacts.push({ id, kind: 'attachment', name: reportName, mime: MIME[path.extname(reportName).toLowerCase()] ?? 'application/octet-stream', size: bytes.length, relativePath: rel, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), repositoryPath: null, sourceAttachmentId: null, sourceMessageId: null, extractedText: null });
    }
    // The code: a commit the student names, as v1 took it. The name is resolved
    // only through this account's assigned repositories, never through a URL, so
    // a student cannot point grading at someone else's; the commit is checked on
    // GitHub because it may never have passed through this server.
    if (input.repository) {
      const named = namedRepository(deps, actor.id, input.repository.name);
      if (!named) throw new SubmissionError('repository_not_assigned', 'That repository is not assigned to your account in the course organization.', 403);
      const commitSha = input.repository.commitSha.toLowerCase();
      const verifier = deps.connectors.list().find((k) => k.verifyCommit);
      const verdict = verifier ? await verifier.verifyCommit!({ fullName: named.full_name, commitSha }) : 'unavailable';
      if (verdict === 'missing') throw new SubmissionError('commit_not_found', `Commit ${commitSha.slice(0, 7)} was not found in ${named.full_name}. Push it, then check the SHA.`);
      if (verdict === 'unavailable') warnings.push(`commit ${commitSha} in ${named.full_name} was recorded without verification: GitHub could not be asked`);
      const binding = repositoryBinding(deps, chat.id);
      repository = { id: named.id, fullName: named.full_name, branch: binding && binding.id === named.id ? binding.branch_name : null, commitSha };
      artifacts.push({ id: `commit_${crypto.randomUUID()}`, kind: 'repository_commit', name: `${named.full_name}@${commitSha}`, mime: null, size: 0, relativePath: null, sha256: null, repositoryPath: null, sourceAttachmentId: null, sourceMessageId: null, extractedText: null });
    }
    fs.writeFileSync(path.join(stage, 'v2-manifest.json'), JSON.stringify({
      schema: 'coursedock/1', generatedAt: new Date().toISOString(), assignmentId: assignment.id, userId: actor.id, rootChatId: chat.id, warnings,
      artifacts: artifacts.map((a) => ({ id: a.id, kind: a.kind, name: a.name, size: a.size, sha256: a.sha256, path: a.relativePath, repositoryPath: a.repositoryPath })),
    }, null, 2), { mode: 0o600 });
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw err;
  }

  let finalDir: string | null = null;
  deps.db.exec('BEGIN IMMEDIATE');
  try {
    const current = deps.assignments.get(assignment.id);
    if (!current) throw new SubmissionError('assignment_not_found', 'Assignment not found.', 404);
    const latest = deps.assignments.activeSubmission(assignment.id, actor.id);
    const submittedAt = new Date();
    const late = refuse(current, latest, submittedAt);
    if (late) throw late;
    if (transcriptSource(deps, chat, actor.id).fingerprint !== source.fingerprint) throw new SubmissionError('submission_source_changed', 'The chat changed while the snapshot was being prepared. Submit again.', 409);
    const timing = submissionTiming(current, deps.assignments.extensionFor(current.id, actor.id), submittedAt);
    if (timing.status === 'closed') throw new SubmissionError(timing.reason, 'The deadline passed while the snapshot was being prepared.', 409);
    const version = (latest?.version ?? 0) + 1;
    finalDir = path.join(submissionsRoot, `assignment-${assignment.id}`, `student-${actor.id}`, `version-${version}-${crypto.randomUUID()}`);
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    fs.renameSync(stage, finalDir);
    const submissionId = deps.assignments.insertSubmission({
      assignmentId: assignment.id, userId: actor.id, version, rootChatId: chat.id, status: timing.status, note: note || null, submittedAt: submittedAt.toISOString(),
      effectiveDueAt: timing.dueAt, effectiveLateDueAt: timing.lateDueAt, repository, snapshotDir: finalDir, manifestPath: null,
    });
    const messageIds = new Map<number, string>();
    for (const c of source.chats) {
      const snapshotChatId = deps.assignments.insertSnapshotChat(submissionId, c.id, c.parent_chat_id, c.title, c.order);
      for (const m of c.messages) {
        const id = `message_${crypto.randomUUID()}`;
        messageIds.set(m.id, id);
        deps.assignments.insertSnapshotMessage({ id, submissionId, snapshotChatId, sourceMessageId: m.id, role: m.role, authorType: m.authorType, authorUserId: m.user_id, content: m.content, createdAt: m.created_at, order: m.order });
      }
    }
    artifacts.forEach((a, i) => deps.assignments.insertArtifact({
      id: a.id, submissionId, snapshotMessageId: a.sourceMessageId ? messageIds.get(a.sourceMessageId) ?? null : null, sourceAttachmentId: a.sourceAttachmentId, kind: a.kind, name: a.name, mime: a.mime, size: a.size,
      storedPath: a.relativePath ? path.join(finalDir!, a.relativePath) : null, extractedText: a.extractedText, sha256: a.sha256, repositoryPath: a.repositoryPath, order: i,
    }));
    if (latest) deps.assignments.supersede(latest.id, submittedAt.toISOString());
    deps.db.exec('COMMIT');
    const row = deps.assignments.getSubmission(submissionId)!;
    deps.bus.emit(actor.id, { type: 'chats' });
    deps.bus.emit(actor.id, { type: 'assignment', assignmentId: assignment.id });
    log.info('submission stored', { assignmentId: assignment.id, userId: actor.id, version, artifacts: artifacts.length, warnings });
    return row;
  } catch (err) {
    try { deps.db.exec('ROLLBACK'); } catch { /* not open */ }
    fs.rmSync(finalDir ?? stage, { recursive: true, force: true });
    throw err;
  }
}

// -------------------------------------------------------------------- staff

/** Recipients the viewer may see: students with a chat for the assignment, scoped by `student.read`. */
export function recipientRows(deps: AppDeps, a: AssignmentRow, viewer: Actor): AssignmentRecipient[] {
  const adminIds = deps.users.platformAdminIds();
  const active = deps.assignments.activeSubmissions(a.id);
  const counts = deps.assignments.artifactCounts(a.id);
  const scores = deps.scores.byUser(a.id);
  const releases = deps.scores.releasesOf(a.id);
  const graderEmail = (id: number | null) => (id === null ? null : deps.users.findById(id)?.email ?? null);
  const rows: AssignmentRecipient[] = [];
  for (const chat of deps.threads.assignmentChats(a.id)) {
    const u = deps.users.findById(chat.user_id);
    if (!u || u.disabled) continue;
    const who = deriveActor(u, { adminEmails: deps.env.adminEmails, isPlatformAdmin: adminIds.has(u.id), config: deps.config });
    if (who.role !== 'student') continue;
    if (authorize(viewer, 'student.read', { kind: 'student', userId: u.id, institute: who.institute, isStaff: false }) !== 'allow') continue;
    const extensionMillis = deps.assignments.extensionFor(a.id, u.id);
    const deadlines = effectiveDeadline(a, extensionMillis);
    const latest = active.find((s) => s.user_id === u.id) ?? null;
    const score = scores.get(u.id) ?? null;
    rows.push({
      userId: u.id, email: u.email, displayName: who.displayName, institute: who.institute, instituteLabel: who.instituteLabel, chatId: chat.id, extensionMillis,
      effectiveDueAt: deadlines.dueAt, effectiveLateDueAt: deadlines.lateDueAt,
      latest: latest ? { id: latest.id, version: latest.version, status: latest.status, submittedAt: latest.submitted_at, note: latest.note ?? '', receipt: receiptOf(latest), artifactCount: counts.get(latest.id) ?? 0 } : null,
      score: score ? { points: formatMilliPoints(score.score_milli), updatedAt: score.updated_at, gradedBy: graderEmail(score.graded_by), submissionId: score.submission_id } : null,
      released: releaseFor(releases, who.institute) !== null,
    });
  }
  return rows.sort((x, y) => x.displayName.localeCompare(y.displayName) || x.email.localeCompare(y.email));
}

/** The releases a viewer may know about: all for admins; for a TA, their institute's and the course-wide one. */
export function gradeReleasesFor(deps: AppDeps, viewer: Actor, releases: ReleaseRow[], windows = new Map<string, string>()): GradeRelease[] {
  return releases
    .filter((r) => viewer.role === 'admin' || r.institute === GRADE_RELEASE_ALL || r.institute === viewer.institute)
    .map((r) => ({
      institute: r.institute, label: r.institute === GRADE_RELEASE_ALL ? 'Everyone' : deps.config.institutes[r.institute]?.label ?? r.institute,
      releasedAt: r.released_at, releasedBy: r.released_by === null ? null : deps.users.findById(r.released_by)?.email ?? null,
      regradeDueAt: windows.get(r.institute) ?? null,
    }));
}

/** Regrade requests from the students the viewer may see (`recipients` is already scoped). */
export function regradeRows(deps: AppDeps, a: AssignmentRow, recipients: AssignmentRecipient[]): StaffRegradeRequest[] {
  const byId = new Map(recipients.map((r) => [r.userId, r]));
  return deps.scores.regradesOf(a.id).flatMap((row) => {
    const r = byId.get(row.user_id);
    if (!r) return [];
    return [{ ...regradeJson(row), userId: r.userId, email: r.email, displayName: r.displayName, institute: r.institute, resolvedBy: row.resolved_by === null ? null : deps.users.findById(row.resolved_by)?.email ?? null }];
  });
}

/** What a viewer may release or withdraw: `*` plus every institute for admins, their own institute for a TA. */
export const releasableInstitutes = (deps: AppDeps, viewer: Actor): string[] =>
  [GRADE_RELEASE_ALL, ...Object.keys(deps.config.institutes)].filter((code) =>
    authorize(viewer, 'assignment.release_grades', { kind: 'institute', institute: code === GRADE_RELEASE_ALL ? null : code }) === 'allow');

export function staffAssignmentJson(deps: AppDeps, a: AssignmentRow, viewer: Actor, recipients = recipientRows(deps, a, viewer)): StaffAssignment {
  const manageable = authorize(viewer, 'assignment.manage') === 'allow';
  const submitted = recipients.filter((r) => r.latest);
  const questions = deps.assignments.questionsOf(a.id);
  return {
    id: a.id, title: a.title, instructions: a.instructions, aiInstructions: manageable ? (a.ai_instructions ?? '') : null, state: a.state,
    releaseAt: a.release_at, dueAt: a.due_at, lateDueAt: a.late_due_at, allowLate: Boolean(a.allow_late), allowResubmission: Boolean(a.allow_resubmission),
    audience: manageable ? parseAudience(a.audience_json) : null, maxPoints: formatMilliPoints(a.max_points_milli), bonusPoints: formatMilliPoints(bonusPointsMilli(questions)),
    questions: questions.map(questionJson), definitionVersion: a.definition_version,
    publishedAt: a.published_at, closedAt: a.closed_at, archivedAt: a.archived_at, createdAt: a.created_at, updatedAt: a.updated_at,
    delivered: deps.threads.assignmentChats(a.id).length > 0, legacyAnnouncementId: a.announcement_id,
    counts: { recipients: recipients.length, submitted: submitted.length, onTime: submitted.filter((r) => r.latest!.status === 'on_time').length, late: submitted.filter((r) => r.latest!.status === 'late').length, missing: recipients.length - submitted.length, scored: recipients.filter((r) => r.score).length, regradesOpen: regradeRows(deps, a, recipients).filter((r) => r.status === 'open').length },
    manageable, myChatId: deps.threads.assignmentChatFor(a.id, viewer.id)?.id ?? null,
    gradeReleases: gradeReleasesFor(deps, viewer, deps.scores.releasesOf(a.id), deps.scores.regradeWindows(a.id)), releasableInstitutes: a.state === 'draft' ? [] : releasableInstitutes(deps, viewer),
  };
}

/** Whether a staff member may open this submission: admins always, institute TAs for their own students. */
export function canReviewSubmission(deps: AppDeps, viewer: Actor, s: SubmissionRow): boolean {
  if (authorize(viewer, 'assignment.review') !== 'allow') return false;
  const u = deps.users.findById(s.user_id);
  if (!u) return false;
  const who = deriveActor(u, { adminEmails: deps.env.adminEmails, isPlatformAdmin: deps.users.isPlatformAdmin(u.id), config: deps.config });
  return authorize(viewer, 'student.read', { kind: 'student', userId: u.id, institute: who.institute, isStaff: who.role !== 'student' }) === 'allow';
}
