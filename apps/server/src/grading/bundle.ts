import fs from 'node:fs';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import type { ArtifactRow, AssignmentRow, SubmissionRow } from '../assignments/repo.ts';
import { parseAudience } from '../assignments/repo.ts';
import { artifactFile, bonusPointsMilli, questionJson, receiptOf } from '../assignments/service.ts';
import { formatMilliPoints } from '../assignments/timing.ts';
import { authorize } from '../policy/authorize.ts';
import { gradingInstructions } from './instructions.ts';
import { parseQuestionScores } from './repo.ts';
import type { TarEntry } from './tar.ts';
import type { AssignmentRecipient } from '@coursedock/contracts';

/**
 * The grading bundle: everything a grader (a person or their agent) needs for
 * one assignment, as one tar.gz. Each student in scope with a submission gets a
 * folder holding the frozen transcript, their report, and `submission.json`
 * naming the repository commit to grade: the code is not in the bundle, the
 * grader clones that commit. A version made before October 2026 may carry the
 * working tree captured at the time under `workspace/`. The manifest lists
 * everyone, submitted or not, and every file that could not be included.
 * Entries are generated lazily so the archive streams.
 */

export type BundleScope = { institute: string | null; userId: number | null };

const slug = (s: string, max = 40) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'untitled';
/** One path segment: keeps letters, digits, `.`, `_`, `-` and `@`; never `.` or `..`. */
const segment = (s: string) => { const out = s.replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 120); return /^\.*$/.test(out) ? `_${out}` : out || '_'; };
/** A working-tree path from a legacy snapshot, re-sanitised segment by segment so the archive never escapes its folder. */
const workspacePath = (p: string) => p.split('/').filter((x) => x && x !== '.' && x !== '..').map(segment).join('/');

export function bundleFileName(a: AssignmentRow, scope: BundleScope, rows: AssignmentRecipient[]): string {
  const suffix = scope.userId !== null ? `-${segment(rows[0]?.email ?? String(scope.userId))}` : scope.institute ? `-${segment(scope.institute)}` : '';
  return `assignment-${a.id}-${slug(a.title)}${suffix}.tar.gz`;
}

const AUTHOR: Record<string, string> = { student: 'Student', ai: 'AI TA', staff: 'Staff', system: 'System' };

/** The commit to grade, with where to clone it from while the repository row still exists. */
function repositoryOf(deps: AppDeps, s: SubmissionRow) {
  if (!s.commit_sha) return null;
  const row = s.repository_id === null ? null : (deps.db.prepare('SELECT html_url, clone_url FROM github_repositories WHERE id = ?').get(s.repository_id) as { html_url: string; clone_url: string } | undefined) ?? null;
  return { fullName: s.repository_full_name, branch: s.branch_name, commitSha: s.commit_sha, htmlUrl: row?.html_url ?? null, cloneUrl: row?.clone_url ?? null };
}

function transcriptOf(deps: AppDeps, s: SubmissionRow) {
  const messages = deps.assignments.snapshotMessagesOf(s.id);
  return deps.assignments.snapshotChatsOf(s.id).map((c) => ({
    sourceChatId: c.source_chat_id,
    parentSourceChatId: c.parent_source_chat_id,
    title: c.title,
    messages: messages.filter((m) => m.snapshot_chat_id === c.id).map((m) => ({ role: m.role, authorType: m.author_type, content: m.content, createdAt: m.created_at })),
  }));
}

function transcriptMarkdown(title: string, chats: ReturnType<typeof transcriptOf>): string {
  const out: string[] = [`# Transcript: ${title}`, ''];
  for (const c of chats) {
    if (chats.length > 1) out.push(`## ${c.parentSourceChatId === null ? 'Chat' : 'Branch'}: ${c.title}`, '');
    for (const m of c.messages) {
      out.push(`### ${AUTHOR[m.authorType] ?? m.authorType} · ${m.createdAt}`, '', m.content.trim(), '');
    }
  }
  return out.join('\n');
}

export function* bundleEntries(deps: AppDeps, a: AssignmentRow, viewer: Actor, rows: AssignmentRecipient[], scope: BundleScope, baseUrl: string): Generator<TarEntry> {
  const root = `assignment-${a.id}-${slug(a.title)}`;
  const now = new Date();
  const questionRows = deps.assignments.questionsOf(a.id);
  const questions = questionRows.map(questionJson);
  const bonusPoints = formatMilliPoints(bonusPointsMilli(questionRows));
  const scores = deps.scores.byUser(a.id);
  const skipped: Array<{ email: string; artifact: string; reason: string }> = [];
  const students: Array<Record<string, unknown>> = [];
  const template: Array<Record<string, unknown>> = [];

  yield { name: `${root}/README.md`, content: gradingInstructions(baseUrl, { assignmentId: a.id }), mtime: now };
  yield {
    name: `${root}/assignment.json`, mtime: now,
    content: JSON.stringify({
      id: a.id, title: a.title, state: a.state, instructions: a.instructions, releaseAt: a.release_at, dueAt: a.due_at, lateDueAt: a.late_due_at,
      allowLate: Boolean(a.allow_late), allowResubmission: Boolean(a.allow_resubmission), maxPoints: formatMilliPoints(a.max_points_milli), maxPointsMilli: a.max_points_milli, bonusPoints,
      questions: questions.map((q, i) => ({ number: i + 1, ...q })),
      audience: authorize(viewer, 'assignment.manage') === 'allow' ? parseAudience(a.audience_json) : null,
      generatedAt: now.toISOString(), generatedFor: viewer.email, scope,
    }, null, 2),
  };
  yield {
    name: `${root}/assignment.md`, mtime: now,
    content: [`# ${a.title}`, '', a.instructions.trim(), '', ...(questions.length ? ['## Questions', '', ...questions.flatMap((q, i) => [`### ${i + 1}. ${q.title}${q.maxPointsMilli > 0 ? ` (${q.maxPoints} ${q.bonus ? 'bonus ' : ''}points)` : ''}`, '', q.prompt.trim(), ''])] : [])].join('\n'),
  };

  for (const r of rows) {
    const score = scores.get(r.userId) ?? null;
    const scoreJson = score ? { points: formatMilliPoints(score.score_milli), feedback: score.feedback ?? '', questions: parseQuestionScores(score.questions_json), updatedAt: score.updated_at, revision: score.revision } : null;
    template.push({
      email: r.email, userId: r.userId, submissionId: r.latest?.id ?? null, receipt: r.latest?.receipt ?? null,
      score: null, feedback: '', questions: questions.map((q) => ({ questionId: q.id, title: q.title, maxPoints: q.maxPoints, bonus: q.bonus, score: null, feedback: '' })),
    });
    const sub = r.latest ? deps.assignments.getSubmission(r.latest.id) : null;
    if (!sub) {
      students.push({ userId: r.userId, email: r.email, displayName: r.displayName, institute: r.institute, submitted: false, folder: null, extensionMillis: r.extensionMillis, effectiveDueAt: r.effectiveDueAt, effectiveLateDueAt: r.effectiveLateDueAt, score: scoreJson });
      continue;
    }
    const folder = `${root}/students/${segment(r.email)}`;
    const mtime = new Date(sub.submitted_at);
    const artifacts = deps.assignments.artifactsOf(sub.id);
    const used = new Set<string>();
    const placed: Array<{ artifact: ArtifactRow; path: string; file: NonNullable<ReturnType<typeof artifactFile>> }> = [];
    for (const art of artifacts) {
      if (art.kind === 'repository_commit') continue;
      const file = artifactFile(art);
      if (!file) { skipped.push({ email: r.email, artifact: art.repository_path ?? art.name, reason: 'file not on this server' }); continue; }
      let rel = art.kind === 'repository_file' && art.repository_path ? `workspace/${workspacePath(art.repository_path)}` : `uploads/${segment(art.name)}`;
      for (let n = 2; used.has(rel); n++) rel = rel.replace(/(\.[^./]*)?$/, `-${n}$1`);
      used.add(rel);
      placed.push({ artifact: art, path: rel, file });
    }
    const repository = repositoryOf(deps, sub);
    const chats = transcriptOf(deps, sub);
    yield {
      name: `${folder}/submission.json`, mtime,
      content: JSON.stringify({
        userId: r.userId, email: r.email, displayName: r.displayName, institute: r.institute, chatId: sub.root_chat_id,
        submissionId: sub.id, receipt: receiptOf(sub), version: sub.version, status: sub.status, submittedAt: sub.submitted_at, note: sub.note ?? '',
        effectiveDueAt: sub.effective_due_at, effectiveLateDueAt: sub.effective_late_due_at, extensionMillis: r.extensionMillis, repository,
        artifacts: artifacts.map((art) => ({ id: art.id, kind: art.kind, name: art.name, size: art.size, sha256: art.sha256, repositoryPath: art.repository_path, path: placed.find((p) => p.artifact.id === art.id)?.path ?? null })),
        score: scoreJson,
      }, null, 2),
    };
    yield { name: `${folder}/transcript.json`, mtime, content: JSON.stringify({ receipt: receiptOf(sub), chats }, null, 2) };
    yield { name: `${folder}/transcript.md`, mtime, content: transcriptMarkdown(a.title, chats) };
    for (const p of placed) yield { name: `${folder}/${p.path}`, file: p.file.path, size: p.file.size, mtime };
    students.push({
      userId: r.userId, email: r.email, displayName: r.displayName, institute: r.institute, submitted: true, folder: `students/${segment(r.email)}`,
      submissionId: sub.id, receipt: receiptOf(sub), version: sub.version, status: sub.status, submittedAt: sub.submitted_at, repository,
      extensionMillis: r.extensionMillis, effectiveDueAt: r.effectiveDueAt, effectiveLateDueAt: r.effectiveLateDueAt, files: placed.length, score: scoreJson,
    });
  }

  yield { name: `${root}/scores.template.json`, mtime: now, content: JSON.stringify({ assignmentId: a.id, title: a.title, maxPoints: formatMilliPoints(a.max_points_milli), bonusPoints, scores: template }, null, 2) };
  yield {
    name: `${root}/manifest.json`, mtime: now,
    content: JSON.stringify({ schema: 'coursedock/grading-bundle/1', assignmentId: a.id, title: a.title, generatedAt: now.toISOString(), generatedFor: viewer.email, scope, students, skipped }, null, 2),
  };
}
