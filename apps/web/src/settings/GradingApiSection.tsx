import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';
import type { ApiKey } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtTime } from '../assignments/status.ts';

/** Copies text with the clipboard API, falling back to a selected textarea where the API is unavailable (plain http). */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  try {
    const el = document.createElement('textarea');
    el.value = text; el.setAttribute('readonly', ''); el.style.position = 'fixed'; el.style.opacity = '0';
    document.body.appendChild(el); el.select();
    const ok = document.execCommand('copy');
    el.remove();
    return ok;
  } catch { return false; }
}

function CopyButton({ text, label, className = 'btn btn-secondary btn-sm' }: { text: string; label: string; className?: string }) {
  const { notify } = useToast();
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={className} onClick={async () => { if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1500); } else notify('Could not copy; select the text and copy it yourself.', 'error'); }}>
      {done ? <Check size={13} /> : <Copy size={13} />} {done ? 'Copied' : label}
    </button>
  );
}

/**
 * Personal API keys for the grading API (docs/grading.md), staff only: make a
 * key (shown once), see and revoke the ones you hold, and copy the instructions
 * a grading agent follows to download submissions and upload scores.
 */
export function GradingApiSection() {
  const { me } = useMe();
  const qc = useQueryClient();
  const { notify } = useToast();
  const staff = me.role !== 'student';
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: api.apiKeys, enabled: staff });
  const instructions = useQuery({ queryKey: ['grading-instructions'], queryFn: api.gradingInstructions, enabled: staff });
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState<{ key: ApiKey; secret: string } | null>(null);
  const create = useMutation({
    mutationFn: () => api.createApiKey(label.trim()),
    onSuccess: (r) => { setFresh(r); setLabel(''); void qc.invalidateQueries({ queryKey: ['api-keys'] }); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not create the key.', 'error'),
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api.revokeApiKey(id),
    onSuccess: (_r, id) => { if (fresh?.key.id === id) setFresh(null); notify('Key revoked.', 'success'); void qc.invalidateQueries({ queryKey: ['api-keys'] }); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not revoke the key.', 'error'),
  });
  // Linked from the assignment page as /settings#grading-api: bring the section into view once it has rendered.
  useEffect(() => { if (staff && window.location.hash === '#grading-api') document.getElementById('grading-api')?.scrollIntoView({ block: 'start' }); }, [staff]);
  if (!staff) return null;
  const live = (keys.data?.keys ?? []).filter((k) => !k.revokedAt);
  const origin = window.location.origin;
  const quickStart = `export COURSEDOCK_API_KEY=<your key>\ncurl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" ${origin}/api/grading/assignments`;
  return (
    <div id="grading-api">
      <Section title="Grading API" description="Download submissions and upload scores from a script or an AI agent with a personal key. A key acts as you, with your rank and institute, and stops working when it is revoked.">
        <div className="rounded-xl border border-[var(--border)] p-4">
          <div className="flex items-center gap-2 text-[13px] font-semibold"><KeyRound size={15} /> Your keys</div>
          {keys.isPending && <div className="mt-2 text-[13px] text-[var(--muted)]">Loading…</div>}
          {keys.data && (
            <ul className="mt-2 divide-y divide-[var(--border)] text-[13.5px]">
              {keys.data.keys.map((k) => (
                <li key={k.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2"><span className="font-medium">{k.label}</span><span className="font-mono text-[12px] text-[var(--muted)]">{k.prefix}…</span>{k.revokedAt && <span className="badge badge-muted">revoked</span>}</div>
                    <div className="text-[12px] text-[var(--muted)]">Made {fmtTime(k.createdAt)}{k.lastUsedAt ? ` · last used ${fmtTime(k.lastUsedAt)}` : ' · never used'}{k.revokedAt ? ` · revoked ${fmtTime(k.revokedAt)}` : ''}</div>
                  </div>
                  {!k.revokedAt && <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={revoke.isPending} onClick={() => { if (confirm(`Revoke "${k.label}"? Anything using it stops working at once.`)) revoke.mutate(k.id); }}><Trash2 size={13} /> Revoke</button>}
                </li>
              ))}
              {keys.data.keys.length === 0 && <li className="py-2 text-[var(--muted)]">No keys yet.</li>}
            </ul>
          )}
          <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (label.trim()) create.mutate(); }}>
            <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="Label, e.g. laptop grading agent" className="input min-w-0 flex-1" />
            <button type="submit" disabled={create.isPending || !label.trim() || live.length >= 10} className="btn btn-primary btn-sm">{create.isPending ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} New key</button>
          </form>
          {fresh && (
            <div className="mt-3 rounded-lg border border-[var(--ok)] bg-[var(--ok-soft)] p-3 text-[13px]">
              <div className="font-medium">Your new key "{fresh.key.label}". Copy it now: it is shown only this once.</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 select-all break-all rounded-md bg-[var(--surface)] px-2 py-1.5 font-mono text-[12.5px]" data-testid="api-key-secret">{fresh.secret}</code>
                <CopyButton text={fresh.secret} label="Copy key" className="btn btn-primary btn-sm" />
              </div>
              <div className="mt-2 text-[12px] text-[var(--muted)]">Give it to your agent as the environment variable <span className="font-mono">COURSEDOCK_API_KEY</span>. Never paste it into a chat, a commit or a shared file.</div>
            </div>
          )}
        </div>

        <div className="mt-4 rounded-xl border border-[var(--border)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold">Instructions for your grading agent</div>
              <div className="text-[12.5px] text-[var(--muted)]">Paste this into Claude Code, Codex or any agent with a shell, together with the key. It downloads each assignment as one tar.gz (files, transcript, workspace), grades, and uploads the scores. Scores then show on the Assignments page.</div>
            </div>
            <div className="flex gap-2">
              <CopyButton text={quickStart} label="Copy quick start" />
              {instructions.data && <CopyButton text={instructions.data} label="Copy instructions" className="btn btn-primary btn-sm" />}
            </div>
          </div>
          <pre className="mt-3 max-h-40 overflow-auto rounded-lg bg-[var(--bg)] px-3 py-2 font-mono text-[12px] leading-relaxed" data-testid="grading-quick-start">{quickStart}</pre>
          {instructions.isPending && <div className="mt-2 text-[13px] text-[var(--muted)]">Loading the instructions…</div>}
          {instructions.data && <textarea readOnly value={instructions.data} rows={12} className="input mt-3 font-mono text-[12px] leading-relaxed" aria-label="Grading instructions" onFocus={(e) => e.currentTarget.select()} />}
          <div className="mt-2 text-[12px] text-[var(--muted)]">Bundles can also be downloaded by hand from each assignment's page under Assignments.</div>
        </div>
      </Section>
    </div>
  );
}
