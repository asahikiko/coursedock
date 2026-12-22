import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { AssignmentInputSchema, GRADE_RELEASE_ALL, GradeReleaseRequestSchema, RegradeRequestInputSchema, RegradeResolveSchema, RegradeWindowRequestSchema, SUBMISSION_UPLOAD } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import type { Actor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import { artifactFile, canReviewSubmission, deliverAssignment, recipientRows, recipientsFor, regradeRows, regradeState, staffAssignmentJson, studentAssignmentJson, submissionJson, submit, SubmissionError } from './service.ts';
import type { AssignmentRow } from './repo.ts';
import { logger } from '../util/log.ts';

const log = logger('assignments');

const IdParam = z.coerce.number().int().positive();
const notFound = (c: any, what = 'Assignment') => c.json({ error: 'not_found', message: `${what} not found.` }, 404);
const forbidden = (c: any, message = 'Only course admins can manage assignments.') => c.json({ error: 'forbidden', message }, 403);

/**
 * Assignments: release (staff) and submission (students). Everything is scoped
 * by the loaded rows: a student sees an assignment only through their own chat
 * for it, an institute TA only the students `student.read` allows.
 */
export function assignmentRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));

  const parseInput = async (c: any) => {
    const body = AssignmentInputSchema.safeParse(await c.req.json().catch(() => null));
    if (body.success) return { data: body.data };
    const issue = body.error.issues[0];
    return { error: issue ? `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` : 'Check the assignment.' };
  };
  const audienceError = (input: { audience: { type: string; institutes?: string[]; emails?: string[] } }): string | null => {
    if (input.audience.type === 'institutes') {
      const unknown = input.audience.institutes!.filter((code) => !deps.config.institutes[code]);
      if (unknown.length) return `Unknown institute: ${unknown.join(', ')}.`;
    }
    return null;
  };

  // ------------------------------------------------------------ staff

  const manageable = (c: any, id: string): AssignmentRow | null => {
    const parsed = IdParam.safeParse(id);
    return parsed.success ? deps.assignments.get(parsed.data) : null;
  };
  /** What an institute TA may see: non-draft assignments with at least one of their students. */
  const reviewable = (actor: Actor, a: AssignmentRow) => {
    if (authorize(actor, 'assignment.manage') === 'allow') return true;
    return a.state !== 'draft' && recipientRows(deps, a, actor).length > 0;
  };

  app.get('/manage', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.review') !== 'allow') return forbidden(c, 'Course staff only.');
    return c.json({
      assignments: deps.assignments.listAll().filter((a) => reviewable(actor, a)).map((a) => staffAssignmentJson(deps, a, actor)),
      institutes: Object.values(deps.config.institutes).map((i) => ({ code: i.id, label: i.label })),
    });
  });

  app.post('/manage', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const body = await parseInput(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    const bad = audienceError(body.data);
    if (bad) return c.json({ error: 'bad_request', message: bad }, 400);
    const id = deps.assignments.create(actor.id, body.data);
    return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(id)!, actor) }, 201);
  });

  app.get('/manage/:id', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.review') !== 'allow') return forbidden(c, 'Course staff only.');
    const a = manageable(c, c.req.param('id'));
    if (!a || !reviewable(actor, a)) return notFound(c);
    const recipients = recipientRows(deps, a, actor);
    return c.json({ assignment: staffAssignmentJson(deps, a, actor, recipients), recipients, regrades: regradeRows(deps, a, recipients) });
  });

  app.put('/manage/:id', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const a = manageable(c, c.req.param('id'));
    if (!a) return notFound(c);
    if (a.state === 'archived') return c.json({ error: 'assignment_archived', message: 'An archived assignment cannot be edited.' }, 409);
    const body = await parseInput(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    const bad = audienceError(body.data);
    if (bad) return c.json({ error: 'bad_request', message: bad }, 400);
    // Once released, the release time is history; everything else may still change and the sweep delivers to an enlarged audience.
    const input = a.state === 'draft' ? body.data : { ...body.data, releaseAt: a.release_at };
    deps.db.exec('BEGIN IMMEDIATE');
    try {
      deps.assignments.update(a.id, input);
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      if (/FOREIGN KEY/i.test(String((err as Error).message))) return c.json({ error: 'question_in_use', message: 'A question that was removed already has grades in v1; keep it.' }, 409);
      throw err;
    }
    for (const id of new Set(deps.threads.assignmentChats(a.id).map((x) => x.user_id))) deps.bus.emit(id, { type: 'chats' });
    if (a.state === 'published') deliverAssignment(deps, deps.assignments.get(a.id)!);
    return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(a.id)!, actor) });
  });

  app.delete('/manage/:id', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const a = manageable(c, c.req.param('id'));
    if (!a) return notFound(c);
    if (a.state !== 'draft') return c.json({ error: 'not_draft', message: 'Only drafts can be deleted; archive a released assignment instead.' }, 409);
    deps.assignments.deleteDraft(a.id);
    return c.json({ ok: true });
  });

  app.post('/manage/:id/publish', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const a = manageable(c, c.req.param('id'));
    if (!a) return notFound(c);
    if (a.state === 'draft') {
      const audience = recipientsFor(deps, a);
      if (!audience.length) return c.json({ error: 'no_recipients', message: 'Nobody matches the audience yet. Check the emails or institutes.' }, 400);
      deps.assignments.setState(a.id, 'published');
    } else if (a.state !== 'published') {
      return c.json({ error: 'invalid_state', message: `An assignment that is ${a.state} cannot be published.` }, 409);
    }
    const delivered = deliverAssignment(deps, deps.assignments.get(a.id)!);
    return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(a.id)!, actor), delivered: delivered.length });
  });

  const lifecycle = (action: 'close' | 'archive', from: AssignmentRow['state'][], to: 'closed' | 'archived') => {
    app.post(`/manage/:id/${action}`, (c) => {
      const actor = c.get('actor');
      if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
      const a = manageable(c, c.req.param('id'));
      if (!a) return notFound(c);
      if (a.state !== to) {
        if (!from.includes(a.state)) return c.json({ error: 'invalid_state', message: `Cannot move from ${a.state} to ${to}.` }, 409);
        deps.assignments.setState(a.id, to);
        for (const id of new Set(deps.threads.assignmentChats(a.id).map((x) => x.user_id))) deps.bus.emit(id, { type: 'chats' });
      }
      return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(a.id)!, actor) });
    });
  };
  lifecycle('close', ['published', 'grading'], 'closed');
  lifecycle('archive', ['draft', 'published', 'closed', 'released'], 'archived');

  app.put('/manage/:id/extensions/:userId', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const a = manageable(c, c.req.param('id'));
    const userId = IdParam.safeParse(c.req.param('userId'));
    if (!a || !userId.success || !deps.users.findById(userId.data)) return notFound(c);
    const body = z.object({ extensionMillis: z.number().int().min(0).max(366 * 24 * 3600 * 1000) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'extensionMillis must be a non-negative integer of milliseconds (at most a year).' }, 400);
    if (body.data.extensionMillis === 0) deps.assignments.clearExtension(a.id, userId.data);
    else deps.assignments.setExtension(a.id, userId.data, body.data.extensionMillis, actor.id);
    deps.bus.emit(userId.data, { type: 'chats' });
    return c.json({ ok: true, extensionMillis: body.data.extensionMillis });
  });

  app.delete('/manage/:id/extensions/:userId', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.manage') !== 'allow') return forbidden(c);
    const a = manageable(c, c.req.param('id'));
    const userId = IdParam.safeParse(c.req.param('userId'));
    if (!a || !userId.success) return notFound(c);
    deps.assignments.clearExtension(a.id, userId.data);
    deps.bus.emit(userId.data, { type: 'chats' });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ grade release

  /**
   * Lets students see their uploaded scores and feedback, per institute or for
   * everyone (docs/grading.md), or takes that back. Only once submissions are
   * closed, so nobody resubmits after seeing their grade. A release is live:
   * a score uploaded or corrected afterwards is what the student sees.
   */
  const gradeRelease = (action: 'release' | 'withdraw') => app.post(`/manage/:id/grades/${action}`, async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.review') !== 'allow') return forbidden(c, 'Course staff only.');
    const a = manageable(c, c.req.param('id'));
    if (!a || !reviewable(actor, a) || a.state === 'draft') return notFound(c);
    const body = GradeReleaseRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Send { "institutes": [...] }.' }, 400);
    const codes = [...new Set(body.data.institutes.map((x) => x.toLowerCase()))];
    const unknown = codes.filter((code) => code !== GRADE_RELEASE_ALL && !deps.config.institutes[code]);
    if (unknown.length) return c.json({ error: 'bad_request', message: `Unknown institute: ${unknown.join(', ')}.` }, 400);
    const denied = codes.filter((code) => authorize(actor, 'assignment.release_grades', { kind: 'institute', institute: code === GRADE_RELEASE_ALL ? null : code }) !== 'allow');
    if (denied.length) return forbidden(c, actor.role === 'admin' ? 'Not allowed.' : 'Institute TAs release grades for their own institute only.');
    if (action === 'release' && a.state !== 'closed' && a.state !== 'archived') {
      return c.json({ error: 'still_open', message: 'Close the assignment first, so nobody can resubmit after seeing their grade.' }, 409);
    }
    const changed = codes.filter((code) => (action === 'release' ? deps.scores.release(a.id, code, actor.id) : deps.scores.withdraw(a.id, code)));
    // Students whose card should refresh: everyone for `*`, otherwise the named institutes.
    const reach = new Set(changed);
    for (const chat of deps.threads.assignmentChats(a.id)) {
      const u = deps.users.findById(chat.user_id);
      if (u && (reach.has(GRADE_RELEASE_ALL) || (u.affiliation && reach.has(u.affiliation)))) deps.bus.emit(u.id, { type: 'assignment', assignmentId: a.id });
    }
    if (changed.length) log.info(`grades ${action === 'release' ? 'released' : 'withdrawn'}`, { assignmentId: a.id, by: actor.email, institutes: changed });
    return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(a.id)!, actor), changed });
  });
  gradeRelease('release');
  gradeRelease('withdraw');

  /** Opens regrade requests for one release until `dueAt`, moves the deadline, or closes them (`null`). Same people as releasing. */
  app.put('/manage/:id/grades/regrade-window', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.review') !== 'allow') return forbidden(c, 'Course staff only.');
    const a = manageable(c, c.req.param('id'));
    if (!a || !reviewable(actor, a) || a.state === 'draft') return notFound(c);
    const body = RegradeWindowRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Send { "institute": ..., "dueAt": ... }.' }, 400);
    const code = body.data.institute.toLowerCase();
    if (authorize(actor, 'assignment.release_grades', { kind: 'institute', institute: code === GRADE_RELEASE_ALL ? null : code }) !== 'allow') {
      return forbidden(c, actor.role === 'admin' ? 'Not allowed.' : 'Institute TAs set regrade deadlines for their own institute only.');
    }
    if (!deps.scores.releasesOf(a.id).some((r) => r.institute === code)) return c.json({ error: 'not_released', message: 'Release the grades first; regrade requests belong to a release.' }, 409);
    deps.scores.setRegradeWindow(a.id, code, body.data.dueAt, actor.id);
    for (const chat of deps.threads.assignmentChats(a.id)) {
      const u = deps.users.findById(chat.user_id);
      if (u && (code === GRADE_RELEASE_ALL || u.affiliation === code)) deps.bus.emit(u.id, { type: 'assignment', assignmentId: a.id });
    }
    log.info('regrade window set', { assignmentId: a.id, by: actor.email, institute: code, dueAt: body.data.dueAt });
    return c.json({ assignment: staffAssignmentJson(deps, deps.assignments.get(a.id)!, actor) });
  });

  /** Staff answer a regrade request and mark it resolved (locking it), or reopen it. Score changes go through the grading API. */
  app.put('/manage/:id/regrades/:rid', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'assignment.grade') !== 'allow') return forbidden(c, 'Course staff only.');
    const a = manageable(c, c.req.param('id'));
    const rid = IdParam.safeParse(c.req.param('rid'));
    const row = a && rid.success ? deps.scores.regradeById(rid.data) : null;
    if (!a || !row || row.assignment_id !== a.id) return notFound(c, 'Regrade request');
    const mine = regradeRows(deps, a, recipientRows(deps, a, actor)).find((r) => r.id === row.id);
    if (!mine) return notFound(c, 'Regrade request');
    const body = RegradeResolveSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Send { "response": ..., "resolved": true }.' }, 400);
    deps.scores.resolveRegrade(row.id, body.data.resolved, body.data.response, actor.id);
    deps.bus.emit(row.user_id, { type: 'assignment', assignmentId: a.id });
    log.info(body.data.resolved ? 'regrade resolved' : 'regrade reopened', { assignmentId: a.id, requestId: row.id, by: actor.email });
    return c.json({ regrade: regradeRows(deps, a, recipientRows(deps, a, actor)).find((r) => r.id === row.id) });
  });

  // ---------------------------------------------------------- students

  /** The assignment through the caller's own chat for it; drafts and other people's assignments do not exist. */
  const mine = (actor: Actor, id: string) => {
    const parsed = IdParam.safeParse(id);
    if (!parsed.success) return null;
    const a = deps.assignments.get(parsed.data);
    if (!a || a.state === 'draft') return null;
    const chat = deps.threads.assignmentChatFor(a.id, actor.id);
    return chat ? { assignment: a, chat } : null;
  };

  app.get('/', (c) => {
    const actor = c.get('actor');
    const out = deps.assignments.listForUser(actor.id).map((a) => { const chat = deps.threads.assignmentChatFor(a.id, actor.id); return chat ? studentAssignmentJson(deps, a, chat, actor) : null; });
    return c.json({ assignments: out.filter(Boolean) });
  });

  app.get('/:id', (c) => {
    const actor = c.get('actor');
    const m = mine(actor, c.req.param('id'));
    if (!m) return notFound(c);
    return c.json({ assignment: studentAssignmentJson(deps, m.assignment, m.chat, actor) });
  });

  /** A student writes or rewrites their regrade request while the deadline on their release has not passed. */
  app.put('/:id/regrade', async (c) => {
    const actor = c.get('actor');
    const m = mine(actor, c.req.param('id'));
    if (!m) return notFound(c);
    const state = regradeState(deps, m.assignment, actor.id, actor.institute);
    if (!state) return c.json({ error: 'not_released', message: 'Your grade has not been released.' }, 409);
    if (!state.open) return c.json({ error: 'regrade_closed', message: state.request?.status === 'resolved' ? 'Your request has already been handled.' : 'Regrade requests are closed.' }, 409);
    const body = RegradeRequestInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Write your request.' }, 400);
    deps.scores.putRegrade(m.assignment.id, actor.id, body.data.body);
    log.info('regrade requested', { assignmentId: m.assignment.id, userId: actor.id });
    return c.json({ assignment: studentAssignmentJson(deps, m.assignment, m.chat, actor) });
  });

  app.delete('/:id/regrade', (c) => {
    const actor = c.get('actor');
    const m = mine(actor, c.req.param('id'));
    if (!m) return notFound(c);
    const state = regradeState(deps, m.assignment, actor.id, actor.institute);
    if (!state?.open || !state.request) return c.json({ error: 'regrade_closed', message: 'There is no open request to withdraw.' }, 409);
    deps.scores.deleteRegrade(m.assignment.id, actor.id);
    return c.json({ assignment: studentAssignmentJson(deps, m.assignment, m.chat, actor) });
  });

  app.get('/:id/submissions', (c) => {
    const actor = c.get('actor');
    const m = mine(actor, c.req.param('id'));
    if (!m) return notFound(c);
    return c.json({ submissions: deps.assignments.submissionsOf(m.assignment.id, actor.id).map((s) => submissionJson(deps, s)) });
  });

  // Multipart: `repositoryName` + `commitSha` naming the pushed commit to grade, one `report` file, and
  // an optional `note`. The body limit leaves room for the report plus the fields and boundaries.
  const reportMaxBytes = deps.assignments.maxUploadBytes(SUBMISSION_UPLOAD.defaultMaxBytes);
  app.post('/:id/submissions', bodyLimit({ maxSize: reportMaxBytes + 2_000_000, onError: (c) => c.json({ error: 'too_large', message: `The report is over ${Math.round(reportMaxBytes / 1048576)} MB.` }, 413) }), async (c) => {
    const actor = c.get('actor');
    const m = mine(actor, c.req.param('id'));
    if (!m) return notFound(c);
    const body = await c.req.parseBody({ all: true }).catch(() => null);
    if (!body) return c.json({ error: 'bad_request', message: 'Malformed submission.' }, 400);
    const repositoryName = String(body['repositoryName'] ?? '').trim();
    const commitSha = String(body['commitSha'] ?? '').trim();
    const hasRepository = Boolean(repositoryName || commitSha);
    if (hasRepository && !/^(?:[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,99}$/i.test(repositoryName)) return c.json({ error: 'invalid_repository', message: 'Enter the repository name as it appears in the course organization.' }, 400);
    if (hasRepository && !/^[a-f0-9]{40}$/i.test(commitSha)) return c.json({ error: 'invalid_commit', message: 'Enter the full 40-character commit SHA.' }, 400);
    const raw = body['report'];
    if (Array.isArray(raw)) return c.json({ error: 'one_report', message: 'Attach exactly one report file.' }, 400);
    if (!(raw instanceof File)) return c.json({ error: 'report_required', message: 'Attach your report.' }, 400);
    try {
      const row = await submit(deps, {
        actor, assignment: m.assignment, chat: m.chat, note: String(body['note'] ?? ''),
        report: { name: raw.name, size: raw.size, bytes: async () => Buffer.from(await raw.arrayBuffer()) },
        repository: hasRepository ? { name: repositoryName, commitSha } : null,
      });
      return c.json({ submission: submissionJson(deps, row) }, 201);
    } catch (err) {
      if (err instanceof SubmissionError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      throw err;
    }
  });

  /** A submission the caller owns or may review. */
  const submissionFor = (actor: Actor, assignmentId: string, submissionId: string) => {
    const a = IdParam.safeParse(assignmentId);
    const s = IdParam.safeParse(submissionId);
    if (!a.success || !s.success) return null;
    const row = deps.assignments.getSubmission(s.data);
    if (!row || row.assignment_id !== a.data) return null;
    if (row.user_id === actor.id) return row;
    return canReviewSubmission(deps, actor, row) ? row : null;
  };

  app.get('/:id/submissions/:sid', (c) => {
    const row = submissionFor(c.get('actor'), c.req.param('id'), c.req.param('sid'));
    if (!row) return notFound(c, 'Submission');
    return c.json({ submission: submissionJson(deps, row, { transcript: true }) });
  });

  app.get('/:id/submissions/:sid/artifacts/:aid', (c) => {
    const row = submissionFor(c.get('actor'), c.req.param('id'), c.req.param('sid'));
    if (!row) return notFound(c, 'Submission');
    const artifact = deps.assignments.getArtifact(decodeURIComponent(c.req.param('aid')), row.id);
    const file = artifact && artifactFile(artifact);
    if (!file) return notFound(c, 'File');
    return c.body(Readable.toWeb(fs.createReadStream(file.path)) as ReadableStream, 200, {
      'Content-Type': file.mime, 'Content-Length': String(file.size), 'Content-Disposition': `attachment; filename="${encodeURIComponent(file.name)}"`,
    });
  });

  return app;
}
