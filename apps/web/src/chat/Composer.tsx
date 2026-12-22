import { useRef } from 'react';
import { ComposerPrimitive, ThreadPrimitive } from '@assistant-ui/react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { ArrowUp, ChevronDown, Cpu, Gauge, Loader2, MapPin, MapPinCheck, MessageSquareText, Paperclip, Square, X } from 'lucide-react';
import clsx from 'clsx';
import { CHAT_UPLOAD_LIMITS, isDiscussion } from '@coursedock/contracts';
import { fmtSize } from '../announcements/format.ts';
import { api } from '../api/client.ts';
import { Menu } from '../ui/Menu.tsx';
import { BAND_COLOR, band, leftLabel, periodLabel, tightestAllowance, usd } from '../usage/format.ts';
import { RepositoryChip } from './RepositoryChip.tsx';
import { LOCATION_MESSAGES, fmtMetres } from './geolocation.ts';
import type { ChatStore } from './store.ts';

const HARNESS_LABEL: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude Code', kimi: 'Kimi Code' };

/**
 * An attendance check the student has not answered: the composer stays closed
 * until they share their location, and says what is recorded before they do.
 */
function LocationGate({ store, chatId }: { store: ChatStore; chatId: number }) {
  const state = store.locations[chatId];
  const known = state?.known;
  return (
    <div role="status" className={clsx('mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border px-4 py-3', state?.failure ? 'border-[var(--danger)] bg-[var(--danger-soft)]' : 'border-[var(--border)] bg-[var(--surface)]')}>
      <span className={clsx('shrink-0', known ? 'text-[var(--ok)]' : state?.failure ? 'text-[var(--danger)]' : 'text-[var(--accent)]')}>{known ? <MapPinCheck size={18} /> : <MapPin size={18} />}</span>
      <div className="min-w-0 flex-1 basis-60">
        <div className="text-[13.5px] font-medium">
          {known ? `Location ready${known.point.accuracyM !== null ? ` (within ${fmtMetres(known.point.accuracyM)})` : ''}. Send your reply to check in.`
            : state?.failure ? 'You can’t reply without sharing your location' : 'Attendance check: share your location to reply'}
        </div>
        <div className="mt-0.5 text-[12.5px] leading-snug text-[var(--text-2)]">
          {state?.failure && !known ? LOCATION_MESSAGES[state.failure] : 'Your location and IP address are recorded once, with your first reply, and shown to course staff only.'}
        </div>
      </div>
      {!known && (
        <button type="button" className="btn btn-primary btn-sm shrink-0" disabled={state?.pending} onClick={() => void store.shareLocation(chatId)}>
          {state?.pending ? <Loader2 size={14} className="spin" /> : <MapPin size={14} />} {state?.pending ? 'Waiting for your browser…' : state?.failure ? 'Try again' : 'Share location'}
        </button>
      )}
    </div>
  );
}

export function Composer({ store }: { store: ChatStore }) {
  const routes = store.me.routes;
  const route = routes.find((r) => r.id === store.routeId) ?? routes.find((r) => r.available) ?? routes[0];
  const thread = store.thread(store.currentId);
  const discussion = thread !== null && isDiscussion(thread.visibility);
  const locked = discussion && !thread.permissions.post;
  const repliesOnly = store.currentId !== null && store.repliesOnly(store.currentId);
  const attendance = Boolean(thread?.announcement?.attendance);
  const needsLocation = store.currentId !== null && store.locationRequired(store.currentId);
  const awaitingLocation = needsLocation && !store.locations[store.currentId!]?.known;
  // A discussion takes posts from anyone who can read it, and an announcement without AI takes replies for staff; neither needs AI access.
  const disabled = discussion ? locked : awaitingLocation || (!store.me.aiEnabled && !repliesOnly);
  const running = store.currentId !== null && Boolean(store.running[store.currentId]);
  const providers = [...new Set(routes.map((r) => r.providerLabel))];
  // Spending shows where a reply would cost the student, not in discussions or staff-reply threads.
  const showSpend = !discussion && !repliesOnly && store.me.aiEnabled;
  const spending = useQuery({ queryKey: ['usage', 'me'], queryFn: api.usageMe, enabled: showSpend });
  const tightest = route ? tightestAllowance(spending.data, route.provider) : null;
  // While this chat answers, the relay's figure is fresher than the last fetch.
  const live = running && store.quota?.chatId === store.currentId ? store.quota.remainingUsd ?? null : null;
  const left = tightest ? Math.min(tightest.remainingUsd, live ?? Infinity) : null;
  const tone = tightest && left !== null ? band(tightest.limitUsd, left) : 'ok';
  const group = thread?.group ?? null;
  const picker = useRef<HTMLInputElement>(null);
  const files = store.pendingFiles;
  // Files ride with the next message into that chat's workspace, where the AI TA reads them; the limits match the server's.
  const addFiles = (picked: FileList | null) => {
    const next = [...files];
    for (const f of Array.from(picked ?? [])) {
      if (f.size > CHAT_UPLOAD_LIMITS.fileBytes) { store.notify(`${f.name} is over ${fmtSize(CHAT_UPLOAD_LIMITS.fileBytes)}.`, 'error'); continue; }
      if (f.size === 0) { store.notify(`${f.name} is empty.`, 'error'); continue; }
      if (next.length >= CHAT_UPLOAD_LIMITS.files) { store.notify(`Attach at most ${CHAT_UPLOAD_LIMITS.files} files to a message.`, 'error'); break; }
      next.push(f);
    }
    store.setPendingFiles(next);
  };
  const canAttach = !disabled;
  const placeholder = locked ? 'This thread was locked by course staff.'
    : discussion ? (thread.visibility === 'institute' ? `Reply to ${thread.instituteLabel ?? 'your institute'}’s human TAs… (@ai to bring in the AI TA)` : 'Reply to the class… (@ai to bring in the AI TA)')
      : awaitingLocation ? 'Share your location to reply…'
        : disabled ? 'AI access is not enabled for your account yet.' : needsLocation ? 'Reply to check in…' : repliesOnly ? 'Reply to the course staff…' : group ? `Message the AI TA with ${group.name}…` : 'Message the AI TA…';
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-3 pt-1 sm:px-6">
      {needsLocation && <LocationGate store={store} chatId={store.currentId!} />}
      <ComposerPrimitive.Root className={clsx('card rounded-[22px] transition-shadow focus-within:shadow-[var(--shadow-md)]', disabled && 'opacity-70')}>
        <ComposerPrimitive.Input
          autoFocus
          submitMode="enter"
          minRows={1}
          maxRows={10}
          disabled={disabled}
          placeholder={placeholder}
          className="w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-[15px] leading-relaxed outline-none placeholder:text-[var(--muted)]"
        />
        {files.length > 0 && (
          <ul className="flex flex-wrap gap-1.5 px-3 pb-1">
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`} className="chip">
                <Paperclip size={12} /> <span className="max-w-[14rem] truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span>
                <button type="button" className="-mr-1 ml-0.5 rounded-full p-0.5 hover:bg-[var(--active)]" aria-label={`Remove ${f.name}`} disabled={running} onClick={() => store.setPendingFiles(files.filter((_, j) => j !== i))}><X size={12} /></button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-1.5 px-2.5 pb-2.5 pt-1">
          {canAttach && (
            <>
              <button type="button" className="icon-btn h-8 w-8" disabled={running || files.length >= CHAT_UPLOAD_LIMITS.files} onClick={() => picker.current?.click()} title={`Attach files (up to ${CHAT_UPLOAD_LIMITS.files}, ${fmtSize(CHAT_UPLOAD_LIMITS.fileBytes)} each); the AI TA reads them from the workspace`} aria-label="Attach files"><Paperclip size={15} /></button>
              <input ref={picker} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
            </>
          )}
          {repliesOnly && (attendance
            ? <span className="chip cursor-default" title="Course staff take attendance from the replies to this announcement"><MapPin size={13} /> Attendance check</span>
            : <span className="chip cursor-default" title="Course staff published this announcement without AI replies"><MessageSquareText size={13} /> Replies go to course staff</span>)}
          {route && !repliesOnly && (
            <Menu align="left" placement="top" fitLabels
              trigger={(open) => (
                <button type="button" className="chip" data-active={open ? 'true' : undefined} title="Model">
                  <Cpu size={13} /> <span className="truncate">{route.label}</span>
                  <span className="hidden text-[var(--muted)] sm:inline">· {HARNESS_LABEL[route.harness] ?? route.harness}</span>
                  <ChevronDown size={12} className="text-[var(--muted)]" />
                </button>
              )}
              items={providers.flatMap((p) => [
                { heading: p } as const,
                ...routes.filter((r) => r.providerLabel === p).map((r) => ({
                  label: r.label,
                  hint: !r.available ? 'not configured'
                    : tightestAllowance(spending.data, r.provider)?.remainingUsd === 0 ? 'used up'
                      : (HARNESS_LABEL[r.harness] ?? r.harness) + (r.id === route.id ? '  ✓' : ''),
                  disabled: !r.available,
                  onSelect: () => { store.setRouteId(r.id); store.setEffort(r.defaultEffort); },
                })),
              ])} />
          )}
          {route && !repliesOnly && route.efforts.length > 1 && (
            <Menu align="left" placement="top"
              trigger={(open) => (
                <button type="button" className="chip" data-active={open ? 'true' : undefined} title="Reasoning effort"><Gauge size={13} /> {store.effort} <ChevronDown size={12} className="text-[var(--muted)]" /></button>
              )}
              items={[{ heading: 'Reasoning effort' }, ...route.efforts.map((e) => ({ label: e, hint: e === store.effort ? '✓' : undefined, onSelect: () => store.setEffort(e) }))]} />
          )}
          {/* Repositories bind to private chats only; wait until the thread is known so a discussion or group chat never asks for one. */}
          {thread !== null && thread.visibility === 'private' && !repliesOnly && <RepositoryChip threadId={store.currentId} disabled={running} onNotice={(m, level) => store.notify(m, level ?? 'error')} />}
          <span className="flex-1" />
          <ThreadPrimitive.If running={false}>
            <ComposerPrimitive.Send className="btn btn-primary h-9 w-9 rounded-full p-0 disabled:opacity-40" aria-label="Send"><ArrowUp size={17} /></ComposerPrimitive.Send>
          </ThreadPrimitive.If>
          <ThreadPrimitive.If running>
            <ComposerPrimitive.Cancel className="btn btn-secondary h-9 w-9 rounded-full p-0" aria-label="Stop"><Square size={14} fill="currentColor" /></ComposerPrimitive.Cancel>
          </ThreadPrimitive.If>
        </div>
      </ComposerPrimitive.Root>
      <div className="mt-1.5 flex items-center justify-between gap-3 px-1 text-[11.5px] text-[var(--muted)]">
        <span className="hidden min-w-0 truncate sm:inline"><span className="kbd">Enter</span> to send · <span className="kbd">Shift</span>+<span className="kbd">Enter</span> for a new line{discussion && <> · mention <span className="kbd">@ai</span> to bring in the AI TA</>}</span>
        <span className="min-w-0 truncate sm:hidden">{discussion ? 'Mention @ai to bring in the AI TA.' : repliesOnly ? 'The AI TA won’t answer here.' : group ? 'Everyone in the group sees this chat.' : 'The AI TA can make mistakes.'}</span>
        {showSpend && spending.data && (
          <Link to="/usage" className="shrink-0 hover:underline" title={`${tightest ? `${periodLabel(tightest)}. ` : ''}See your AI spending.`} style={tone === 'ok' ? undefined : { color: BAND_COLOR[tone] }}>
            {tightest ? leftLabel(tightest, left!) : `${usd(spending.data.spentUsd)} spent this month`}
          </Link>
        )}
      </div>
    </div>
  );
}
