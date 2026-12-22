import { useState } from 'react';
import { MessageCircleQuestion } from 'lucide-react';
import type { PendingQuestion } from './store.ts';

/** The agent asked the student something (Codex requestUserInput); block the turn until answered. */
export function QuestionDialog({ q, onAnswer }: { q: PendingQuestion; onAnswer: (answers: Record<string, string[]>) => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-black/40 p-4">
      <div className="card fade-up w-full max-w-md p-6">
        <div className="flex items-center gap-2 text-base font-semibold"><MessageCircleQuestion size={18} className="text-[var(--accent)]" /> The AI TA has a question</div>
        {q.questions.map((question) => (
          <div key={question.id} className="mt-5">
            {question.header && <div className="menu-label px-0">{question.header}</div>}
            <div className="text-[14px]">{question.question}</div>
            {question.options?.length ? (
              <div className="mt-2 flex flex-col gap-1.5">
                {question.options.map((o) => (
                  <label key={o.label} className="flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-[13.5px] has-[:checked]:border-[var(--accent)] has-[:checked]:bg-[var(--accent-soft)]">
                    <input type="radio" name={question.id} className="mt-1" checked={answers[question.id] === o.label} onChange={() => setAnswers((a) => ({ ...a, [question.id]: o.label }))} />
                    <span>{o.label}{o.description && <span className="block text-[12px] text-[var(--muted)]">{o.description}</span>}</span>
                  </label>
                ))}
              </div>
            ) : null}
            {(question.allowFreeText || !question.options?.length) && (
              <input type={question.secret ? 'password' : 'text'} placeholder="Type an answer" value={answers[question.id] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [question.id]: e.target.value }))} className="input mt-2" />
            )}
          </div>
        ))}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn btn-primary" onClick={() => onAnswer(Object.fromEntries(q.questions.map((question) => [question.id, [answers[question.id] ?? '']])))}>Send answer</button>
        </div>
      </div>
    </div>
  );
}
