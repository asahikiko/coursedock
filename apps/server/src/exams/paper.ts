import crypto from 'node:crypto';
import type { ExamQuestionKind } from '@coursedock/contracts';

/**
 * Drawing one student's paper: which questions, in which order, and how the
 * choices of each multiple-choice question are lettered for them.
 *
 * Fairness comes from the composition, which is the same for everyone: the
 * bank is cut into strata (section × kind) and each stratum contributes a
 * fixed number of questions, decided by `composition` from the bank and the
 * paper size alone. Chance decides only which questions of a stratum a student
 * gets, the order of the paper, and the lettering.
 *
 * Everything random is drawn from a generator seeded per student. The seed is
 * stored with the session so a draw can be reproduced, but the stored paper
 * (`exam_items`) is the record that grading reads.
 */
export type DrawQuestion = { id: number; section: string; kind: ExamQuestionKind; choiceKeys: string[]; /** Keep the bank's order of choices ("None of the above" must stay last). */ fixedOrder?: boolean };
export type PaperItem = { questionId: number; choiceOrder: string[] };
export type Stratum = { section: string; kind: ExamQuestionKind; size: number; count: number };

/** A small deterministic generator (mulberry32) seeded from a string; shuffling needs repeatability, not secrecy. */
export function seededRandom(seed: string): () => number {
  let a = crypto.createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates on a copy. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * How many questions each stratum gives to a paper of `count`: proportional to
 * its share of the bank, by largest remainder. Ties go to the larger stratum,
 * then to the one that comes first in the bank, so the result depends on
 * nothing but the bank and `count` and every student's paper has the same mix.
 */
export function composition(questions: ReadonlyArray<Pick<DrawQuestion, 'section' | 'kind'>>, count: number): Stratum[] {
  const strata: Stratum[] = [];
  for (const q of questions) {
    const s = strata.find((x) => x.section === q.section && x.kind === q.kind);
    if (s) s.size++; else strata.push({ section: q.section, kind: q.kind, size: 1, count: 0 });
  }
  const total = questions.length;
  const want = Math.min(Math.max(0, Math.floor(count)), total);
  if (!total) return strata;
  const shares = strata.map((s, order) => {
    // Integer arithmetic, so equal remainders compare equal and the tie rule below decides.
    s.count = Math.floor((want * s.size) / total);
    return { s, order, remainder: want * s.size - s.count * total };
  });
  let left = want - strata.reduce((n, s) => n + s.count, 0);
  shares.sort((x, y) => y.remainder - x.remainder || y.s.size - x.s.size || x.order - y.order);
  for (const { s } of shares) {
    if (left <= 0) break;
    if (s.count < s.size) { s.count++; left--; }
  }
  return strata;
}

/** One student's paper for the given seed: the stratum quotas filled at random, then the whole paper shuffled. */
export function drawPaper(questions: readonly DrawQuestion[], count: number, seed: string): PaperItem[] {
  const random = seededRandom(seed);
  const picked: DrawQuestion[] = [];
  for (const s of composition(questions, count)) {
    const pool = questions.filter((q) => q.section === s.section && q.kind === s.kind);
    picked.push(...shuffled(pool, random).slice(0, s.count));
  }
  return shuffled(picked, random).map((q) => ({ questionId: q.id, choiceOrder: q.kind !== 'mcq' ? [] : q.fixedOrder ? q.choiceKeys.slice() : shuffled(q.choiceKeys, random) }));
}

export const newSeed = () => crypto.randomBytes(16).toString('hex');

/** The letter a student sees for the choice at `index` of their ordering. */
export const letterAt = (index: number) => String.fromCharCode(65 + index);

/** The bank choice a student's letter stands for on their paper, or null when the letter is not one of theirs. */
export function bankKeyFor(choiceOrder: readonly string[], letter: string): string | null {
  const index = letter.toUpperCase().charCodeAt(0) - 65;
  return index >= 0 && index < choiceOrder.length ? choiceOrder[index]! : null;
}

/** The letter a student's paper gives to a bank choice, or null when the choice is not on it. */
export function letterFor(choiceOrder: readonly string[], bankKey: string): string | null {
  const index = choiceOrder.indexOf(bankKey);
  return index < 0 ? null : letterAt(index);
}
