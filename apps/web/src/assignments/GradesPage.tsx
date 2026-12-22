import { useEffect } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MessageSquare } from 'lucide-react';
import { api } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { DownloadGradeButton, GradeView, RegradeBox } from './GradeView.tsx';
import { fmtTime } from './status.ts';

/** Every released grade in one place, with its JSON download and regrade request: closed assignments leave the sidebar for Archived. */
export function GradesPage() {
  const { me } = useMe();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['assignments'], queryFn: api.assignments });
  useEffect(() => {
    const onEvent = () => { void qc.invalidateQueries({ queryKey: ['assignments'] }); };
    window.addEventListener('d8:assignment', onEvent);
    return () => window.removeEventListener('d8:assignment', onEvent);
  }, [qc]);
  const graded = (q.data?.assignments ?? []).filter((a) => a.grade).sort((x, y) => y.grade!.releasedAt.localeCompare(x.grade!.releasedAt));
  return (
    <Page title="Grades" width="max-w-3xl">
      {q.isPending ? <div className="text-[13px] text-[var(--muted)]"><Loader2 size={12} className="spin mr-1 inline" /> Loading…</div>
        : graded.length === 0 ? <Section title="No grades yet" description="A grade appears here once the course staff release it." />
        : graded.map((a) => (
          <Section key={a.id} title={a.title} description={`Released ${fmtTime(a.grade!.releasedAt)}`}
            actions={<div className="flex flex-wrap gap-2"><DownloadGradeButton a={a} email={me.email} /><Link to={`/chat/${a.rootChatId}`} className="btn btn-ghost btn-sm"><MessageSquare size={13} /> Assignment chat</Link></div>}>
            <div className="-mt-2"><GradeView grade={a.grade!} /></div>
            <RegradeBox key={`${a.regrade?.request?.updatedAt ?? ''}`} a={a} />
          </Section>
        ))}
    </Page>
  );
}
