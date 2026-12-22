import { createContext, useContext } from 'react';
import { Navigate, Outlet } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api, type MeResponse } from '../api/client.ts';
import { ChatProvider } from '../chat/context.tsx';
import { useVersionWatch } from '../ui/version.ts';

const MeContext = createContext<MeResponse | null>(null);
export const useMe = () => {
  const v = useContext(MeContext);
  if (!v) throw new Error('useMe outside RequireAuth');
  return v;
};

export function RequireAuth() {
  useVersionWatch();
  const q = useQuery({ queryKey: ['me'], queryFn: api.me, retry: false });
  if (q.isPending) return <div className="grid h-full place-items-center text-[var(--muted)]"><Loader2 className="spin" size={22} /></div>;
  if (q.isError) return <Navigate to="/login" replace />;
  return (
    <MeContext.Provider value={q.data}>
      <ChatProvider>
        <Outlet />
      </ChatProvider>
    </MeContext.Provider>
  );
}
