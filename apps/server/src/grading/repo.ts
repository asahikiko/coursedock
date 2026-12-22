import type { Db } from '../db/index.ts';

/** One row of `assignment_scores`: a student's score on an assignment, replaced on every upload. */
export type ScoreRow = {
  id: number;
  assignment_id: number;
  user_id: number;
  /** The submission the grader looked at; null when they scored a student who never submitted. */
  submission_id: number | null;
  score_milli: number;
  feedback: string | null;
  /** JSON: [{ questionId, scoreMilli, feedback }]. */
  questions_json: string;
  graded_by: number | null;
  api_key_id: number | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

/** One row of `assignment_grade_releases`: students of `institute` (or everyone, `*`) may see their scores. */
export type ReleaseRow = { assignment_id: number; institute: string; released_by: number | null; released_at: string };

/** The release that lets a student of `institute` see their grade, if any. */
export const releaseFor = (releases: ReleaseRow[], institute: string | null) =>
  releases.find((r) => r.institute === '*') ?? (institute ? releases.find((r) => r.institute === institute) : undefined) ?? null;

/** One row of `assignment_regrade_requests`. */
export type RegradeRow = {
  id: number; assignment_id: number; user_id: number; body: string; status: 'open' | 'resolved'; response: string | null;
  resolved_by: number | null; resolved_at: string | null; created_at: string; updated_at: string;
};

export type QuestionScore = { questionId: string; scoreMilli: number | null; feedback: string };

export function parseQuestionScores(json: string): QuestionScore[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map((q) => ({ questionId: String(q.questionId), scoreMilli: typeof q.scoreMilli === 'number' ? q.scoreMilli : null, feedback: String(q.feedback ?? '') })) : [];
  } catch { return []; }
}

export function scoresRepo(db: Db) {
  const upsert = db.prepare(
    `INSERT INTO assignment_scores (assignment_id, user_id, submission_id, score_milli, feedback, questions_json, graded_by, api_key_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(assignment_id, user_id) DO UPDATE SET
       submission_id = excluded.submission_id, score_milli = excluded.score_milli, feedback = excluded.feedback, questions_json = excluded.questions_json,
       graded_by = excluded.graded_by, api_key_id = excluded.api_key_id, revision = assignment_scores.revision + 1, updated_at = excluded.updated_at`,
  );
  const get = db.prepare('SELECT * FROM assignment_scores WHERE assignment_id = ? AND user_id = ?');
  const listFor = db.prepare('SELECT * FROM assignment_scores WHERE assignment_id = ? ORDER BY user_id');
  const releasesOf = db.prepare('SELECT * FROM assignment_grade_releases WHERE assignment_id = ? ORDER BY released_at, institute');
  const release = db.prepare(
    `INSERT INTO assignment_grade_releases (assignment_id, institute, released_by, released_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(assignment_id, institute) DO NOTHING`,
  );
  const withdraw = db.prepare('DELETE FROM assignment_grade_releases WHERE assignment_id = ? AND institute = ?');
  const windowsOf = db.prepare('SELECT institute, due_at FROM assignment_regrade_windows WHERE assignment_id = ?');
  const setWindow = db.prepare(
    `INSERT INTO assignment_regrade_windows (assignment_id, institute, due_at, set_by, set_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(assignment_id, institute) DO UPDATE SET due_at = excluded.due_at, set_by = excluded.set_by, set_at = excluded.set_at`,
  );
  const clearWindow = db.prepare('DELETE FROM assignment_regrade_windows WHERE assignment_id = ? AND institute = ?');
  const regradeOf = db.prepare('SELECT * FROM assignment_regrade_requests WHERE assignment_id = ? AND user_id = ?');
  const regradeById = db.prepare('SELECT * FROM assignment_regrade_requests WHERE id = ?');
  const regradesOf = db.prepare('SELECT * FROM assignment_regrade_requests WHERE assignment_id = ? ORDER BY created_at, id');
  const putRegrade = db.prepare(
    `INSERT INTO assignment_regrade_requests (assignment_id, user_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(assignment_id, user_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at WHERE status = 'open'`,
  );
  const deleteRegrade = db.prepare("DELETE FROM assignment_regrade_requests WHERE assignment_id = ? AND user_id = ? AND status = 'open'");
  const resolveRegrade = db.prepare('UPDATE assignment_regrade_requests SET status = ?, response = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?');
  return {
    upsert: (s: { assignmentId: number; userId: number; submissionId: number | null; scoreMilli: number; feedback: string | null; questions: QuestionScore[]; gradedBy: number | null; apiKeyId: number | null }) => {
      const now = new Date().toISOString();
      upsert.run(s.assignmentId, s.userId, s.submissionId, s.scoreMilli, s.feedback, JSON.stringify(s.questions), s.gradedBy, s.apiKeyId, now, now);
      return get.get(s.assignmentId, s.userId) as ScoreRow;
    },
    get: (assignmentId: number, userId: number) => (get.get(assignmentId, userId) as ScoreRow | undefined) ?? null,
    listFor: (assignmentId: number) => listFor.all(assignmentId) as ScoreRow[],
    /** Scores by student id, for the recipients table. */
    byUser: (assignmentId: number) => new Map((listFor.all(assignmentId) as ScoreRow[]).map((r) => [r.user_id, r])),
    releasesOf: (assignmentId: number) => releasesOf.all(assignmentId) as ReleaseRow[],
    /** Idempotent: releasing again keeps the first release time. */
    release: (assignmentId: number, institute: string, by: number) => release.run(assignmentId, institute, by, new Date().toISOString()).changes > 0,
    withdraw: (assignmentId: number, institute: string) => withdraw.run(assignmentId, institute).changes > 0,
    /** Regrade deadlines by release (institute code or `*`). */
    regradeWindows: (assignmentId: number) => new Map((windowsOf.all(assignmentId) as Array<{ institute: string; due_at: string }>).map((w) => [w.institute, w.due_at])),
    setRegradeWindow: (assignmentId: number, institute: string, dueAt: string | null, by: number) => {
      if (dueAt === null) clearWindow.run(assignmentId, institute);
      else setWindow.run(assignmentId, institute, dueAt, by, new Date().toISOString());
    },
    regradeOf: (assignmentId: number, userId: number) => (regradeOf.get(assignmentId, userId) as RegradeRow | undefined) ?? null,
    regradeById: (id: number) => (regradeById.get(id) as RegradeRow | undefined) ?? null,
    regradesOf: (assignmentId: number) => regradesOf.all(assignmentId) as RegradeRow[],
    /** Writes or rewrites the student's open request; a resolved one is left alone. */
    putRegrade: (assignmentId: number, userId: number, body: string) => { const now = new Date().toISOString(); putRegrade.run(assignmentId, userId, body, now, now); return regradeOf.get(assignmentId, userId) as RegradeRow; },
    deleteRegrade: (assignmentId: number, userId: number) => deleteRegrade.run(assignmentId, userId).changes > 0,
    resolveRegrade: (id: number, resolved: boolean, response: string, by: number) => {
      const now = new Date().toISOString();
      resolveRegrade.run(resolved ? 'resolved' : 'open', response || null, resolved ? by : null, resolved ? now : null, now, id);
      return regradeById.get(id) as RegradeRow;
    },
  };
}
