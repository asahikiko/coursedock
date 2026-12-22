/**
 * Create a draft exam from a question bank file, or check that a bank parses
 * (docs/exams.md, skills/run-exam). The bank holds the answers: keep the file
 * off the repository and run this where the file is, against the database the
 * service uses.
 *
 *   tsx src/tools/import-exam.ts <bank.md> --check [--count 20]
 *   tsx src/tools/import-exam.ts <bank.md> --title "Final exam" --opens 2030-05-10T14:00:00+08:00 --closes 2030-05-10T16:00:00+08:00
 *        [--count 20] [--institutes demo | --emails a@example.edu,b@example.edu] [--assistant-messages 100] [--routes primary:gpt-6-sol]
 *
 * Without --count a paper is the whole bank: every student gets every problem, in their own order.
 * A base problem set kept on the server lives in DATA_DIR/exam-banks/; give its path as <bank.md>.
 *
 * The exam is created as a draft: no student sees anything until an admin
 * publishes it from the Exams page.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ExamInputSchema, type ExamBankSummary } from '@coursedock/contracts';
import { loadEnv } from '../env.ts';
import { loadCourseConfig } from '../config/load.ts';
import { openDatabase } from '../db/index.ts';
import { BankError, parseBank } from '../exams/bank.ts';
import { ExamError, bankSummary, createExam } from '../exams/service.ts';

/** The bank in a few lines: what it holds and what every paper of `count` questions would hold. */
export function describeBank(summary: ExamBankSummary, count: number): string[] {
  return [
    `${summary.questions} questions: ${summary.mcq} multiple choice, ${summary.short} short answer`,
    ...summary.sections.filter((s) => s.section).map((s) => `  ${s.section}: ${s.mcq} multiple choice, ${s.short} short answer`),
    `every paper of ${count}: ${summary.composition.map((c) => `${c.count} ${c.kind === 'mcq' ? 'MCQ' : 'short'}${c.section ? ` from "${c.section}"` : ''}`).join(', ')} (${summary.paperPoints} points)`,
  ];
}

function main() {
  for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
  const [file, ...rest] = process.argv.slice(2);
  const flag = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] ?? '' : null);
  const usage = () => {
    console.error('usage: import-exam <bank.md> --check [--count n]\n       import-exam <bank.md> --title <title> --opens <ISO time> --closes <ISO time> [--count n] [--institutes a,b | --emails x@y,z@w] [--assistant-messages 100] [--routes provider:model,...]');
    process.exit(2);
  };
  if (!file) usage();
  const markdown = fs.readFileSync(file!, 'utf8');
  let bank;
  try {
    bank = parseBank(markdown);
  } catch (err) {
    if (!(err instanceof BankError)) throw err;
    console.error(`the bank has ${err.problems.length} problem(s):`);
    for (const p of err.problems) console.error(`  ${p}`);
    process.exit(1);
  }
  const count = flag('--count') !== null ? Number(flag('--count')) : bank.length;
  const summary = bankSummary(bank.map((q) => ({ section: q.section, kind: q.kind, points_milli: q.pointsMilli })), count);
  for (const line of describeBank(summary, count)) console.log(line);
  console.log(`keys: ${bank.filter((q) => q.kind === 'mcq').map((q) => `${q.qid}=${q.answerKey}`).join(' ')}`);
  if (rest.includes('--check')) return;

  const list = (v: string | null) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const institutes = list(flag('--institutes'));
  const emails = list(flag('--emails'));
  const input = ExamInputSchema.safeParse({
    title: flag('--title') ?? '', bank: markdown, questionCount: count, opensAt: flag('--opens') ?? '', closesAt: flag('--closes') ?? '',
    audience: emails.length ? { type: 'users', emails } : institutes.length ? { type: 'institutes', institutes } : { type: 'everyone' },
    ...(flag('--assistant-messages') !== null ? { clarificationLimit: Number(flag('--assistant-messages')) } : {}),
    clarificationRoutes: list(flag('--routes')),
  });
  if (!input.success) {
    for (const issue of input.error.issues) console.error(`${issue.path.join('.') || 'input'}: ${issue.message}`);
    usage();
    return;
  }
  const env = loadEnv();
  const db = openDatabase(env.dataDir);
  console.log(`database: ${path.join(env.dataDir, 'tabot.db')}`);
  try {
    const exam = createExam({ db, env, config: loadCourseConfig(env.configDir) }, null, input.data);
    console.log(`created draft exam ${exam.id} "${exam.title}": opens ${exam.opens_at}, closes ${exam.closes_at}, audience ${exam.audience_json}`);
    console.log('nothing is visible to students yet: publish it from the Exams page (/staff/exams).');
  } catch (err) {
    if (!(err instanceof ExamError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
