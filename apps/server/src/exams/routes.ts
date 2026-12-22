import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { EXAM_LIMITS, ExamBankSaveSchema, ExamEventInputSchema, ExamInputSchema } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import type { Actor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import { examsOf, type ExamRow } from './repo.ts';
import { BankError, parseBank } from './bank.ts';
import { listBanks, saveBank } from './banks.ts';
import {
  ExamError, bankQuestionJson, createExam, deliverExam, examResults, examResultsCsv, marksVisibleTo, notifyRecipients, phaseOf, recipientsFor, resetSession, sessionRows, staffExamJson,
  startExam, studentExamJson, updateExam,
} from './service.ts';
import { logger } from '../util/log.ts';

const log = logger('exams');

const IdParam = z.coerce.number().int().positive();
const notFound = (c: any, what = 'Exam') => c.json({ error: 'not_found', message: `${what} not found.` }, 404);
const forbidden = (c: any, message = 'Only course admins can manage exams.') => c.json({ error: 'forbidden', message }, 403);
/** A page that reports this many events has said all it can; more are dropped. */
const MAX_EVENTS_PER_STUDENT = 2000;

/**
 * Exams (docs/exams.md). A student reaches an exam only through their own chat
 * for it; staff routes live under /manage, where admins manage and institute
 * TAs watch and download their own students.
 */
export function examRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  const repo = examsOf(deps);

  const load = (id: string): ExamRow | null => {
    const parsed = IdParam.safeParse(id);
    return parsed.success ? repo.get(parsed.data) : null;
  };
  const parseInput = async (c: any) => {
    const body = ExamInputSchema.safeParse(await c.req.json().catch(() => null));
    if (body.success) return { data: body.data };
    const issue = body.error.issues[0];
    return { error: issue ? `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` : 'Check the exam.' };
  };
  const examError = (c: any, err: unknown) => {
    if (err instanceof ExamError) return c.json({ error: err.code, message: err.message, ...(err.problems.length ? { problems: err.problems } : {}) }, err.status as 400);
    throw err;
  };
  /** What an institute TA may see: published exams that reached at least one of their students. */
  const reviewable = (actor: Actor, e: ExamRow) => authorize(actor, 'exam.manage') === 'allow' || (e.state !== 'draft' && sessionRows(deps, e, actor).length > 0);

  // ------------------------------------------------------------ staff

  app.get('/manage', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.review') !== 'allow') return forbidden(c, 'Course staff only.');
    return c.json({
      exams: repo.listAll().filter((e) => reviewable(actor, e)).map((e) => staffExamJson(deps, e, actor)),
      institutes: Object.values(deps.config.institutes).map((i) => ({ code: i.id, label: i.label })),
    });
  });

  /** The base problem sets kept on this server (DATA_DIR/exam-banks), with how each parses. They hold the answers: admins only. */
  app.get('/manage/banks', (c) => {
    if (authorize(c.get('actor'), 'exam.manage') !== 'allow') return forbidden(c);
    return c.json({ banks: listBanks(deps.env.dataDir) });
  });

  const bankLimit = bodyLimit({ maxSize: EXAM_LIMITS.bankChars * 4 + 64 * 1024, onError: (c) => c.json({ error: 'too_large', message: 'The bank file is too large.' }, 413) });

  /** Keeps a problem set on the server under a name, so exams (a trial, the real one, a rerun) can be created from it without the file. */
  app.post('/manage/banks', bankLimit, async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const body = ExamBankSaveSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Give a name and the file.' }, 400);
    try {
      parseBank(body.data.bank);
    } catch (err) {
      if (!(err instanceof BankError)) throw err;
      return c.json({ error: 'invalid_bank', message: `The problem set has ${err.problems.length} problem${err.problems.length === 1 ? '' : 's'}: ${err.problems[0]}`, problems: err.problems }, 400);
    }
    if (!saveBank(deps.env.dataDir, body.data.name, body.data.bank)) return c.json({ error: 'bad_request', message: 'Not a problem set name.' }, 400);
    log.info('exam bank saved', { name: body.data.name, by: actor.id });
    return c.json({ banks: listBanks(deps.env.dataDir) }, 201);
  });

  app.post('/manage', bankLimit, async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const body = await parseInput(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    try {
      const e = createExam(deps, actor.id, body.data);
      return c.json({ exam: staffExamJson(deps, e, actor) }, 201);
    } catch (err) {
      return examError(c, err);
    }
  });

  app.get('/manage/:id', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.review') !== 'allow') return forbidden(c, 'Course staff only.');
    const e = load(c.req.param('id'));
    if (!e || !reviewable(actor, e)) return notFound(c);
    const sessions = sessionRows(deps, e, actor);
    // The bank, keys included, is the admins': an institute TA meets it in the results, once the exam is closed.
    const questions = authorize(actor, 'exam.manage') === 'allow' ? repo.questionsOf(e.id).map(bankQuestionJson) : null;
    return c.json({ exam: staffExamJson(deps, e, actor, sessions), sessions, questions });
  });

  app.put('/manage/:id', bankLimit, async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    const body = await parseInput(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    try {
      return c.json({ exam: staffExamJson(deps, updateExam(deps, e, body.data), actor) });
    } catch (err) {
      return examError(c, err);
    }
  });

  app.delete('/manage/:id', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    // An exam students have sat is a record; only a draft, or one nobody but staff has started, can go.
    const sat = sessionRows(deps, e, actor).filter((s) => s.started && !s.staff).length;
    if (sat > 0) return c.json({ error: 'exam_started', message: `${sat} student${sat === 1 ? ' has' : 's have'} started this exam; it can be closed but not deleted.` }, 409);
    const recipients = new Set(deps.threads.examChats(e.id).map((x) => x.user_id));
    repo.delete(e.id);
    for (const id of recipients) deps.bus.emit(id, { type: 'chats' });
    log.info('exam deleted', { id: e.id, by: actor.id });
    return c.json({ ok: true });
  });

  /** Publishing delivers the exam chat with its rules; nobody can start before the opening time. */
  app.post('/manage/:id/publish', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    if (e.state === 'closed') return c.json({ error: 'invalid_state', message: 'This exam is closed. Extend it to take answers again.' }, 409);
    if (e.state === 'draft') {
      if (!recipientsFor(deps, e).length) return c.json({ error: 'no_recipients', message: 'Nobody matches the audience yet. Check the emails or institutes.' }, 400);
      if (new Date(e.closes_at) <= new Date()) return c.json({ error: 'window_passed', message: 'The closing time has already passed. Set the exam window first.' }, 400);
      repo.setState(e.id, 'published');
    }
    const delivered = deliverExam(deps, repo.get(e.id)!);
    notifyRecipients(deps, repo.get(e.id)!);
    return c.json({ exam: staffExamJson(deps, repo.get(e.id)!, actor), delivered: delivered.length });
  });

  /** Opens a published exam now instead of at its opening time. */
  app.post('/manage/:id/open', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    if (e.state !== 'published') return c.json({ error: 'invalid_state', message: e.state === 'draft' ? 'Publish the exam first.' : 'This exam is closed. Extend it to take answers again.' }, 409);
    if (new Date(e.closes_at) <= new Date()) return c.json({ error: 'window_passed', message: 'The closing time has already passed. Extend the exam first.' }, 409);
    if (phaseOf(e) === 'scheduled') repo.setWindow(e.id, new Date().toISOString(), e.closes_at);
    notifyRecipients(deps, repo.get(e.id)!);
    return c.json({ exam: staffExamJson(deps, repo.get(e.id)!, actor) });
  });

  /** Stops the exam for everyone at once; recorded answers stand. */
  app.post('/manage/:id/close', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    if (e.state === 'draft') return c.json({ error: 'invalid_state', message: 'A draft has nothing to close.' }, 409);
    if (e.state !== 'closed') repo.setState(e.id, 'closed');
    notifyRecipients(deps, repo.get(e.id)!);
    return c.json({ exam: staffExamJson(deps, repo.get(e.id)!, actor) });
  });

  /** Moves the closing time, which also reopens an exam that was closed (by the clock or by staff). */
  app.post('/manage/:id/extend', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    if (!e) return notFound(c);
    if (e.state === 'draft') return c.json({ error: 'invalid_state', message: 'Edit the draft instead.' }, 409);
    const body = z.object({ closesAt: z.string().refine((s) => !Number.isNaN(Date.parse(s))) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Give the new closing time.' }, 400);
    const closesAt = new Date(body.data.closesAt);
    if (closesAt <= new Date() || closesAt <= new Date(e.opens_at)) return c.json({ error: 'bad_request', message: 'The new closing time must be in the future and after the opening time.' }, 400);
    repo.setWindow(e.id, e.opens_at, closesAt.toISOString());
    if (e.state === 'closed') repo.setState(e.id, 'published');
    notifyRecipients(deps, repo.get(e.id)!);
    return c.json({ exam: staffExamJson(deps, repo.get(e.id)!, actor) });
  });

  app.get('/manage/:id/results', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.review') !== 'allow') return forbidden(c, 'Course staff only.');
    const e = load(c.req.param('id'));
    if (!e || !reviewable(actor, e)) return notFound(c);
    // The results carry the keys and the marks: an institute TA gets them once nobody can answer any more.
    if (!marksVisibleTo(actor, e)) return c.json({ error: 'exam_open', message: 'Results are available to institute TAs once the exam is closed.' }, 409);
    const name = `exam-${e.id}-results`;
    if (c.req.query('format') === 'csv') {
      c.header('content-type', 'text/csv; charset=utf-8');
      c.header('content-disposition', `attachment; filename="${name}.csv"`);
      // A byte-order mark, so a spreadsheet opens the students' names and the maths as UTF-8.
      return c.body(`﻿${examResultsCsv(deps, e, actor)}`);
    }
    if (c.req.query('download') !== undefined) c.header('content-disposition', `attachment; filename="${name}.json"`);
    return c.json(examResults(deps, e, actor));
  });

  /** Gives one recipient a fresh start: their paper and answers are discarded. For a trial run or a broken session, not a regrade. */
  app.post('/manage/:id/sessions/:userId/reset', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'exam.manage') !== 'allow') return forbidden(c);
    const e = load(c.req.param('id'));
    const userId = IdParam.safeParse(c.req.param('userId'));
    if (!e || !userId.success) return notFound(c);
    if (!resetSession(deps, e, userId.data)) return notFound(c, 'Session');
    log.info('exam session reset by staff', { id: e.id, userId: userId.data, by: actor.id });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------- student

  /** The caller's own exam, found through their chat for it; anyone else's, and any draft, is a 404. */
  const mine = (c: any): ExamRow | null => {
    const e = load(c.req.param('id'));
    if (!e || e.state === 'draft') return null;
    return deps.threads.examChatFor(e.id, c.get('actor').id) ? e : null;
  };

  app.get('/:id', (c) => {
    const e = mine(c);
    if (!e) return notFound(c);
    return c.json({ exam: studentExamJson(deps, e, c.get('actor')) });
  });

  /** Starts the caller's exam: their paper is drawn and one session is opened per problem. */
  app.post('/:id/start', (c) => {
    const e = mine(c);
    if (!e) return notFound(c);
    const actor = c.get('actor');
    const result = startExam(deps, e, actor);
    if (result === 'not_open') return c.json({ error: 'exam_not_open', message: phaseOf(e) === 'scheduled' ? 'The exam has not opened yet.' : 'The exam is closed.' }, 409);
    if (result === 'not_delivered') return notFound(c);
    if (result === 'empty') return c.json({ error: 'exam_empty', message: 'This exam has no problems yet. Tell an invigilator.' }, 409);
    // Started just now or a moment ago from another tab: either way the paper is there.
    return c.json({ exam: studentExamJson(deps, e, actor) }, result === 'started' ? 201 : 200);
  });

  /** The exam page tells the server when it was left or returned to. Recorded only while the exam is open. */
  app.post('/:id/events', async (c) => {
    const e = mine(c);
    if (!e) return notFound(c);
    const body = ExamEventInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Unknown event.' }, 400);
    const actor = c.get('actor');
    if (phaseOf(e) === 'open' && repo.eventCount(e.id, actor.id) < MAX_EVENTS_PER_STUDENT) repo.recordEvent(e.id, actor.id, body.data.type);
    return c.json({ ok: true, awayEvents: repo.awayCount(e.id, actor.id) });
  });

  return app;
}
