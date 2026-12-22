import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { useMe } from '../auth/RequireAuth.tsx';
import { useToast } from '../ui/Toast.tsx';
import { useChatStore, type ChatStore } from './store.ts';
import { useChatRuntime } from './runtime.ts';

const ChatContext = createContext<ChatStore | null>(null);
export const useChat = () => {
  const s = useContext(ChatContext);
  if (!s) throw new Error('useChat outside ChatProvider');
  return s;
};

/** One store and one assistant-ui runtime for the whole signed-in app, so the sidebar and pages share state. */
export function ChatProvider({ children }: { children: ReactNode }) {
  const me = useMe();
  const { notify } = useToast();
  const store = useChatStore(me, notify);
  const navigateTo = useNavigate();
  const navigate = useCallback((id: number | null) => navigateTo(id === null ? '/' : `/chat/${id}`), [navigateTo]);
  const runtime = useChatRuntime(store, navigate);
  return (
    <ChatContext.Provider value={store}>
      <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>
    </ChatContext.Provider>
  );
}
