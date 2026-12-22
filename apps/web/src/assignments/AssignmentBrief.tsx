import { Markdown } from '../chat/Markdown.tsx';

/**
 * One question as the brief shows it. API questions carry `maxPoints` already
 * formatted; editor drafts carry the raw input — both are strings, so points
 * show whenever they parse above zero.
 */
export type BriefQuestion = { key: string | number; title: string; prompt: string; maxPoints: string; bonus?: boolean };

/**
 * The student-facing body of an assignment: instructions, then the numbered
 * questions. The assignment card, the staff detail page and the editor's
 * preview all render this one component, so a preview cannot drift from what
 * students see.
 */
export function AssignmentBrief({ instructions, questions }: { instructions: string; questions: BriefQuestion[] }) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--bg)] p-3.5">
      <Markdown text={instructions} className="text-[14px]" />
      {questions.length > 0 && (
        <ol className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
          {questions.map((qn, i) => (
            <li key={qn.key} className="text-[14px]">
              <div className="font-medium">{i + 1}. {qn.title}{Number(qn.maxPoints) > 0 && <span className="ml-1.5 text-[12px] font-normal text-[var(--muted)]">{qn.maxPoints} pts</span>}{qn.bonus && <span className="badge badge-ok ml-1.5 align-middle">bonus</span>}</div>
              {qn.prompt && <Markdown text={qn.prompt} className="mt-0.5 text-[13.5px] text-[var(--text-2)]" />}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Editor drafts as the brief will show them: an untitled question still gets a line, and blank points mean none. */
export function briefQuestionsFromDrafts(drafts: { title: string; prompt: string; maxPoints: string; bonus: boolean }[]): BriefQuestion[] {
  return drafts.map((q, i) => ({ key: i, title: q.title.trim() || 'Untitled question', prompt: q.prompt, maxPoints: q.maxPoints.trim() || '0', bonus: q.bonus }));
}

/** "110 points + 10 bonus", "110 points", or null when an assignment has no points. */
export function pointsLabel(maxPoints: string, bonusPoints: string): string | null {
  const max = Number(maxPoints) || 0;
  const bonus = Number(bonusPoints) || 0;
  if (!max && !bonus) return null;
  return `${maxPoints} points${bonus ? ` + ${bonusPoints} bonus` : ''}`;
}
