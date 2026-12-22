import type { ExamQuestionKind } from '@coursedock/contracts';

/**
 * The question bank file (docs/exams.md, "The bank file"): the instructors'
 * master copy in Markdown, with answers, rubrics and explanations. It is
 * parsed once, at import, into `exam_questions`; nothing downstream reads the
 * Markdown again. The file itself is never committed to this repository.
 *
 *   ## Part 1 — Linear models (12 questions)                a section
 *   ### Q01 · MCQ                                           a question: its id and kind
 *   *Source — Homework 1, part (a)*                         optional; also written `**Source.** Homework 1, part (a)`
 *   **Concept.** Least squares                              optional
 *   **Question.** Which matrix must be invertible ...       the stem; an MCQ's choices follow as `A. ...` lines
 *   **Answer.** B. **Rubric.** 2 points for B, otherwise 0.
 *   **Explanation.** The normal equations are ...
 *
 * The parser is strict on purpose. A question that is silently dropped, a stem
 * cut short or a key read off the wrong word would surface as a wrong mark, so
 * anything it is not sure of is a problem to fix in the file, never a guess.
 */
export type BankChoice = { key: string; text: string };
export type BankQuestion = {
  qid: string;
  /** The digits of the id (Q02 -> 2): what a student may type instead of the id as written. */
  number: number;
  section: string;
  kind: ExamQuestionKind;
  concept: string;
  source: string;
  prompt: string;
  choices: BankChoice[];
  /** MCQ only: the keyed choice. */
  answerKey: string | null;
  /** MCQ only: the choices keep the bank's order on every paper ("· fixed order" in the heading). */
  fixedOrder: boolean;
  answer: string;
  rubric: string;
  explanation: string;
  pointsMilli: number;
};

export class BankError extends Error {
  constructor(public problems: string[]) { super(problems.join('\n')); }
}

const HEADING3 = /^###(?!#)\s*(.*?)\s*$/;
const HEADING2 = /^##(?!#)\s*(.*?)\s*$/;
const QUESTION = /^(Q\s*0*(\d+))\s*(?:[·•|:\-–—]\s*)?(.*)$/i;
const FENCE = /^\s*(```|~~~)/;
// A field label is `**Name.**` exactly, capitalised, at the start of a line; the rubric may also follow the answer on its
// line. Bold words in running text ("give a short **explanation**") are not labels.
// The source is written either as a label like the others or as an italic line of its own ("*Source — HW1 Part 0(a)*").
const FIELD = /(^|\n)[ \t]*\*\*(Source|Concept|Question|Answer|Rubric|Explanation)\.\*\*|\*\*(Rubric)\.\*\*/g;
const SOURCE = /^[ \t]*\*\s*Source\s*[—–:-]\s*(.+?)\s*\*[ \t]*$/im;
const CHOICE = /^([A-H])[.)]\s+(.*\S)\s*$/;
const DECLARED = /\s*\(\s*(\d+)\s+questions?\s*\)\s*$/i;
const FIXED_ORDER = /fixed[\s-]*order|no[\s-]*shuffle|do(?:\s+not|n['’]t)\s+shuffle/i;
/** A choice that points at other choices by position or letter means something else once the choices are shuffled. */
const REFERS_TO_CHOICES = [
  /\b(?:all|none|any|both|neither|either|each|two|three)\s+of\s+(?:the\s+(?:above|below|others?|preceding|following|previous)|these|them)\b/i,
  // The lead word in either case, the letters as choices are lettered: "Both A and B", "options A or C".
  /\b(?:[Bb]oth|[Ee]ither|[Nn]either|[Oo]ptions?|[Cc]hoices?|[Aa]nswers?)\s+\(?[A-H]\)?\s*(?:,|and|or|nor|&)\s*\(?[A-H]\)?(?![A-Za-z])/,
  /^\s*\(?[A-H]\)?(?:\s*(?:,|and|or|&)\s*\(?[A-H]\)?)+\s*\.?\s*$/,
];

const kindOf = (label: string): ExamQuestionKind | null => {
  const l = label.toLowerCase();
  if (/\bmcq\b|multiple[\s-]*choice/.test(l)) return 'mcq';
  if (/short|free|open/.test(l)) return 'short';
  return null;
};

/** "Each question is worth **2 points**" in the preamble sets every question's points; 2 is the course's default. */
function defaultPointsMilli(preamble: string): number {
  const m = /worth\s+\**\s*(\d+(?:\.\d{1,3})?)\s*\**\s+\**points?/i.exec(preamble);
  return m ? Math.round(Number(m[1]) * 1000) : 2000;
}

/**
 * Parses the bank. Throws `BankError` listing every problem at once (a missing
 * answer, a key that names no choice, a duplicate id, a heading it cannot
 * read, a section that holds fewer questions than it says): a bank that does
 * not parse cleanly is never imported in part.
 */
export function parseBank(markdown: string, opts: { pointsMilli?: number } = {}): BankQuestion[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const problems: string[] = [];
  const blocks: Array<{ qid: string; number: number; label: string; section: string; body: string[]; line: number }> = [];
  const sections: Array<{ name: string; declared: number | null; line: number }> = [];
  const preamble: string[] = [];
  let section = '';
  let current: (typeof blocks)[number] | null = null;
  let fenced = false;
  lines.forEach((line, i) => {
    // A heading-looking line inside a code block is the block's text.
    if (FENCE.test(line)) fenced = !fenced;
    const h3 = fenced ? null : HEADING3.exec(line);
    if (h3) {
      const q = QUESTION.exec(h3[1]!);
      if (!q) {
        problems.push(`line ${i + 1}: "${line.trim().slice(0, 60)}" is not a question heading. Write "### Q07 · MCQ" or "### Q07 · Short answer".`);
        current = null;
        return;
      }
      current = { qid: `Q${q[1]!.replace(/^Q\s*/i, '')}`, number: Number(q[2]), label: q[3] ?? '', section, body: [], line: i + 1 };
      blocks.push(current);
      return;
    }
    const h2 = fenced ? null : HEADING2.exec(line);
    if (h2) {
      const title = h2[1]!;
      if (/^Q\s*\d+\b/i.test(title)) problems.push(`line ${i + 1}: "${line.trim().slice(0, 60)}" looks like a question but has two # signs; a question heading takes three.`);
      // "(13 questions)" is a note for the instructors, not part of the section's name; it is checked against what was found.
      const declared = DECLARED.exec(title);
      section = title.replace(DECLARED, '').trim();
      sections.push({ name: section, declared: declared ? Number(declared[1]) : null, line: i + 1 });
      current = null;
      return;
    }
    if (current) current.body.push(line); else if (!blocks.length) preamble.push(line);
  });

  const pointsMilli = opts.pointsMilli ?? defaultPointsMilli(preamble.join('\n'));
  const seenIds = new Set<string>();
  const seenNumbers = new Set<number>();
  const questions: BankQuestion[] = [];
  for (const b of blocks) {
    const where = `${b.qid} (line ${b.line})`;
    const kind = kindOf(b.label);
    if (!kind) { problems.push(`${where}: the heading must say "MCQ" or "Short answer", not "${b.label}".`); continue; }
    if (seenIds.has(b.qid.toUpperCase()) || seenNumbers.has(b.number)) { problems.push(`${where}: this question id is used twice.`); continue; }
    seenIds.add(b.qid.toUpperCase());
    seenNumbers.add(b.number);

    // The source line is the instructors' note wherever it stands; it is taken out so it never rides along inside a field.
    let text = b.body.join('\n');
    const sourceLine = SOURCE.exec(text)?.[1] ?? '';
    text = text.replace(SOURCE, '');
    const fields: Record<string, string> = {};
    const marks = [...text.matchAll(FIELD)];
    let repeated = false;
    marks.forEach((m, i) => {
      const name = (m[2] ?? m[3])!.toLowerCase();
      if (name in fields) { repeated = true; return; }
      fields[name] = text.slice(m.index! + m[0].length, marks[i + 1]?.index ?? text.length).trim();
    });
    if (repeated) { problems.push(`${where}: a field label (**Question.**, **Answer.**, ...) appears twice.`); continue; }

    const question = fields.question ?? '';
    if (!question) { problems.push(`${where}: no **Question.** text.`); continue; }
    const answer = fields.answer ?? '';
    if (!answer) { problems.push(`${where}: no **Answer.** text.`); continue; }

    let prompt = question;
    const choices: BankChoice[] = [];
    let answerKey: string | null = null;
    const fixedOrder = kind === 'mcq' && FIXED_ORDER.test(b.label);
    if (kind === 'mcq') {
      const qLines = question.split('\n');
      const first = qLines.findIndex((l) => CHOICE.test(l));
      if (first < 0) { problems.push(`${where}: an MCQ needs its choices as lines "A. ...", "B. ...".`); continue; }
      prompt = qLines.slice(0, first).join('\n').trim();
      for (const l of qLines.slice(first)) {
        const c = CHOICE.exec(l);
        if (c) choices.push({ key: c[1]!, text: c[2]!.trim() });
        else if (l.trim() && choices.length) choices[choices.length - 1]!.text += `\n${l.trimEnd()}`;
      }
      const expected = choices.map((_, i) => String.fromCharCode(65 + i)).join('');
      if (choices.length < 2 || choices.map((c) => c.key).join('') !== expected) { problems.push(`${where}: choices must be lettered A, B, C, ... in order (found ${choices.map((c) => c.key).join(', ') || 'none'}).`); continue; }
      // One letter, alone or followed by punctuation and the choice's text. "A or C" is not a key.
      const key = /^\(?([A-H])\)?(?:[.):][\s\S]*)?$/.exec(answer.trim())?.[1] ?? null;
      if (!key || !choices.some((c) => c.key === key)) { problems.push(`${where}: the answer must be the letter of one choice (${expected.split('').join(', ')}), found "${answer.slice(0, 40)}".`); continue; }
      answerKey = key;
      if (!prompt) { problems.push(`${where}: the question has choices but no stem.`); continue; }
      const pointing = fixedOrder ? undefined : choices.find((c) => REFERS_TO_CHOICES.some((re) => re.test(c.text)));
      if (pointing) { problems.push(`${where}: choice ${pointing.key} ("${pointing.text.slice(0, 50)}") refers to other choices by position or letter, which shuffling would break. Reword it, or add "· fixed order" to the heading to keep this question's choices in the bank's order.`); continue; }
    }
    questions.push({
      qid: b.qid, number: b.number, section: b.section, kind, concept: fields.concept ?? '', source: fields.source || sourceLine, prompt, choices, answerKey, fixedOrder,
      answer, rubric: fields.rubric ?? '', explanation: fields.explanation ?? '', pointsMilli,
    });
  }
  for (const s of sections) {
    if (s.declared === null) continue;
    const found = blocks.filter((b) => b.section === s.name).length;
    if (found !== s.declared) problems.push(`line ${s.line}: the section "${s.name}" says ${s.declared} questions but ${found} were found under it.`);
  }
  if (!blocks.length) problems.push('No question found: each one starts with a heading like "### Q01 · MCQ".');
  if (problems.length) throw new BankError(problems);
  return questions;
}
