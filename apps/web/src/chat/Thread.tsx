import { ThreadPrimitive } from '@assistant-ui/react';
import { ArrowDown, Loader2 } from 'lucide-react';
import { AssistantMessage, UserMessage } from './Messages.tsx';
import { Composer } from './Composer.tsx';
import { BrandMark } from '../ui/BrandMark.tsx';
import type { ChatStore } from './store.ts';
import type { ReactNode } from 'react';

const SUGGESTIONS = [
  'Explain the bias–variance trade-off with a small simulation in Python.',
  'Load a CSV I describe and show me summary statistics and a plot.',
  'Walk me through gradient descent step by step for linear regression.',
  'Review my approach to this week’s problem set without giving the answer.',
];

export function Thread({ store, onSuggestion, header }: { store: ChatStore; onSuggestion: (text: string) => void; header?: ReactNode }) {
  const loading = store.currentId !== null && store.loading[store.currentId];
  return (
    <ThreadPrimitive.Root className="flex h-full min-h-0 flex-col">
      <ThreadPrimitive.Viewport className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto pb-4 pt-2">
        {loading ? (
          <div className="grid h-full place-items-center text-[var(--muted)]"><Loader2 className="spin" size={20} /></div>
        ) : (
          <>
            <ThreadPrimitive.Empty>
              <div className="fade-up mx-auto flex max-w-2xl flex-col items-center px-6 pt-[12vh] text-center">
                <BrandMark size={64} animate />
                <h1 className="mt-5 font-[family-name:var(--font-display)] text-[26px] font-semibold tracking-tight">How can I help with CourseDock today?</h1>
                <p className="mt-2 text-[15px] text-[var(--text-2)]">Ask about the material, debug code, or work through a dataset. Files the TA creates stay in this chat's workspace.</p>
                <div className="mt-7 grid w-full gap-2 sm:grid-cols-2">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} type="button" onClick={() => onSuggestion(s)} disabled={!store.me.aiEnabled}
                      className="card px-3.5 py-3 text-left text-[13.5px] leading-snug text-[var(--text-2)] transition hover:border-[var(--border-strong)] hover:text-[var(--text)] disabled:opacity-50">{s}</button>
                  ))}
                </div>
              </div>
            </ThreadPrimitive.Empty>
            {header}
            <ThreadPrimitive.Messages>
              {({ message }) => (message.role === 'user' ? <UserMessage message={message} /> : message.role === 'assistant' ? <AssistantMessage message={message} threadId={store.currentId} /> : null)}
            </ThreadPrimitive.Messages>
          </>
        )}
        <ThreadPrimitive.ScrollToBottom className="btn btn-secondary sticky bottom-3 left-1/2 mx-auto flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full p-0 shadow-[var(--shadow-md)] disabled:hidden" aria-label="Scroll to newest"><ArrowDown size={16} /></ThreadPrimitive.ScrollToBottom>
      </ThreadPrimitive.Viewport>
      <Composer store={store} />
    </ThreadPrimitive.Root>
  );
}
