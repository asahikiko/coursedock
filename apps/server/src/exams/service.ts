import { EXAM_AWAY_EVENTS, EXAM_LIMITS, type ExamBankQuestion, type ExamBankSummary, type ExamInput, type ExamPhase, type ExamSession, type StaffExam, type StudentExam, type ThreadExam } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { deriveActor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import type { ChatRow } from '../db/threads.ts';
import type { UserRow } from '../db/users.ts';
import { parseAudience } from '../assignments/repo.ts';
import { formatMilliPoints } from '../assignments/timing.ts';
import { logger } from '../util/log.ts';
import { routeId } from '../config/load.ts';
import { BankError, parseBank, type BankQuestion } from './bank.ts';
import { readBank } from './banks.ts';
import { bankKeyFor, composition, drawPaper, letterFor, newSeed } from './paper.ts';
import {
  CLOSED, HUB_NOTE, choiceReminder, emptyReminder, formatPoints, isStart, notOpenYet, openingMessage, otherProblem, parseChoice, parseProblemMessage,
  problemMarkdown, recorded, severalReminder, startedMessage, tooLong, type ShownQuestion,
} from './protocol.ts';
import { choiceOrderOf, choicesOf, clarificationRoutesOf, examsOf, type ExamItemRow, type ExamQuestionRow, type ExamRow, type ExamSessionRow } from './repo.ts';

const log = logger('exams');

export class ExamError extends Error {
  constructor(public code: string, message: string, public status = 400, public problems: string[] = []) { super(message); }
}

// -------------------------------------------------------------------- phase

export type StaffPhase = 'draft' | ExamPhase;

/** Where the exam stands now. A published exam opens and closes by the clock; nothing has to run for that. */
export function phaseOf(e: Pick<ExamRow, 'state' | 'opens_at' | 'closes_at'>, at = new Date()): StaffPhase {
  if (e.state === 'draft') return 'draft';
  if (e.state === 'closed') return 'closed';
  if (at < new Date(e.opens_at)) return 'scheduled';
  return at < new Date(e.closes_at) ? 'open' : 'closed';
}

const inTransaction = <T>(deps: Pick<AppDeps, 'db'>, fn: () => T): T => {
  deps.db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    deps.db.exec('COMMIT');
    return out;
  } catch (err) {
    deps.db.exec('ROLLBACK');
    throw err;
  }
};

// ----------------------------------------------------------- create and edit

export function bankSummary(questions: ReadonlyArray<Pick<ExamQuestionRow, 'section' | 'kind' | 'points_milli'>>, count: number): ExamBankSummary {
  const sections: ExamBankSummary['sections'] = [];
  for (const q of questions) {
    let s = sections.find((x) => x.section === q.section);
    if (!s) sections.push((s = { section: q.section, mcq: 0, short: 0 }));
    s[q.kind]++;
  }
  const strata = composition(questions, count);
  // Every question of a bank carries the same points, so a paper's total does not depend on the draw.
  const perQuestion = questions[0]?.points_milli ?? 0;
  return {
    questions: questions.length, mcq: questions.filter((q) => q.kind === 'mcq').length, short: questions.filter((q) => q.kind === 'short').length,
    sections, composition: strata.filter((s) => s.count > 0).map((s) => ({ section: s.section, kind: s.kind, count: s.count })),
    paperPoints: formatMilliPoints(perQuestion * strata.reduce((n, s) => n + s.count, 0)),
  };
}

function parseBankOrThrow(markdown: string): BankQuestion[] {
  try {
    return parseBank(markdown);
  } catch (err) {
    if (err instanceof BankError) throw new ExamError('invalid_bank', `The question bank has ${err.problems.length} problem${err.problems.length === 1 ? '' : 's'}: ${err.problems[0]}`, 400, err.problems);
    throw err;
  }
}

/** The bank an input brings: the Markdown it carries, or the base problem set on the server it names. Null when it brings none. */
function bankOf(deps: Pick<AppDeps, 'env'>, input: ExamInput): BankQuestion[] | null {
  if (input.bank?.trim()) return parseBankOrThrow(input.bank);
  if (!input.bankName) return null;
  const markdown = readBank(deps.env.dataDir, input.bankName);
  if (markdown === null) throw new ExamError('bank_not_found', `There is no problem set "${input.bankName}" on the server.`, 404);
  return parseBankOrThrow(markdown);
}

function checkInput(deps: Pick<AppDeps, 'config'>, input: ExamInput, count: number, bankSize: number) {
  if (input.audience.type === 'institutes') {
    const unknown = input.audience.institutes.filter((code) => !deps.config.institutes[code]);
    if (unknown.length) throw new ExamError('bad_request', `Unknown institute: ${unknown.join(', ')}.`);
  }
  if (count > bankSize) throw new ExamError('bad_request', `A paper of ${count} problems needs a bank at least that large; this one has ${bankSize}.`);
}

/** A draft exam with its bank. Nothing reaches a student until it is published. Needs no running server, so the import tool can call it. */
export function createExam(deps: Pick<AppDeps, 'db' | 'config' | 'env'>, createdBy: number | null, input: ExamInput): ExamRow {
  const bank = bankOf(deps, input);
  if (!bank) throw new ExamError('bank_required', 'Choose a problem set: one kept on the server, or a file.');
  // Without a number, a paper is the whole bank: every student gets every problem, in their own order.
  const questionCount = input.questionCount ?? bank.length;
  checkInput(deps, input, questionCount, bank.length);
  const repo = examsOf(deps);
  const id = inTransaction(deps, () => repo.create(createdBy, { ...input, questionCount }, bank));
  log.info('exam created', { id, questions: bank.length, paper: questionCount });
  return repo.get(id)!;
}

/**
 * Edits an exam. Its window, audience and limits may change at any time; the
 * bank and the paper size are frozen once the first student has a paper drawn
 * from them, since every paper must come from the same bank.
 */
export function updateExam(deps: AppDeps, e: ExamRow, input: ExamInput): ExamRow {
  const repo = examsOf(deps);
  const started = repo.sessionCount(e.id) > 0;
  const bank = bankOf(deps, input);
  if (started && bank) throw new ExamError('exam_started', 'Students already hold papers drawn from this bank; it can no longer be replaced.', 409);
  const bankSize = bank?.length ?? repo.questionsOf(e.id).length;
  const questionCount = input.questionCount ?? bankSize;
  if (started && questionCount !== e.question_count) throw new ExamError('exam_started', 'Students already hold papers; the number of problems can no longer change.', 409);
  checkInput(deps, input, questionCount, bankSize);
  inTransaction(deps, () => {
    repo.update(e.id, { ...input, questionCount });
    if (bank) repo.replaceBank(e.id, bank);
  });
  const updated = repo.get(e.id)!;
  notifyRecipients(deps, updated);
  if (updated.state === 'published') deliverExam(deps, updated);
  return updated;
}

// ------------------------------------------------------------------ delivery

/** Who the audience resolves to today. Unknown emails are simply not there yet. */
export function recipientsFor(deps: AppDeps, e: ExamRow): UserRow[] {
  const audience = parseAudience(e.audience_json);
  const active = deps.users.listActive();
  if (audience.type === 'everyone') return active;
  if (audience.type === 'institutes') { const set = new Set(audience.institutes); return active.filter((u) => u.affiliation && set.has(u.affiliation)); }
  const set = new Set(audience.emails);
  return active.filter((u) => set.has(u.email.toLowerCase()));
}

export function notifyRecipients(deps: AppDeps, e: ExamRow) {
  for (const id of new Set(deps.threads.examChats(e.id).map((c) => c.user_id))) {
    deps.bus.emit(id, { type: 'chats' });
    deps.bus.emit(id, { type: 'exam', examId: e.id });
  }
}

/**
 * Gives every recipient without one their exam chat, opened with the rules.
 * The chat is the delivery record, as for assignments, so an account that joins
 * the audience later is picked up by the next sweep. Returns who got one now.
 */
export function deliverExam(deps: AppDeps, e: ExamRow): number[] {
  if (phaseOf(e) === 'draft' || phaseOf(e) === 'closed') return [];
  const existing = new Set(deps.threads.examChats(e.id).map((c) => c.user_id));
  const opening = openingMessage({ title: e.title, questionCount: e.question_count, clarificationLimit: e.clarification_limit });
  const created: number[] = [];
  for (const u of recipientsFor(deps, e)) {
    if (existing.has(u.id)) continue;
    inTransaction(deps, () => {
      if (deps.threads.examChatFor(e.id, u.id)) return;
      const chatId = deps.threads.createForExam(u.id, e.id, e.title.slice(0, 120));
      deps.messages.insertNote(chatId, opening);
      created.push(u.id);
    });
  }
  for (const id of created) deps.bus.emit(id, { type: 'chats' });
  if (created.length) log.info('exam delivered', { id: e.id, recipients: created.length });
  return created;
}

/** The sweep: published exams that have not closed reach whoever joined their audience since. */
export function deliverDueExams(deps: AppDeps): void {
  for (const e of examsOf(deps).listPublished()) {
    try { deliverExam(deps, e); } catch (err) { log.error('exam delivery failed', { id: e.id, error: String((err as Error).message ?? err) }); }
  }
}

// --------------------------------------------------------------- the paper

/** The exam a chat belongs to (the recipient's own exam chat, or the session of one problem), unless it is still a draft or gone. */
export function examForChat(deps: AppDeps, chat: Pick<ChatRow, 'exam_id' | 'parent_chat_id'>): ExamRow | null {
  if (chat.exam_id === null || chat.parent_chat_id !== null) return null;
  const e = examsOf(deps).get(chat.exam_id);
  return e && e.state !== 'draft' ? e : null;
}

/**
 * A problem as one student sees it: the stem, and the choices in their order
 * under their letters. This is all of a question that ever leaves the server
 * for a student or a model: no key, rubric, explanation, source or concept.
 */
export function shownQuestion(q: ExamQuestionRow, item: Pick<ExamItemRow, 'choice_order_json'>): ShownQuestion {
  const text = new Map(choicesOf(q).map((c) => [c.key, c.text]));
  return { qid: q.qid, kind: q.kind, prompt: q.prompt, pointsMilli: q.points_milli, choices: choiceOrderOf(item).map((k) => text.get(k) ?? '') };
}

type Paper = { session: ExamSessionRow; items: ExamItemRow[]; question: (item: ExamItemRow) => ExamQuestionRow };

function paperOf(deps: AppDeps, e: ExamRow, userId: number): Paper | null {
  const repo = examsOf(deps);
  const session = repo.sessionFor(e.id, userId);
  if (!session) return null;
  const byId = new Map(repo.questionsOf(e.id).map((q) => [q.id, q]));
  return { session, items: repo.itemsOf(session.id), question: (item) => byId.get(item.question_id)! };
}

/**
 * Draws one student's paper and opens a session for each of its problems: a
 * chat whose first message is the problem as that student sees it. The caller
 * holds the transaction and has checked that the exam is open and not started.
 */
function openPaper(deps: AppDeps, e: ExamRow, userId: number, hubChatId: number): Paper | null {
  const repo = examsOf(deps);
  const bank = repo.questionsOf(e.id);
  const seed = newSeed();
  const drawn = drawPaper(bank.map((q) => ({ id: q.id, section: q.section, kind: q.kind, choiceKeys: choicesOf(q).map((c) => c.key), fixedOrder: Boolean(q.fixed_order) })), e.question_count, seed);
  if (!drawn.length) return null;
  const byId = new Map(bank.map((q) => [q.id, q]));
  const sessionId = repo.startSession(e.id, userId, hubChatId, seed, drawn);
  drawn.forEach((item, index) => {
    const q = byId.get(item.questionId)!;
    const chatId = deps.threads.createForExamItem(userId, e.id, index + 1, `${q.qid} · ${e.title}`.slice(0, 120));
    deps.messages.insertNote(chatId, problemMarkdown(shownQuestion(q, { choice_order_json: JSON.stringify(item.choiceOrder) })));
    repo.setItemChat(sessionId, index + 1, chatId);
  });
  repo.log(sessionId, { kind: 'start' });
  return paperOf(deps, e, userId);
}

const startedNote = (e: ExamRow, paper: Paper) => {
  const kinds = paper.items.map((i) => paper.question(i).kind);
  const points = formatPoints(paper.items.reduce((n, i) => n + paper.question(i).points_milli, 0));
  return startedMessage(paper.items.length, kinds.filter((k) => k === 'mcq').length, kinds.filter((k) => k === 'short').length, points, e.closes_at);
};

/** Starts the exam for one recipient: their paper is drawn and its problems appear on their exam page. */
export function startExam(deps: AppDeps, e: ExamRow, actor: Actor): 'started' | 'not_open' | 'already_started' | 'not_delivered' | 'empty' {
  if (phaseOf(e) !== 'open') return 'not_open';
  const hub = deps.threads.examChatFor(e.id, actor.id);
  if (!hub) return 'not_delivered';
  if (examsOf(deps).sessionFor(e.id, actor.id)) return 'already_started';
  const paper = inTransaction(deps, () => {
    const opened = openPaper(deps, e, actor.id, hub.id);
    if (opened) { deps.messages.insertNote(hub.id, startedNote(e, opened)); deps.threads.touch(hub.id); }
    return opened;
  });
  if (!paper) return 'empty';
  deps.bus.emit(actor.id, { type: 'chats' });
  deps.bus.emit(actor.id, { type: 'exam', examId: e.id });
  deps.bus.emit(actor.id, { type: 'thread', chatId: hub.id, visibility: 'private', institute: null });
  return 'started';
}

/** The sidebar's and the chat page's view of a chat that belongs to an exam, or null when the chat does not. */
export function threadExam(deps: AppDeps, chat: ChatRow): ThreadExam | null {
  const e = examForChat(deps, chat);
  if (!e) return null;
  const repo = examsOf(deps);
  const session = repo.sessionFor(e.id, chat.user_id);
  const items = session ? repo.itemsOf(session.id) : [];
  let hubChatId = chat.id;
  let problem: string | null = null;
  if (chat.exam_item !== null) {
    hubChatId = deps.threads.examChatFor(e.id, chat.user_id)?.id ?? chat.id;
    const item = items.find((i) => i.position === chat.exam_item);
    problem = (item && repo.question(item.question_id)?.qid) ?? `#${chat.exam_item}`;
  }
  return {
    id: e.id, title: e.title, phase: phaseOf(e) as ExamPhase, opensAt: e.opens_at, closesAt: e.closes_at,
    started: session !== null, answered: items.filter((i) => i.answered_at !== null).length, total: session ? items.length : e.question_count,
    hubChatId, problem,
  };
}

export function studentExamJson(deps: AppDeps, e: ExamRow, actor: Actor): StudentExam {
  const repo = examsOf(deps);
  const paper = paperOf(deps, e, actor.id);
  const asked = new Map<number, number>();
  if (paper) for (const l of repo.logOf(paper.session.id)) if (l.kind === 'clarification' && l.position !== null) asked.set(l.position, (asked.get(l.position) ?? 0) + 1);
  const items = paper?.items ?? [];
  return {
    id: e.id, title: e.title, phase: phaseOf(e) as ExamPhase, opensAt: e.opens_at, closesAt: e.closes_at, serverNow: new Date().toISOString(),
    questionCount: e.question_count, paperPoints: bankSummary(repo.questionsOf(e.id), e.question_count).paperPoints,
    started: paper !== null, startedAt: paper?.session.started_at ?? null, answered: items.filter((i) => i.answered_at !== null).length, total: paper ? items.length : e.question_count,
    clarificationsUsed: [...asked.values()].reduce((n, x) => n + x, 0), clarificationLimit: e.clarification_limit,
    awayEvents: repo.awayCount(e.id, actor.id),
    items: items.flatMap((i) => {
      // A problem whose session is gone cannot be opened; it is left out rather than shown dead.
      if (i.chat_id === null) return [];
      const q = paper!.question(i);
      return [{
        position: i.position, qid: q.qid, kind: q.kind, points: formatMilliPoints(q.points_milli), chatId: i.chat_id, choices: choiceOrderOf(i).length,
        answer: i.answered_at === null ? null : { choice: i.answer_choice, text: i.answer_text ?? '', answeredAt: i.answered_at, revisions: i.revisions },
        asked: asked.get(i.position) ?? 0,
      }];
    }),
  };
}

// ------------------------------------------------------------- the lockdown

/**
 * The open exam that keeps a student out of every other chat, or null. While
 * an exam a student received is open, the ordinary AI TA (which runs code and
 * reads the Library) and every discussion are closed to them; staff are never
 * locked, so they can keep answering questions while trying a paper.
 */
export function examLockFor(deps: AppDeps, actor: Actor): ExamRow | null {
  if (actor.role !== 'student') return null;
  const repo = examsOf(deps);
  for (const c of deps.threads.examChatsOfUser(actor.id)) {
    const e = repo.get(c.exam_id);
    if (e && phaseOf(e) === 'open') return e;
  }
  return null;
}

// ------------------------------------------------------- handling a message

/** A message for the exam assistant that the server accepted; the caller hands it to the clarifier once the transaction is over. */
export type ClarificationRequest = {
  exam: ExamRow;
  session: ExamSessionRow;
  /** The problem of the session the message was sent in, as this student sees it. */
  question: ShownQuestion;
  position: number;
  /** Earlier exchanges with the assistant in this session, oldest first. */
  history: Array<{ request: string; reply: string }>;
  /** What the student wrote. */
  text: string;
  userMessageId: number;
  assistantMessageId: number;
  attemptId: string;
};

export type ExamOutcome =
  | { kind: 'reply'; userMessageId: number; assistantMessageId: number; text: string }
  | { kind: 'clarification'; request: ClarificationRequest }
  | { kind: 'refused'; status: number; code: string; message: string };

type LogEntry = { kind: string; position?: number | null; text?: string | null; choice?: string | null; key?: string | null };

/** How much of a session the assistant is shown again with each new message. */
const HISTORY_EXCHANGES = 4;

/**
 * Takes one message sent in a chat of an exam. In the session of a problem,
 * `Answer: …` records the answer to that problem, and anything else is for the
 * exam assistant: validated and logged here, answered by the clarifier.
 * Recording happens here, in one transaction, without a model. The recipient's
 * own exam chat records nothing; it only takes `Start`.
 */
export function handleExamMessage(deps: AppDeps, input: {
  actor: Actor; thread: ChatRow; exam: ExamRow; content: string; attemptId: string;
  /** A reply from the assistant is still streaming in this chat. */
  replyRunning: boolean;
  /** The student already has as many replies streaming, in other problems, as one student may. */
  assistantBusy: boolean;
}): ExamOutcome {
  const { actor, thread, exam, content } = input;
  const repo = examsOf(deps);
  if (thread.user_id !== actor.id) return { kind: 'refused', status: 404, code: 'not_found', message: 'Chat not found' };
  if (input.replyRunning) return { kind: 'refused', status: 409, code: 'turn_in_progress', message: 'Wait for the assistant to finish (or stop it), then send your message.' };

  const outcome = inTransaction(deps, (): ExamOutcome & { started?: boolean } => {
    const userMessageId = deps.messages.insertUser(thread.id, actor.id, content);
    const say = (text: string, entry?: LogEntry, sessionId?: number): ExamOutcome => {
      const assistantMessageId = deps.messages.insertNote(thread.id, text);
      if (entry && sessionId !== undefined) repo.log(sessionId, { ...entry, userMessageId, assistantMessageId });
      deps.threads.touch(thread.id);
      return { kind: 'reply', userMessageId, assistantMessageId, text };
    };

    const phase = phaseOf(exam);
    if (phase === 'scheduled') return say(notOpenYet(exam.opens_at));
    if (phase !== 'open') return say(CLOSED);

    const paper = paperOf(deps, exam, actor.id);
    if (thread.exam_item === null) {
      // The exam's own chat: the page shows the problems instead of a composer, so only a client without the page writes here.
      if (paper || !isStart(content)) return say(HUB_NOTE);
      const opened = openPaper(deps, exam, actor.id, thread.id);
      return opened ? { ...say(startedNote(exam, opened)), started: true } : say('This exam has no problems yet. Tell an invigilator.');
    }

    const item = paper?.items.find((i) => i.position === thread.exam_item && i.chat_id === thread.id) ?? null;
    if (!paper || !item) return say('This problem is no longer part of your paper. Go back to the exam page.');
    const { session } = paper;
    const q = paper.question(item);
    const note = (text: string) => say(text, { kind: 'invalid', position: item.position }, session.id);
    /** Checks an answer against its problem and records it, or says why it is not one. */
    const record = (text: string): ExamOutcome => {
      if (text.length > EXAM_LIMITS.answerChars) return note(tooLong('answer'));
      let choice: string | null = null;
      let key: string | null = null;
      if (q.kind === 'mcq') {
        // The letter is the student's; the paper stored before the problem was shown says which bank choice it stands for.
        const order = choiceOrderOf(item);
        choice = parseChoice(text, order.length);
        key = choice ? bankKeyFor(order, choice) : null;
        if (!choice || !key) return note(choiceReminder(q.qid, order.length));
      }
      const replaced = item.answered_at !== null;
      repo.recordAnswer(session.id, item.position, { text, choice, key });
      return say(recorded(q.qid, choice, replaced), { kind: replaced ? 'correction' : 'answer', position: item.position, text, choice, key }, session.id);
    };

    const message = parseProblemMessage(content);
    switch (message.kind) {
      case 'several':
        return note(severalReminder(q.qid));
      case 'empty':
        return note(emptyReminder(q.qid));
      case 'answer':
        return record(message.text);
      case 'correction':
        // An answer that names its problem is taken only in that problem's session.
        return message.number === q.number ? record(message.text) : note(otherProblem(message.number, q.qid));
      case 'ask': {
        const how = 'To record an answer, start your message with `Answer:` or use the answer box.';
        if (exam.clarification_limit <= 0) return note(`There is no assistant in this exam; ask an invigilator if something is unclear. ${how}`);
        if (actor.enrollmentStatus === 'audit') return note(`The assistant needs AI access, which is not enabled for your account. ${how}`);
        if (message.text.length > EXAM_LIMITS.clarificationChars) return note(tooLong('message'));
        const used = repo.countLog(session.id, 'clarification');
        if (used >= exam.clarification_limit) return note(`You have used all ${exam.clarification_limit} of your messages to the assistant in this exam. ${how}`);
        if (input.assistantBusy) return note('The assistant is still answering you in other problems. Wait for one of those replies to finish, then ask again.');
        const history = repo.clarificationsOn(session.id, item.position, HISTORY_EXCHANGES).flatMap((row) => {
          const request = row.user_message_id ? deps.messages.get(row.user_message_id) : null;
          const reply = row.assistant_message_id ? deps.messages.get(row.assistant_message_id) : null;
          return request && reply && reply.status === 'complete' && reply.content.trim() ? [{ request: request.content, reply: reply.content }] : [];
        });
        const assistantMessageId = deps.messages.insertAssistantPlaceholder(thread.id, input.attemptId);
        repo.log(session.id, { kind: 'clarification', position: item.position, userMessageId, assistantMessageId });
        deps.threads.touch(thread.id);
        return { kind: 'clarification', request: { exam, session, question: shownQuestion(q, item), position: item.position, history, text: message.text, userMessageId, assistantMessageId, attemptId: input.attemptId } };
      }
    }
  });
  if ('started' in outcome && outcome.started) { deps.bus.emit(actor.id, { type: 'chats' }); delete outcome.started; }
  return outcome;
}

// ------------------------------------------------------------------- staff

type Recipient = { user: UserRow; who: Actor; chatId: number };

/** The recipients a viewer may see: everyone for admins (staff who received a paper included), their institute's students for a TA. */
function recipientsVisibleTo(deps: AppDeps, e: ExamRow, viewer: Actor): Recipient[] {
  const adminIds = deps.users.platformAdminIds();
  const out: Recipient[] = [];
  for (const chat of deps.threads.examChats(e.id)) {
    const u = deps.users.findById(chat.user_id);
    if (!u || u.disabled) continue;
    const who = deriveActor(u, { adminEmails: deps.env.adminEmails, isPlatformAdmin: adminIds.has(u.id), config: deps.config });
    if (authorize(viewer, 'student.read', { kind: 'student', userId: u.id, institute: who.institute, isStaff: who.role !== 'student' }) !== 'allow') continue;
    out.push({ user: u, who, chatId: chat.id });
  }
  return out.sort((x, y) => x.who.displayName.localeCompare(y.who.displayName) || x.user.email.localeCompare(y.user.email));
}

const mcqStanding = (items: ExamItemRow[], question: (i: ExamItemRow) => ExamQuestionRow) => {
  const mcq = items.filter((i) => question(i).kind === 'mcq');
  return { correct: mcq.filter((i) => i.answer_key !== null && i.answer_key === question(i).answer_key).length, answered: mcq.filter((i) => i.answered_at !== null).length, total: mcq.length };
};

/**
 * Whether a viewer may see marks and keys now: admins always, institute TAs once the exam is closed. While students
 * are still answering, the keys stay with the people who manage the exam.
 */
export const marksVisibleTo = (viewer: Actor, e: ExamRow) => authorize(viewer, 'exam.manage') === 'allow' || phaseOf(e) === 'closed';

export function sessionRows(deps: AppDeps, e: ExamRow, viewer: Actor): ExamSession[] {
  const repo = examsOf(deps);
  const marks = marksVisibleTo(viewer, e);
  const byId = new Map(repo.questionsOf(e.id).map((q) => [q.id, q]));
  const question = (i: ExamItemRow) => byId.get(i.question_id)!;
  const sessions = new Map(repo.sessionsOf(e.id).map((s) => [s.user_id, s]));
  const itemsBySession = new Map<number, ExamItemRow[]>();
  for (const i of repo.itemsOfExam(e.id)) { if (!itemsBySession.has(i.session_id)) itemsBySession.set(i.session_id, []); itemsBySession.get(i.session_id)!.push(i); }
  const clarifications = new Map<number, number>();
  const lastActivity = new Map<number, string>();
  for (const l of repo.logOfExam(e.id)) {
    if (l.kind === 'clarification') clarifications.set(l.session_id, (clarifications.get(l.session_id) ?? 0) + 1);
    lastActivity.set(l.session_id, l.created_at);
  }
  const away = new Map<number, number>();
  for (const c of repo.eventCountsOf(e.id)) if ((EXAM_AWAY_EVENTS as readonly string[]).includes(c.type)) away.set(c.user_id, (away.get(c.user_id) ?? 0) + c.n);
  return recipientsVisibleTo(deps, e, viewer).map(({ user, who, chatId }) => {
    const s = sessions.get(user.id) ?? null;
    const items = s ? itemsBySession.get(s.id) ?? [] : [];
    return {
      userId: user.id, email: user.email, name: who.displayName, institute: who.institute, staff: who.role !== 'student', chatId,
      started: s !== null, startedAt: s?.started_at ?? null, answered: items.filter((i) => i.answered_at !== null).length, total: s ? items.length : e.question_count,
      lastActivityAt: s ? lastActivity.get(s.id) ?? s.started_at : null, clarifications: s ? clarifications.get(s.id) ?? 0 : 0, awayEvents: away.get(user.id) ?? 0,
      mcq: { ...mcqStanding(items, question), ...(marks ? {} : { correct: null }) },
    };
  });
}

export function staffExamJson(deps: AppDeps, e: ExamRow, viewer: Actor, sessions = sessionRows(deps, e, viewer)): StaffExam {
  const manageable = authorize(viewer, 'exam.manage') === 'allow';
  const students = sessions.filter((s) => !s.staff);
  const course = deps.config.examAssistant;
  return {
    id: e.id, title: e.title, state: e.state, phase: phaseOf(e), opensAt: e.opens_at, closesAt: e.closes_at, questionCount: e.question_count,
    clarificationLimit: e.clarification_limit, clarificationRoutes: clarificationRoutesOf(e), audience: manageable ? parseAudience(e.audience_json) : null,
    assistantDefault: course ? `${routeId(course.route)}${course.effort ? ` · ${course.effort}` : ''}` : null,
    bank: bankSummary(examsOf(deps).questionsOf(e.id), e.question_count),
    counts: { recipients: students.length, started: students.filter((s) => s.started).length, completed: students.filter((s) => s.started && s.answered === s.total).length },
    createdAt: e.created_at, publishedAt: e.published_at, closedAt: e.closed_at,
  };
}

export const bankQuestionJson = (q: ExamQuestionRow): ExamBankQuestion => ({
  qid: q.qid, section: q.section, kind: q.kind, concept: q.concept, source: q.source, prompt: q.prompt, choices: choicesOf(q),
  answerKey: q.answer_key, fixedOrder: Boolean(q.fixed_order), answer: q.answer, rubric: q.rubric, explanation: q.explanation, points: formatMilliPoints(q.points_milli),
});

/**
 * Takes a student's paper away so they can start again with a new draw: the
 * answers and the problems' sessions go with it. Their exam chat stays and
 * says what happened.
 */
export function resetSession(deps: AppDeps, e: ExamRow, userId: number): boolean {
  const repo = examsOf(deps);
  const session = repo.sessionFor(e.id, userId);
  if (!session) return false;
  const hub = deps.threads.examChatFor(e.id, userId);
  inTransaction(deps, () => {
    repo.deleteSession(session.id);
    for (const id of deps.threads.examItemChatIds(e.id, userId)) deps.threads.delete(id);
    if (hub) { deps.messages.insertNote(hub.id, 'Course staff reset your attempt: your earlier answers no longer count, and you will get a new paper when you start again.'); deps.threads.touch(hub.id); }
  });
  deps.bus.emit(userId, { type: 'chats' });
  deps.bus.emit(userId, { type: 'exam', examId: e.id });
  if (hub) deps.bus.emit(userId, { type: 'thread', chatId: hub.id, visibility: 'private', institute: null });
  log.info('exam session reset', { id: e.id, userId });
  return true;
}

// ----------------------------------------------------------------- results

/**
 * Everything a grader needs, for the students the viewer may see: each paper in
 * the order it was listed, every answer with the bank choice it stands for, the
 * multiple-choice problems already marked, each problem's session (what the
 * student and the assistant said), and the bank with its keys and rubrics for
 * the short answers. `letter` is what the student saw and typed; `bankKey` is
 * what it means, and the only thing compared with the key.
 */
export function examResults(deps: AppDeps, e: ExamRow, viewer: Actor) {
  const repo = examsOf(deps);
  const questions = repo.questionsOf(e.id);
  const byId = new Map(questions.map((q) => [q.id, q]));
  const question = (i: ExamItemRow) => byId.get(i.question_id)!;
  const sessions = new Map(repo.sessionsOf(e.id).map((s) => [s.user_id, s]));
  const logs = repo.logOfExam(e.id);
  const events = repo.eventsOf(e.id);
  const students = recipientsVisibleTo(deps, e, viewer).map(({ user, who, chatId }) => {
    const session = sessions.get(user.id) ?? null;
    const items = session ? repo.itemsOf(session.id) : [];
    const positionQid = new Map(items.map((i) => [i.position, question(i).qid]));
    const mcq = mcqStanding(items, question);
    const mcqPointsMilli = items.reduce((n, i) => n + (question(i).kind === 'mcq' && i.answer_key !== null && i.answer_key === question(i).answer_key ? question(i).points_milli : 0), 0);
    const mine = session ? logs.filter((l) => l.session_id === session.id) : [];
    const myEvents = events.filter((ev) => ev.user_id === user.id);
    return {
      userId: user.id, email: user.email, name: who.displayName, studentNumber: user.student_number, institute: who.institute, staff: who.role !== 'student', chatId,
      started: session !== null, startedAt: session?.started_at ?? null, seed: session?.seed ?? null,
      summary: {
        questions: items.length, answered: items.filter((i) => i.answered_at !== null).length,
        mcqCorrect: mcq.correct, mcqAnswered: mcq.answered, mcqTotal: mcq.total, mcqPoints: formatMilliPoints(mcqPointsMilli),
        shortAnswered: items.filter((i) => question(i).kind === 'short' && i.answered_at !== null).length, shortTotal: items.filter((i) => question(i).kind === 'short').length,
        maxPoints: formatMilliPoints(items.reduce((n, i) => n + question(i).points_milli, 0)),
        clarifications: mine.filter((l) => l.kind === 'clarification').length,
        awayEvents: myEvents.filter((ev) => (EXAM_AWAY_EVENTS as readonly string[]).includes(ev.type)).length,
      },
      items: items.map((i) => {
        const q = question(i);
        const order = choiceOrderOf(i);
        const correct = q.kind === 'mcq' ? (i.answered_at === null ? false : i.answer_key === q.answer_key) : null;
        // The session after its opening message (the problem itself): answers, notes, and the talk with the assistant.
        const session = i.chat_id === null ? [] : deps.messages.listForChat(i.chat_id).slice(1).map((m) => ({ at: m.created_at, role: m.role, content: m.content }));
        return {
          position: i.position, qid: q.qid, kind: q.kind, section: q.section, points: formatMilliPoints(q.points_milli), chatId: i.chat_id,
          // The student's lettering of the choices: their letter, and the bank choice it stands for.
          lettering: order.map((bankKey, index) => ({ letter: String.fromCharCode(65 + index), bankKey })),
          keyLetter: q.answer_key ? letterFor(order, q.answer_key) : null,
          answer: i.answered_at === null ? null : { text: i.answer_text ?? '', letter: i.answer_choice, bankKey: i.answer_key, answeredAt: i.answered_at, revisions: i.revisions },
          correct, autoPoints: correct === null ? null : formatMilliPoints(correct ? q.points_milli : 0),
          asked: mine.filter((l) => l.kind === 'clarification' && l.position === i.position).length,
          session,
        };
      }),
      // Every answer as it came in, including the ones later replaced.
      history: mine.filter((l) => l.kind === 'answer' || l.kind === 'correction').map((l) => ({ at: l.created_at, kind: l.kind, qid: l.position === null ? null : positionQid.get(l.position) ?? null, text: l.answer_text ?? '', letter: l.answer_choice, bankKey: l.answer_key })),
      events: myEvents.map((ev) => ({ at: ev.created_at, type: ev.type })),
    };
  });
  return {
    exam: { id: e.id, title: e.title, state: e.state, phase: phaseOf(e), opensAt: e.opens_at, closesAt: e.closes_at, questionCount: e.question_count },
    generatedAt: new Date().toISOString(),
    note: 'Multiple-choice answers are graded here (correct, autoPoints). Short answers are not: grade them against the rubric in questions[]. bankKey is the bank choice a student\'s letter stood for on their own paper; compare bankKey with answerKey, never the letter.',
    questions: questions.map(bankQuestionJson),
    students,
  };
}

const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** A spreadsheet would run a cell that starts like a formula ("=1/2", "-3"): an answer, or a name a student chose. Those get a leading apostrophe; the JSON has the text untouched. */
const csvText = (v: unknown) => csvCell(typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

/** One row per student and problem, for a spreadsheet. The JSON is the record; this is a view of it. */
export function examResultsCsv(deps: AppDeps, e: ExamRow, viewer: Actor): string {
  const r = examResults(deps, e, viewer);
  const key = new Map(r.questions.map((q) => [q.qid, q.answerKey]));
  const rows: unknown[][] = [['email', 'name', 'student_number', 'institute', 'position', 'qid', 'kind', 'section', 'points', 'answer_letter', 'answer_bank_key', 'key', 'correct', 'auto_points', 'answer_text', 'answered_at', 'revisions', 'messages_to_assistant']];
  for (const s of r.students) {
    for (const i of s.items) {
      rows.push([s.email, s.name, s.studentNumber, s.institute, i.position, i.qid, i.kind, i.section, i.points, i.answer?.letter, i.answer?.bankKey, key.get(i.qid), i.correct === null ? '' : i.correct ? 1 : 0, i.autoPoints, i.answer?.text, i.answer?.answeredAt, i.answer?.revisions, i.asked]);
    }
  }
  return rows.map((row, r) => row.map((cell) => (r > 0 ? csvText(cell) : csvCell(cell))).join(',')).join('\n') + '\n';
}
