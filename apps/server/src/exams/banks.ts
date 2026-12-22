import fs from 'node:fs';
import path from 'node:path';
import { EXAM_LIMITS, type ExamBankFile } from '@coursedock/contracts';
import { BankError, parseBank } from './bank.ts';

/**
 * Base problem sets: bank files kept on the server, in `DATA_DIR/exam-banks/`,
 * from which exams are created. They hold the answers, so they live with the
 * course's data (never in the repository), in a folder only the service's
 * account reads. An exam copies the bank it is created from into the
 * database; the file stays as the base for the next exam, a trial or a rerun.
 */
export const banksDir = (dataDir: string) => path.join(dataDir, 'exam-banks');

/** The file a name stands for, or null when the name is not a plain bank file name (no folders, no dot files). */
function bankPath(dataDir: string, name: string): string | null {
  if (!EXAM_LIMITS.bankName.test(name) || name !== path.basename(name)) return null;
  const dir = banksDir(dataDir);
  const file = path.resolve(dir, name);
  return file.startsWith(dir + path.sep) ? file : null;
}

/** The Markdown of one base problem set, or null when there is no such file. */
export function readBank(dataDir: string, name: string): string | null {
  const file = bankPath(dataDir, name);
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > EXAM_LIMITS.bankChars * 4) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Every base problem set on this server with how it parses, newest first. One that does not parse is listed with its problems. */
export function listBanks(dataDir: string): ExamBankFile[] {
  let names: string[];
  try { names = fs.readdirSync(banksDir(dataDir)); } catch { return []; }
  const out: ExamBankFile[] = [];
  for (const name of names) {
    const file = bankPath(dataDir, name);
    if (!file) continue;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    const entry: ExamBankFile = { name, bytes: st.size, modifiedAt: st.mtime.toISOString(), questions: 0, mcq: 0, short: 0, problems: [] };
    const markdown = readBank(dataDir, name);
    if (markdown === null) entry.problems = ['The file is too large or cannot be read.'];
    else {
      try {
        const bank = parseBank(markdown);
        entry.questions = bank.length;
        entry.mcq = bank.filter((q) => q.kind === 'mcq').length;
        entry.short = bank.length - entry.mcq;
      } catch (err) {
        if (!(err instanceof BankError)) throw err;
        entry.problems = err.problems;
      }
    }
    out.push(entry);
  }
  return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.name.localeCompare(b.name));
}

/** Keeps a problem set on the server under a name, replacing one of that name. Readable by the service's account only. */
export function saveBank(dataDir: string, name: string, markdown: string): boolean {
  const file = bankPath(dataDir, name);
  if (!file) return false;
  fs.mkdirSync(banksDir(dataDir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, markdown, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return true;
}
