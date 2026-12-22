import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { z } from 'zod';
import { CreateApiKeyRequestSchema, ScoreUploadSchema, type ApiKey, type AssignmentScore } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { requireAuth, requireGradingAccess, type AuthEnv } from '../auth/middleware.ts';
import { authorize } from '../policy/authorize.ts';
import type { AssignmentRow } from '../assignments/repo.ts';
import { bonusPointsMilli, questionJson, recipientRows, regradeRows } from '../assignments/service.ts';
import { formatMilliPoints } from '../assignments/timing.ts';
import { logger } from '../util/log.ts';
import { bundleEntries, bundleFileName, type BundleScope } from './bundle.ts';
import { gradingInstructions } from './instructions.ts';
import { parseQuestionScores, type QuestionScore, type ScoreRow } from './repo.ts';
import { tarball } from './tar.ts';
import type { ApiKeyRow } from '../db/api-keys.ts';
import type { AssignmentRecipient } from '@coursedock/contracts';

const log = logger('grading');
const IdParam = z.coerce.number().int().positive();
const notFound = (c: any, what: string) => c.json({ error: 'not_found', message: `${what} not found.` }, 404);

/** The public origin, as the browser or the tunnel saw it, for URLs in the instructions. */
const originOf = (c: any) => {
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? url.host;
  return `${proto}://${host}`;
};

const keyJson = (k: ApiKeyRow): ApiKey => ({ id: k.id, label: k.label, prefix: k.key_prefix, createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at });

/**
 * The grading API (docs/grading.md): a personal API key or a session opens
 * it, course staff only. Everything is scoped through `recipientRows`, so an
 * institute TA downloads and scores their own students and nobody else's.
 */
export function gradingRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();

  // ------------------------------------------------------------ personal keys (sessions only: a key must not make keys)

  app.get('/keys', requireAuth(deps), (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'api_key.manage') !== 'allow') return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    return c.json({ keys: deps.apiKeys.listFor(actor.id).map(keyJson) });
  });

  app.post('/keys', requireAuth(deps), async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'api_key.manage') !== 'allow') return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    const body = CreateApiKeyRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Give the key a label.' }, 400);
    if (deps.apiKeys.listFor(actor.id).filter((k) => k.revoked_at === null).length >= 10) return c.json({ error: 'too_many_keys', message: 'You already have ten live keys; revoke one first.' }, 409);
    const { row, secret } = deps.apiKeys.issue(actor.id, body.data.label);
    log.info('api key issued', { userId: actor.id, keyId: row.id });
    return c.json({ key: keyJson(row), secret }, 201);
  });

  app.delete('/keys/:id', requireAuth(deps), (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'api_key.manage') !== 'allow') return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    const id = IdParam.safeParse(c.req.param('id'));
    if (!id.success || !deps.apiKeys.get(id.data, actor.id)) return notFound(c, 'Key');
    deps.apiKeys.revoke(id.data, actor.id);
    log.info('api key revoked', { userId: actor.id, keyId: id.data });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ the API a grading agent uses

  app.use('/me', requireGradingAccess(deps));
  app.use('/instructions', requireGradingAccess(deps));
  app.use('/assignments', requireGradingAccess(deps));
  app.use('/assignments/*', requireGradingAccess(deps));

  app.get('/me', (c) => {
    const actor = c.get('actor');
    const key = c.get('apiKey');
    return c.json({
      me: { id: actor.id, email: actor.email, displayName: actor.displayName, role: actor.role, institute: actor.institute, instituteLabel: actor.instituteLabel },
      via: key ? 'api_key' : 'session',
      apiKey: key ? { id: key.id, label: key.label } : null,
    });
  });

  app.get('/instructions', (c) => c.text(gradingInstructions(originOf(c)), 200, { 'Content-Type': 'text/markdown; charset=utf-8' }));

  /** Non-draft assignments the caller may grade; for a TA, the ones with at least one of their students. */
  const gradable = (actor: Actor): Array<{ a: AssignmentRow; rows: AssignmentRecipient[] }> =>
    deps.assignments.listAll().filter((a) => a.state !== 'draft').map((a) => ({ a, rows: recipientRows(deps, a, actor) })).filter((x) => actor.role === 'admin' || x.rows.length > 0);

  const assignmentJson = (a: AssignmentRow, rows: AssignmentRecipient[]) => {
    const submitted = rows.filter((r) => r.latest);
    return {
      id: a.id, title: a.title, state: a.state, releaseAt: a.release_at, dueAt: a.due_at, lateDueAt: a.late_due_at, allowLate: Boolean(a.allow_late), allowResubmission: Boolean(a.allow_resubmission),
      maxPoints: formatMilliPoints(a.max_points_milli), bonusPoints: formatMilliPoints(bonusPointsMilli(deps.assignments.questionsOf(a.id))), questions: deps.assignments.questionsOf(a.id).map(questionJson),
      counts: { recipients: rows.length, submitted: submitted.length, onTime: submitted.filter((r) => r.latest!.status === 'on_time').length, late: submitted.filter((r) => r.latest!.status === 'late').length, missing: rows.length - submitted.length, scored: rows.filter((r) => r.score).length },
      downloadUrl: `/api/grading/assignments/${a.id}/download`, scoresUrl: `/api/grading/assignments/${a.id}/scores`,
    };
  };

  /** The assignment named in the path, with the students the caller may see; null when it does not exist for them. */
  const load = (c: any) => {
    const id = IdParam.safeParse(c.req.param('id'));
    const a = id.success ? deps.assignments.get(id.data) : null;
    if (!a || a.state === 'draft') return null;
    const actor: Actor = c.get('actor');
    const rows = recipientRows(deps, a, actor);
    if (actor.role !== 'admin' && rows.length === 0) return null;
    return { a, rows };
  };

  /** Narrows the students by `institute`, `user` or `email`; a TA asking for another institute gets a 404 like everywhere else. */
  const narrow = (c: any, actor: Actor, rows: AssignmentRecipient[]): { rows: AssignmentRecipient[]; scope: BundleScope } | { error: Response } => {
    const institute = String(c.req.query('institute') ?? '').trim().toLowerCase() || null;
    const user = c.req.query('user') ? IdParam.safeParse(c.req.query('user')) : null;
    const email = String(c.req.query('email') ?? '').trim().toLowerCase() || null;
    let out = rows;
    if (institute) {
      if (actor.role !== 'admin' && institute !== actor.institute) return { error: notFound(c, 'Institute') };
      if (!deps.config.institutes[institute]) return { error: c.json({ error: 'bad_request', message: `Unknown institute: ${institute}.` }, 400) };
      out = out.filter((r) => r.institute === institute);
    }
    let userId: number | null = null;
    if (user || email) {
      if (user && !user.success) return { error: c.json({ error: 'bad_request', message: 'user must be a numeric id.' }, 400) };
      const one = out.find((r) => (user ? r.userId === user.data : r.email === email));
      if (!one) return { error: notFound(c, 'Student') };
      out = [one];
      userId = one.userId;
    }
    return { rows: out, scope: { institute, userId } };
  };

  app.get('/assignments', (c) => c.json({ assignments: gradable(c.get('actor')).map(({ a, rows }) => assignmentJson(a, rows)) }));

  app.get('/assignments/:id', (c) => {
    const found = load(c);
    if (!found) return notFound(c, 'Assignment');
    const actor = c.get('actor');
    const narrowed = narrow(c, actor, found.rows);
    if ('error' in narrowed) return narrowed.error;
    return c.json({
      assignment: assignmentJson(found.a, found.rows),
      students: narrowed.rows,
      institutes: (actor.role === 'admin' ? Object.values(deps.config.institutes) : Object.values(deps.config.institutes).filter((i) => i.id === actor.institute)).map((i) => ({ code: i.id, label: i.label })),
    });
  });

  app.get('/assignments/:id/download', (c) => {
    const found = load(c);
    if (!found) return notFound(c, 'Assignment');
    const actor = c.get('actor');
    const narrowed = narrow(c, actor, found.rows);
    if ('error' in narrowed) return narrowed.error;
    const name = bundleFileName(found.a, narrowed.scope, narrowed.rows);
    log.info('bundle downloaded', { assignmentId: found.a.id, by: actor.email, via: c.get('apiKey') ? 'api_key' : 'session', students: narrowed.rows.length, scope: narrowed.scope });
    const stream = tarball(bundleEntries(deps, found.a, actor, narrowed.rows, narrowed.scope, originOf(c)));
    return c.body(Readable.toWeb(stream) as ReadableStream, 200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  });

  const scoreJson = (a: AssignmentRow, r: AssignmentRecipient, s: ScoreRow, questions: ReturnType<typeof questionJson>[]): AssignmentScore => {
    const perQuestion = new Map(parseQuestionScores(s.questions_json).map((q) => [q.questionId, q]));
    return {
      userId: r.userId, email: r.email, displayName: r.displayName, institute: r.institute, submissionId: s.submission_id, receipt: r.latest?.receipt ?? null,
      score: formatMilliPoints(s.score_milli), scoreMilli: s.score_milli, maxPoints: formatMilliPoints(a.max_points_milli), feedback: s.feedback ?? '',
      questions: questions.map((q) => { const v = perQuestion.get(q.id); return { questionId: q.id, title: q.title, score: v?.scoreMilli === null || v?.scoreMilli === undefined ? null : formatMilliPoints(v.scoreMilli), maxPoints: q.maxPoints, bonus: q.bonus, feedback: v?.feedback ?? '' }; }),
      released: r.released,
      gradedBy: s.graded_by === null ? null : deps.users.findById(s.graded_by)?.email ?? null,
      apiKeyLabel: s.api_key_id === null ? null : (deps.db.prepare('SELECT label FROM api_keys WHERE id = ?').get(s.api_key_id) as { label: string } | undefined)?.label ?? null,
      revision: s.revision, updatedAt: s.updated_at,
    };
  };

  const scoresOf = (a: AssignmentRow, rows: AssignmentRecipient[]) => {
    const questions = deps.assignments.questionsOf(a.id).map(questionJson);
    const scores = deps.scores.byUser(a.id);
    return rows.flatMap((r) => { const s = scores.get(r.userId); return s ? [scoreJson(a, r, s, questions)] : []; });
  };

  app.get('/assignments/:id/scores', (c) => {
    const found = load(c);
    if (!found) return notFound(c, 'Assignment');
    const narrowed = narrow(c, c.get('actor'), found.rows);
    if ('error' in narrowed) return narrowed.error;
    return c.json({ maxPoints: formatMilliPoints(found.a.max_points_milli), scores: scoresOf(found.a, narrowed.rows) });
  });

  /** Students' regrade requests, scoped and narrowed like the scores; answer them on the staff page. */
  app.get('/assignments/:id/regrades', (c) => {
    const found = load(c);
    if (!found) return notFound(c, 'Assignment');
    const narrowed = narrow(c, c.get('actor'), found.rows);
    if ('error' in narrowed) return narrowed.error;
    return c.json({ regrades: regradeRows(deps, found.a, narrowed.rows) });
  });

  /**
   * Records scores for the students named. All or nothing: any entry that
   * names an unknown student or question, exceeds a maximum, or refers to a
   * submission the student has since replaced refuses the whole upload.
   */
  const upload = async (c: any) => {
    const found = load(c);
    if (!found) return notFound(c, 'Assignment');
    const actor: Actor = c.get('actor');
    const key: ApiKeyRow | null = c.get('apiKey');
    if (authorize(actor, 'assignment.grade') !== 'allow') return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    const body = ScoreUploadSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      const issue = body.error.issues[0];
      return c.json({ error: 'bad_request', message: issue ? `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` : 'Send { "scores": [...] }.' }, 400);
    }
    const { a, rows } = found;
    const byId = new Map(rows.map((r) => [r.userId, r]));
    const byEmail = new Map(rows.map((r) => [r.email, r]));
    const questions = deps.assignments.questionsOf(a.id);
    const qById = new Map(questions.map((q) => [q.id, q]));
    const bonus = bonusPointsMilli(questions);
    const ceiling = a.max_points_milli + bonus;
    type Problem = { index: number; student: string | null; code: string; message: string };
    const problems: Problem[] = [];
    const staged: Array<{ userId: number; submissionId: number | null; scoreMilli: number; feedback: string | null; questions: QuestionScore[] }> = [];
    const seen = new Set<number>();
    body.data.scores.forEach((e, index) => {
      const who = e.userId !== undefined ? `user ${e.userId}` : e.email ?? null;
      const problem = (code: string, message: string) => problems.push({ index, student: who, code, message });
      if (e.userId === undefined && !e.email) return problem('no_student', 'Name the student by userId or email.');
      const r = e.userId !== undefined ? byId.get(e.userId) : byEmail.get(e.email!);
      if (!r) return problem('unknown_student', `${who} is not a recipient of this assignment that you may grade.`);
      if (seen.has(r.userId)) return problem('duplicate_student', `${r.email} appears more than once.`);
      seen.add(r.userId);
      const qs: QuestionScore[] = [];
      const qSeen = new Set<string>();
      let sum = 0;
      let anyQuestion = false;
      for (const q of e.questions) {
        const def = qById.get(q.questionId);
        if (!def) { problem('unknown_question', `${r.email}: question ${q.questionId} is not part of this assignment.`); continue; }
        if (qSeen.has(q.questionId)) { problem('duplicate_question', `${r.email}: question ${q.questionId} appears more than once.`); continue; }
        qSeen.add(q.questionId);
        const milli = q.score ?? null;
        if (milli !== null) {
          if (milli > def.max_points_milli) problem('score_out_of_bounds', `${r.email}: ${formatMilliPoints(milli)} on "${def.title}" exceeds its ${formatMilliPoints(def.max_points_milli)} points.`);
          sum += milli;
          anyQuestion = true;
        }
        qs.push({ questionId: q.questionId, scoreMilli: milli, feedback: q.feedback.trim() });
      }
      let total: number | null = e.score ?? null;
      if (total !== null && anyQuestion && total !== sum) problem('total_mismatch', `${r.email}: the total ${formatMilliPoints(total)} differs from the questions' sum ${formatMilliPoints(sum)}.`);
      if (total === null && anyQuestion) total = sum;
      if (total === null) return problem('no_score', `${r.email}: give a score, or a score per question.`);
      // Bonus questions may lift a total above the maximum, by at most their own points.
      if (ceiling > 0 && total > ceiling) problem('score_out_of_bounds', `${r.email}: ${formatMilliPoints(total)} exceeds the assignment's ${formatMilliPoints(a.max_points_milli)} points${bonus ? ` plus ${formatMilliPoints(bonus)} bonus` : ''}.`);
      const active = r.latest?.id ?? null;
      if (e.submissionId !== undefined && e.submissionId !== null && e.submissionId !== active) problem('submission_superseded', `${r.email}: submission ${e.submissionId} is no longer the active one${active ? ` (now ${active}, ${r.latest!.receipt})` : ''}; download their work again.`);
      staged.push({ userId: r.userId, submissionId: active, scoreMilli: total, feedback: e.feedback.trim() || null, questions: qs });
    });
    if (problems.length) {
      const superseded = problems.some((p) => p.code === 'submission_superseded');
      return c.json({ error: superseded ? 'submission_superseded' : 'invalid_scores', message: `${problems.length} problem${problems.length === 1 ? '' : 's'}; nothing was saved.`, problems }, superseded ? 409 : 400);
    }
    deps.db.exec('BEGIN IMMEDIATE');
    try {
      for (const s of staged) deps.scores.upsert({ assignmentId: a.id, userId: s.userId, submissionId: s.submissionId, scoreMilli: s.scoreMilli, feedback: s.feedback, questions: s.questions, gradedBy: actor.id, apiKeyId: key?.id ?? null });
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
    log.info('scores uploaded', { assignmentId: a.id, by: actor.email, via: key ? 'api_key' : 'session', saved: staged.length });
    const savedIds = new Set(staged.map((s) => s.userId));
    // A released grade is live: tell those students their card changed.
    for (const r of rows) if (r.released && savedIds.has(r.userId)) deps.bus.emit(r.userId, { type: 'assignment', assignmentId: a.id });
    return c.json({ saved: staged.length, scores: scoresOf(a, rows.filter((r) => savedIds.has(r.userId))) });
  };
  app.put('/assignments/:id/scores', upload);
  app.post('/assignments/:id/scores', upload);

  return app;
}
