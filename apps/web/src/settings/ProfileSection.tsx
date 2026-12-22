import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Camera, Loader2, Trash2 } from 'lucide-react';
import { AVATAR_MAX_UPLOAD_BYTES, type Profile, type ProfilePatch } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

type Form = { nickname: string; legalName: string; studentNumber: string; department: string; entranceYear: string; role: string; emailNotifications: boolean };
const toForm = (p: Profile): Form => ({ nickname: p.nickname ?? '', legalName: p.legalName ?? '', studentNumber: p.studentNumber ?? '', department: p.department ?? '', entranceYear: p.entranceYear ?? '', role: p.role ?? '', emailNotifications: p.emailNotifications });

function Field({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return (
    <label className="block text-[13px] font-medium">
      {label}
      <div className="mt-1 font-normal">{children}</div>
      {note && <p className="mt-1 text-[12px] font-normal text-[var(--muted)]">{note}</p>}
    </label>
  );
}

function PhotoCard({ profile }: { profile: Profile }) {
  const { me } = useMe();
  const qc = useQueryClient();
  const { notify } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['profile'] }); void qc.invalidateQueries({ queryKey: ['me'] }); void qc.invalidateQueries({ queryKey: ['classmates'] }); };
  const upload = useMutation({
    mutationFn: (file: File) => api.uploadAvatar(file),
    onSuccess: () => { notify('Photo updated.', 'success'); refresh(); },
    onError: (e) => { setPreview(null); notify(e instanceof ApiError ? e.message : 'Could not upload the photo.', 'error'); },
  });
  const remove = useMutation({
    mutationFn: api.removeAvatar,
    onSuccess: () => { setPreview(null); notify('Photo removed.', 'info'); refresh(); },
    onError: () => notify('Could not remove the photo.', 'error'),
  });
  const busy = upload.isPending || remove.isPending;
  const name = me.displayName || profile.email;
  return (
    <div className="flex items-center gap-4">
      <span className="relative">
        {preview
          ? <img src={preview} alt="" width={88} height={88} className="h-[88px] w-[88px] rounded-full object-cover ring-1 ring-[var(--border)]" />
          : <Avatar name={name} src={profile.avatarUrl} size={88} className="ring-1 ring-[var(--border)]" />}
        {busy && <span className="absolute inset-0 grid place-items-center rounded-full bg-black/40 text-white"><Loader2 size={20} className="spin" /></span>}
      </span>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => input.current?.click()}><Camera size={14} /> {profile.avatarUrl ? 'Change photo' : 'Add photo'}</button>
        {profile.avatarUrl && <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={busy} onClick={() => remove.mutate()}><Trash2 size={14} /> Remove</button>}
        <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; setPreview(URL.createObjectURL(f)); upload.mutate(f); }} />
        <p className="w-full text-[12px] text-[var(--muted)]">JPEG, PNG or WebP up to {Math.round(AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024)} MB. It is cropped to a square and shown to classmates at a small size.</p>
      </div>
    </div>
  );
}

/** Photo and the details the AI TA and classmates see, plus the email-notification preference. */
export function ProfileSection() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const q = useQuery({ queryKey: ['profile'], queryFn: api.profile });
  const [form, setForm] = useState<Form | null>(null);
  useEffect(() => { if (q.data && !form) setForm(toForm(q.data.profile)); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (f: Form) => api.patchProfile({ nickname: f.nickname, legalName: f.legalName, studentNumber: f.studentNumber, department: f.department, entranceYear: f.entranceYear, role: f.role as ProfilePatch['role'], emailNotifications: f.emailNotifications }),
    onSuccess: (r) => { setForm(toForm(r.profile)); notify('Saved.', 'success'); void qc.invalidateQueries({ queryKey: ['me'] }); void qc.invalidateQueries({ queryKey: ['classmates'] }); qc.setQueryData(['profile'], r); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not save.', 'error'),
  });
  const p = q.data?.profile;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));

  return (
    <Section title="Profile" description={p ? `${p.email}${p.instituteLabel ? ` · ${p.instituteLabel}` : ''}` : undefined}>
      {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
      {q.isError && <div className="text-[13.5px] text-[var(--danger)]">Could not load your profile.</div>}
      {p && form && (
        <>
          <PhotoCard profile={p} />
          <form className="mt-6 grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(form); }}>
            <Field label="Nickname" note="How the AI TA and classmates address you."><input value={form.nickname} onChange={(e) => set('nickname', e.target.value)} className="input" maxLength={200} /></Field>
            <Field label="Legal name" note="As on the student register."><input value={form.legalName} onChange={(e) => set('legalName', e.target.value)} className="input" maxLength={200} /></Field>
            <Field label="Student number"><input value={form.studentNumber} onChange={(e) => set('studentNumber', e.target.value)} className="input" maxLength={200} placeholder="30xxxxxxxx" /></Field>
            <Field label="Affiliation" note="Decides your institute's AI routes and TA queue. Ask course staff to correct it."><input value={p.instituteLabel ?? 'Not selected'} disabled className="input opacity-70" /></Field>
            <Field label="Department"><input value={form.department} onChange={(e) => set('department', e.target.value)} className="input" maxLength={200} placeholder="Computer Science" /></Field>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Year of entrance"><input value={form.entranceYear} onChange={(e) => set('entranceYear', e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" className="input" placeholder="2026" /></Field>
              <Field label="Role" note={p.roleLocked ? 'Course staff accounts always use Staff.' : undefined}>
                <select value={form.role} onChange={(e) => set('role', e.target.value)} disabled={p.roleLocked} className="input">
                  <option value="">—</option><option value="undergrad">Undergraduate</option><option value="master">Master</option><option value="phd">PhD</option><option value="staff">Staff</option>
                </select>
              </Field>
            </div>
            <label className="flex items-center gap-2.5 text-[13.5px] sm:col-span-2">
              <input type="checkbox" checked={form.emailNotifications} onChange={(e) => set('emailNotifications', e.target.checked)} className="h-4 w-4 accent-[var(--accent)]" />
              Email me about announcements and group invitations
            </label>
            <div className="sm:col-span-2"><button type="submit" className="btn btn-primary" disabled={save.isPending}>{save.isPending && <Loader2 size={14} className="spin" />} Save profile</button></div>
          </form>
          {p.github && <p className="mt-4 text-[12.5px] text-[var(--muted)]">GitHub profile on record: <a href={p.github} target="_blank" rel="noopener noreferrer">{p.github.replace(/^https?:\/\//, '')}</a></p>}
        </>
      )}
    </Section>
  );
}

export function PasswordSection() {
  const { notify } = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () => api.changePassword({ current, next }),
    onSuccess: () => { setCurrent(''); setNext(''); setAgain(''); setError(null); notify('Password changed. Other devices were signed out.', 'success'); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not change the password.'),
  });
  const mismatch = again.length > 0 && next !== again;
  return (
    <Section title="Password" description="Changing it signs out your other devices.">
      <form className="grid max-w-md gap-3" onSubmit={(e) => { e.preventDefault(); if (!mismatch) change.mutate(); }}>
        <Field label="Current password"><input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className="input" required /></Field>
        <Field label="New password" note="At least 8 characters."><input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className="input" minLength={8} required /></Field>
        <Field label="Repeat new password"><input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} className="input" required /></Field>
        {mismatch && <p className="text-[13px] text-[var(--danger)]">The two new passwords differ.</p>}
        {error && <p className="text-[13px] text-[var(--danger)]">{error}</p>}
        <div><button type="submit" className="btn btn-primary" disabled={change.isPending || mismatch || !current || next.length < 8}>{change.isPending && <Loader2 size={14} className="spin" />} Change password</button></div>
      </form>
    </Section>
  );
}
