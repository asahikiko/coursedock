import type { ExamInput, ExamQuestionKind, ExamState } from '@coursedock/contracts';
import type { Db } from '../db/index.ts';
import type { BankChoice, BankQuestion } from './bank.ts';
import type { PaperItem } from './paper.ts';

export type ExamRow = {
  id: number;
  created_by: number | null;
  title: string;
  state: ExamState;
  opens_at: string;
  closes_at: string;
  question_count: number;
  audience_json: string;
  clarification_limit: number;
  clarification_routes_json: string;
  published_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ExamQuestionRow = {
  id: number;
  exam_id: number;
  qid: string;
  number: number;
  section: string;
  kind: ExamQuestionKind;
  concept: string;
  source: string;
  prompt: string;
  choices_json: string;
  answer_key: string | null;
  fixed_order: number;
  answer: string;
  rubric: string;
  explanation: string;
  points_milli: number;
  sort_order: number;
};

export type ExamSessionRow = { id: number; exam_id: number; user_id: number; chat_id: number | null; seed: string; started_at: string };

export type ExamItemRow = {
  session_id: number;
  position: number;
  question_id: number;
  choice_order_json: string;
  /** The chat that is this problem's session. */
  chat_id: number | null;
  answer_text: string | null;
  answer_choice: string | null;
  answer_key: string | null;
  answered_at: string | null;
  revisions: number;
};

export type ExamLogRow = {
  id: number; session_id: number; kind: string; position: number | null; answer_text: string | null; answer_choice: string | null; answer_key: string | null;
  user_message_id: number | null; assistant_message_id: number | null; created_at: string;
};

export type ExamEventRow = { id: number; exam_id: number; user_id: number; type: string; created_at: string };

/** An exam's settings as stored: the paper size is a number by now (an input may leave it to the bank's size). */
export type ExamSettings = Omit<ExamInput, 'questionCount'> & { questionCount: number };

const now = () => new Date().toISOString();

const parseList = <T>(json: string | null): T[] => { try { const v = JSON.parse(json ?? '[]'); return Array.isArray(v) ? (v as T[]) : []; } catch { return []; } };
export const choicesOf = (q: Pick<ExamQuestionRow, 'choices_json'>) => parseList<BankChoice>(q.choices_json);
export const choiceOrderOf = (i: Pick<ExamItemRow, 'choice_order_json'>) => parseList<string>(i.choice_order_json);
export const clarificationRoutesOf = (e: Pick<ExamRow, 'clarification_routes_json'>) => parseList<string>(e.clarification_routes_json);

export function examsRepo(db: Db) {
  const insert = db.prepare(
    `INSERT INTO exams (created_by, title, state, opens_at, closes_at, question_count, audience_json, clarification_limit, clarification_routes_json, created_at, updated_at)
     VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE exams SET title = ?, opens_at = ?, closes_at = ?, question_count = ?, audience_json = ?, clarification_limit = ?, clarification_routes_json = ?, updated_at = ? WHERE id = ?`,
  );
  const get = db.prepare(`SELECT * FROM exams WHERE id = ?`);
  const list = db.prepare(`SELECT * FROM exams ORDER BY id DESC`);
  const listPublished = db.prepare(`SELECT * FROM exams WHERE state = 'published' ORDER BY id`);
  // published_at is the first publication: reopening a closed exam does not move it.
  const setState = db.prepare(`UPDATE exams SET state = ?, published_at = COALESCE(published_at, ?), closed_at = ?, updated_at = ? WHERE id = ?`);
  const setWindow = db.prepare(`UPDATE exams SET opens_at = ?, closes_at = ?, updated_at = ? WHERE id = ?`);
  const del = db.prepare(`DELETE FROM exams WHERE id = ?`);
  const deleteItemChats = db.prepare(`DELETE FROM chats WHERE exam_id = ? AND exam_item IS NOT NULL`);
  const clearChats = db.prepare(`UPDATE chats SET exam_id = NULL WHERE exam_id = ?`);

  const insertQuestion = db.prepare(
    `INSERT INTO exam_questions (exam_id, qid, number, section, kind, concept, source, prompt, choices_json, answer_key, fixed_order, answer, rubric, explanation, points_milli, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteQuestions = db.prepare(`DELETE FROM exam_questions WHERE exam_id = ?`);
  const questions = db.prepare(`SELECT * FROM exam_questions WHERE exam_id = ? ORDER BY sort_order`);
  const question = db.prepare(`SELECT * FROM exam_questions WHERE id = ?`);

  const insertSession = db.prepare(`INSERT INTO exam_sessions (exam_id, user_id, chat_id, seed, started_at) VALUES (?, ?, ?, ?, ?)`);
  const session = db.prepare(`SELECT * FROM exam_sessions WHERE exam_id = ? AND user_id = ?`);
  const sessions = db.prepare(`SELECT * FROM exam_sessions WHERE exam_id = ?`);
  const countSessions = db.prepare(`SELECT COUNT(*) AS n FROM exam_sessions WHERE exam_id = ?`);
  const deleteSession = db.prepare(`DELETE FROM exam_sessions WHERE id = ?`);
  const deleteSessions = db.prepare(`DELETE FROM exam_sessions WHERE exam_id = ?`);

  const insertItem = db.prepare(`INSERT INTO exam_items (session_id, position, question_id, choice_order_json) VALUES (?, ?, ?, ?)`);
  const items = db.prepare(`SELECT * FROM exam_items WHERE session_id = ? ORDER BY position`);
  const itemsOfExam = db.prepare(`SELECT i.* FROM exam_items i JOIN exam_sessions s ON s.id = i.session_id WHERE s.exam_id = ? ORDER BY i.session_id, i.position`);
  const item = db.prepare(`SELECT * FROM exam_items WHERE session_id = ? AND position = ?`);
  const setItemChat = db.prepare(`UPDATE exam_items SET chat_id = ? WHERE session_id = ? AND position = ?`);
  const answer = db.prepare(
    `UPDATE exam_items SET answer_text = ?, answer_choice = ?, answer_key = ?, revisions = CASE WHEN answered_at IS NULL THEN 0 ELSE revisions + 1 END, answered_at = ?
      WHERE session_id = ? AND position = ?`,
  );

  const insertLog = db.prepare(
    `INSERT INTO exam_log (session_id, kind, position, answer_text, answer_choice, answer_key, user_message_id, assistant_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const log = db.prepare(`SELECT * FROM exam_log WHERE session_id = ? ORDER BY id`);
  const logOfExam = db.prepare(`SELECT l.* FROM exam_log l JOIN exam_sessions s ON s.id = l.session_id WHERE s.exam_id = ? ORDER BY l.id`);
  const countLog = db.prepare(`SELECT COUNT(*) AS n FROM exam_log WHERE session_id = ? AND kind = ?`);
  const relabelLog = db.prepare(`UPDATE exam_log SET kind = ? WHERE session_id = ? AND assistant_message_id = ?`);
  const clarificationsOn = db.prepare(`SELECT * FROM exam_log WHERE session_id = ? AND kind = 'clarification' AND position = ? ORDER BY id DESC LIMIT ?`);

  const insertEvent = db.prepare(`INSERT INTO exam_events (exam_id, user_id, type, created_at) VALUES (?, ?, ?, ?)`);
  const countEvents = db.prepare(`SELECT COUNT(*) AS n FROM exam_events WHERE exam_id = ? AND user_id = ?`);
  // The types are EXAM_AWAY_EVENTS of the contracts.
  const countAway = db.prepare(`SELECT COUNT(*) AS n FROM exam_events WHERE exam_id = ? AND user_id = ? AND type IN ('hidden', 'blur', 'leave')`);
  const events = db.prepare(`SELECT * FROM exam_events WHERE exam_id = ? ORDER BY id`);
  const eventCounts = db.prepare(`SELECT user_id, type, COUNT(*) AS n FROM exam_events WHERE exam_id = ? GROUP BY user_id, type`);

  const insertBank = (examId: number, bank: BankQuestion[]) => {
    bank.forEach((q, i) => insertQuestion.run(examId, q.qid, q.number, q.section, q.kind, q.concept, q.source, q.prompt, JSON.stringify(q.choices), q.answerKey, q.fixedOrder ? 1 : 0, q.answer, q.rubric, q.explanation, q.pointsMilli, i));
  };

  return {
    get: (id: number) => (get.get(id) as ExamRow | undefined) ?? null,
    listAll: () => list.all() as ExamRow[],
    listPublished: () => listPublished.all() as ExamRow[],
    /** A draft with its bank. The caller holds the transaction. */
    create: (createdBy: number | null, input: ExamSettings, bank: BankQuestion[]) => {
      const at = now();
      const id = Number(insert.run(createdBy, input.title, input.opensAt, input.closesAt, input.questionCount, JSON.stringify(input.audience), input.clarificationLimit, JSON.stringify(input.clarificationRoutes), at, at).lastInsertRowid);
      insertBank(id, bank);
      return id;
    },
    update: (id: number, input: ExamSettings) =>
      update.run(input.title, input.opensAt, input.closesAt, input.questionCount, JSON.stringify(input.audience), input.clarificationLimit, JSON.stringify(input.clarificationRoutes), now(), id),
    /** Swaps the bank. Only while nobody has a paper drawn from it: the caller checks. */
    replaceBank: (id: number, bank: BankQuestion[]) => { deleteQuestions.run(id); insertBank(id, bank); },
    setState: (id: number, state: ExamState) => setState.run(state, state === 'published' ? now() : null, state === 'closed' ? now() : null, now(), id),
    setWindow: (id: number, opensAt: string, closesAt: string) => setWindow.run(opensAt, closesAt, now(), id),
    /** Removes the exam and everything under it, the problem sessions included; each recipient's own exam chat stays as an ordinary chat. */
    delete: (id: number) => { deleteSessions.run(id); deleteItemChats.run(id); clearChats.run(id); del.run(id); },
    questionsOf: (examId: number) => questions.all(examId) as ExamQuestionRow[],
    question: (id: number) => (question.get(id) as ExamQuestionRow | undefined) ?? null,

    sessionFor: (examId: number, userId: number) => (session.get(examId, userId) as ExamSessionRow | undefined) ?? null,
    sessionsOf: (examId: number) => sessions.all(examId) as ExamSessionRow[],
    sessionCount: (examId: number) => (countSessions.get(examId) as { n: number }).n,
    /** A session with its paper. The caller holds the transaction. */
    startSession: (examId: number, userId: number, chatId: number, seed: string, paper: PaperItem[]) => {
      const id = Number(insertSession.run(examId, userId, chatId, seed, now()).lastInsertRowid);
      paper.forEach((item, i) => insertItem.run(id, i + 1, item.questionId, JSON.stringify(item.choiceOrder)));
      return id;
    },
    deleteSession: (id: number) => deleteSession.run(id),
    itemsOf: (sessionId: number) => items.all(sessionId) as ExamItemRow[],
    itemsOfExam: (examId: number) => itemsOfExam.all(examId) as ExamItemRow[],
    itemAt: (sessionId: number, position: number) => (item.get(sessionId, position) as ExamItemRow | undefined) ?? null,
    setItemChat: (sessionId: number, position: number, chatId: number) => setItemChat.run(chatId, sessionId, position),
    /** Records (or replaces) the answer to one item. `key` is the bank choice the student's letter stands for. */
    recordAnswer: (sessionId: number, position: number, a: { text: string; choice: string | null; key: string | null }) => {
      const at = now();
      answer.run(a.text, a.choice, a.key, at, sessionId, position);
      return at;
    },
    log: (sessionId: number, entry: { kind: string; position?: number | null; text?: string | null; choice?: string | null; key?: string | null; userMessageId?: number | null; assistantMessageId?: number | null }) =>
      Number(insertLog.run(sessionId, entry.kind, entry.position ?? null, entry.text ?? null, entry.choice ?? null, entry.key ?? null, entry.userMessageId ?? null, entry.assistantMessageId ?? null, now()).lastInsertRowid),
    logOf: (sessionId: number) => log.all(sessionId) as ExamLogRow[],
    logOfExam: (examId: number) => logOfExam.all(examId) as ExamLogRow[],
    countLog: (sessionId: number, kind: string) => (countLog.get(sessionId, kind) as { n: number }).n,
    /** Renames the entry a reply belongs to (a clarification that got no answer stops counting as one). */
    relabelLog: (sessionId: number, assistantMessageId: number, kind: string) => relabelLog.run(kind, sessionId, assistantMessageId),
    /** The latest exchanges with the assistant about one problem, oldest first. */
    clarificationsOn: (sessionId: number, position: number, limit: number) => (clarificationsOn.all(sessionId, position, limit) as ExamLogRow[]).reverse(),

    recordEvent: (examId: number, userId: number, type: string) => insertEvent.run(examId, userId, type, now()),
    eventCount: (examId: number, userId: number) => (countEvents.get(examId, userId) as { n: number }).n,
    /** How often one student's exam page reported being left (hidden, unfocused, navigated away from). */
    awayCount: (examId: number, userId: number) => (countAway.get(examId, userId) as { n: number }).n,
    eventsOf: (examId: number) => events.all(examId) as ExamEventRow[],
    eventCountsOf: (examId: number) => eventCounts.all(examId) as Array<{ user_id: number; type: string; n: number }>,
  };
}

export type ExamsRepo = ReturnType<typeof examsRepo>;

const repos = new WeakMap<Db, ExamsRepo>();
/** The exams repository for a database, prepared once. Exams are not part of `AppDeps`: everything that needs them asks here. */
export function examsOf(deps: { db: Db }): ExamsRepo {
  let repo = repos.get(deps.db);
  if (!repo) repos.set(deps.db, (repo = examsRepo(deps.db)));
  return repo;
}
