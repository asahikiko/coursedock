import { EXAM_LIMITS, type ExamQuestionKind } from '@coursedock/contracts';
import { letterAt } from './paper.ts';

/**
 * What a message in an exam means, and everything the server says there.
 *
 * Each problem of a paper has its own session, so a message is always about
 * the problem it was sent in. There it is one of two things: an answer
 * (`Answer: …`, which the server records itself) or anything else, which is
 * the student talking to the exam assistant. A message that might be both is
 * neither: it is refused with a note, never guessed into an answer.
 *
 * None of these texts says whether an answer is right.
 */
export type ProblemMessage =
  | { kind: 'answer'; text: string }
  /** `Correction: Q17, Answer: …`, the form of the exam instructions: an answer that names its problem. */
  | { kind: 'correction'; number: number; text: string }
  | { kind: 'ask'; text: string }
  | { kind: 'empty' }
  | { kind: 'several' };

const COLON = '[:：]';
const START = /^\s*start(?:\s+(?:the\s+)?exam)?\s*[.!]?\s*$/i;
const ANSWER = new RegExp(`^answer\\s*${COLON}\\s*([\\s\\S]*)$`, 'i');
const CLARIFICATION = new RegExp(`^clarif(?:ication|y)\\s*${COLON}\\s*([\\s\\S]*)$`, 'i');
// "Correction: Q17, Answer: B" names a problem; "Correction: B" in a problem's own session needs no name. "Answer" is
// dropped from the text only with its colon, so "Correction: Answer depends on the rank" keeps its first word.
const CORRECTION_NAMED = new RegExp(`^correction\\s*${COLON}\\s*(?:question\\s*|Q\\s*)#?\\s*0*(\\d{1,4})\\s*[,，;；.:：)]?\\s*(?:answer\\s*${COLON}\\s*)?([\\s\\S]*)$`, 'i');
const CORRECTION = new RegExp(`^correction\\s*${COLON}\\s*(?:answer\\s*${COLON}\\s*)?([\\s\\S]*)$`, 'i');
/** A command on a later line: "Is it B?\nAnswer: B" could be a question or an answer, and "Answer: C\nAnswer: D" two answers. */
const LATER_COMMAND = new RegExp(`\\n\\s*(?:answer|correction)\\s*${COLON}`, 'i');

export const isStart = (content: string) => START.test(content);

export function parseProblemMessage(content: string): ProblemMessage {
  const text = content.trim();
  if (LATER_COMMAND.test(text)) return { kind: 'several' };
  const named = CORRECTION_NAMED.exec(text);
  if (named) { const body = named[2]!.trim(); return body ? { kind: 'correction', number: Number(named[1]), text: body } : { kind: 'empty' }; }
  const answer = ANSWER.exec(text) ?? CORRECTION.exec(text);
  if (answer) { const body = answer[1]!.trim(); return body ? { kind: 'answer', text: body } : { kind: 'empty' }; }
  // The exam instructions' "Clarification: …" is the same as writing to the assistant without it.
  const asked = CLARIFICATION.exec(text)?.[1]?.trim();
  return { kind: 'ask', text: asked || text };
}

/**
 * The letter of a multiple-choice answer, or null when the text is not
 * unmistakably one letter of the problem's range: "B", "b", "(B)", "B.",
 * "option B", or the letter followed by punctuation and the choice's text
 * ("B. The initial iterate"). A sentence that merely begins with a letter
 * ("A warm start changes ...") is not an answer.
 */
export function parseChoice(text: string, choices: number): string | null {
  const t = text.trim();
  const bare = /^(?:(?:option|choice)\s+)?[(\[]?\s*([A-Za-z])\s*[)\]]?\s*[.:]?$/i.exec(t);
  const withText = bare ? null : /^[(\[]?([A-Za-z])[)\]]?[.:)]\s+(\S[\s\S]*)$/.exec(t);
  const m = bare ?? withText;
  if (!m) return null;
  // "A) and C)", "B, or D": the text after the letter names another choice, so this is not one answer.
  if (withText && /(?:\band\b|\bor\b|[&,/+])\s*[(\[]?[A-H][)\]]?(?=[\s).,;:!?]|$)/.test(withText[2]!)) return null;
  const letter = m[1]!.toUpperCase();
  const index = letter.charCodeAt(0) - 65;
  return index >= 0 && index < choices ? letter : null;
}

// ------------------------------------------------------------------ texts

export const KIND_LABEL: Record<ExamQuestionKind, string> = { mcq: 'Multiple choice', short: 'Short answer' };

export const formatPoints = (milli: number) => { const s = (milli / 1000).toFixed(3).replace(/\.?0+$/, ''); return `${s} point${milli === 1000 ? '' : 's'}`; };

/** Times in an exam chat are written once and read by everyone, so they name their zone; the course runs on Hong Kong time. */
export function formatExamTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} (Hong Kong time)`;
}

/** The first message of every recipient's exam chat. Times are left to the card above it, which follows later changes. */
export function openingMessage(e: { title: string; questionCount: number; clarificationLimit: number }): string {
  return [
    `# ${e.title}`,
    'This is your exam. Read this before you start.',
    [
      `- **Problems.** ${e.questionCount} problems, listed on this page once you start, in an order drawn for you. Some are multiple choice, some need a short written answer; the choices of a multiple-choice problem are lettered differently for every student.`,
      '- **One session per problem.** Open a problem to see it. Work on the problems in any order and come back to any of them until the exam closes.',
      '- **Answering.** Record your answer in the problem\'s session, with its answer box or a message that starts with `Answer:`. Answering again replaces your answer. Every answer is saved the moment you send it; there is nothing to submit at the end.',
      e.clarificationLimit > 0
        ? `- **The assistant.** Anything else you write in a problem's session goes to the exam assistant. It can explain what the problem means and the general background behind it. It will not solve the problem, comment on the choices, or say whether an answer is right. You may send it up to ${e.clarificationLimit} messages over the whole exam.`
        : '- **The assistant.** There is no assistant in this exam; ask an invigilator if something is unclear.',
      '- **Time.** The card above shows when the exam opens and closes. The closing time is the same for everyone, whenever they start.',
      '- **Closed book.** No notes, slides, websites, other tabs, other chats or other people. Leaving this page or switching tabs is recorded, and so is everything written here.',
      '- **Grading.** Nothing here tells you whether an answer is right. Grading happens after the exam.',
    ].join('\n'),
  ].join('\n\n');
}

export type ShownQuestion = {
  qid: string;
  kind: ExamQuestionKind;
  prompt: string;
  pointsMilli: number;
  /** Choice texts in the order this student sees them. */
  choices: string[];
};

/** One problem as a student sees it: its id, its kind and points, the stem, and the choices under their own letters. It opens the problem's session. */
export function problemMarkdown(q: ShownQuestion): string {
  const lines = [`### ${q.qid} · ${KIND_LABEL[q.kind]} · ${formatPoints(q.pointsMilli)}`, q.prompt];
  if (q.kind === 'mcq') lines.push(q.choices.map((c, i) => `- **${letterAt(i)}.** ${c}`).join('\n'));
  return lines.join('\n\n');
}

export const notOpenYet = (opensAt: string) => `The exam has not opened yet. It opens at ${formatExamTime(opensAt)}.`;
export const CLOSED = 'The exam is closed. The answers you sent while it was open are recorded; nothing can be added or changed now.';
export const HUB_NOTE = 'Nothing is recorded from this chat. Each problem has its own session: open one from the list on this page, and answer or ask there.';
export const startedMessage = (total: number, mcq: number, short: number, points: string, closesAt: string) =>
  `Your paper is ready: **${total} problems** (${mcq} multiple choice, ${short} short answer), ${points} in all, listed on this page. The exam closes at ${formatExamTime(closesAt)}. Good luck.`;

export const recorded = (qid: string, choice: string | null, replaced: boolean) =>
  `${replaced ? 'Replaced your answer' : 'Recorded your answer'} to **${qid}**${choice ? `: **${choice}**` : ''}. You can change it until the exam closes.`;

export const choiceReminder = (qid: string, choices: number) =>
  `**${qid}** is multiple choice: an answer is one letter from ${letterAt(0)} to ${letterAt(choices - 1)}. **Nothing was recorded.**`;

export const emptyReminder = (qid: string) => `That message had nothing after the colon, so **nothing was recorded** for **${qid}**.`;

export const severalReminder = (qid: string) =>
  `That message mixed an \`Answer:\` line with other lines, so **nothing was recorded** and nothing was sent to the assistant. To record an answer to **${qid}**, send it on its own, starting with \`Answer:\`.`;

export const otherProblem = (named: number, qid: string) =>
  `This is the session of **${qid}**; **nothing was recorded**. To change your answer to Q${named}, open that problem and answer it there.`;

export const tooLong = (what: 'answer' | 'message') =>
  `That ${what} is longer than ${what === 'answer' ? EXAM_LIMITS.answerChars : EXAM_LIMITS.clarificationChars} characters and was not ${what === 'answer' ? 'recorded' : 'sent'}. Shorten it and send it again.`;
