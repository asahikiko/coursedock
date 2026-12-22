import { Bot, CalendarClock, MapPin, MapPinCheck, Megaphone, Paperclip, Pin } from 'lucide-react';
import clsx from 'clsx';
import type { Announcement, ThreadSummary } from '@coursedock/contracts';
import { deadlineLabel, fmtDate, fmtDateTime, fmtSize } from '../announcements/format.ts';

/**
 * The header of an announcement chat: who published it and when, the deadline,
 * the reply mode and the files. The body itself is the chat's opening message.
 */
export function AnnouncementCard({ thread, announcement }: { thread: ThreadSummary; announcement: Announcement | null }) {
  const marker = thread.announcement!;
  const due = (announcement?.deadline ?? marker.deadline) ? deadlineLabel(announcement?.deadline ?? marker.deadline!) : null;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-1 pt-3 sm:px-6">
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 shadow-[var(--shadow-sm)]">
        <div className="flex items-center gap-2 text-[12px] font-medium uppercase tracking-[0.06em] text-[var(--accent)]">
          <Megaphone size={14} /> Course announcement
        </div>
        <h2 className="mt-1.5 font-[family-name:var(--font-display)] text-[20px] font-semibold leading-snug tracking-tight">{announcement?.title ?? thread.title}</h2>
        <div className="mt-1 text-[13px] text-[var(--muted)]">
          {announcement ? <>Published by {announcement.author.displayName} · {fmtDate(announcement.createdAt)}{announcement.editedAt && <span title={fmtDateTime(announcement.editedAt)}> · edited {fmtDate(announcement.editedAt)}</span>} · to {announcement.audienceLabel}</> : 'This announcement was withdrawn by course staff. Your replies are kept.'}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {due && (
            <span className={clsx('badge gap-1', due.tone === 'danger' ? 'badge-danger' : due.tone === 'warn' ? 'badge-warn' : 'badge-ok')}><CalendarClock size={12} /> {due.text}</span>
          )}
          {marker.pinnedByStaff && <span className="badge badge-muted gap-1"><Pin size={11} /> Pinned by staff</span>}
          {marker.attendance ? (
            announcement?.attendance?.checkedInAt
              ? <span className="badge badge-ok gap-1" title="Your location and IP address were recorded with your first reply"><MapPinCheck size={12} /> Checked in {fmtDateTime(announcement.attendance.checkedInAt)}</span>
              : <span className="badge badge-muted gap-1" title="Course staff take attendance from the replies; a student’s first reply records their location and IP address"><MapPin size={12} /> Attendance check</span>
          ) : (
            <span className="badge badge-muted gap-1" title={marker.aiEnabled ? 'Your replies get an answer from the AI TA' : 'Your replies are saved for course staff; the AI TA does not answer here'}>
              <Bot size={12} /> {marker.aiEnabled ? 'AI TA replies' : 'Replies go to course staff'}
            </span>
          )}
        </div>
        {announcement && announcement.attachments.length > 0 && (
          <ul className="mt-3 flex flex-wrap gap-1.5">
            {announcement.attachments.map((f) => (
              <li key={f.id}>
                <a href={f.url} download={f.name} className="chip hover:text-[var(--accent)]" title={`Download ${f.name}`}>
                  <Paperclip size={12} /> <span className="truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
