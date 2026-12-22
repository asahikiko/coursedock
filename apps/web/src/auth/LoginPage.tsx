import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ArrowRight, Loader2 } from 'lucide-react';
import { api, ApiError } from '../api/client.ts';
import { BrandMark, BrandWordmark } from '../ui/BrandMark.tsx';

export function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(email.trim(), password);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dot-grid h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full max-w-6xl flex-col items-center justify-center px-6 py-12 lg:flex-row lg:gap-20">
        <div className="mb-10 max-w-md text-center lg:mb-0 lg:text-left">
          <BrandMark size={72} animate className="mx-auto lg:mx-0" />
          <div className="mt-4 inline-flex items-center gap-3">
            <BrandWordmark className="text-2xl" />
          </div>
          <p className="mt-1.5 font-[family-name:var(--font-mono)] text-[11px] uppercase tracking-[0.08em] text-[var(--muted)]">Deep Representation Learning</p>
          <h1 className="mt-6 font-[family-name:var(--font-display)] text-3xl font-semibold leading-tight tracking-tight sm:text-4xl">
            Your AI teaching assistant, with a real workspace.
          </h1>
          <p className="mt-4 text-[15px] leading-relaxed text-[var(--text-2)]">
            Ask questions about the course, run Python on your data, and keep every file the assistant makes. Each chat has its own private, sandboxed workspace.
          </p>
        </div>
        <form onSubmit={submit} className="card w-full max-w-sm p-7">
          <h2 className="text-lg font-semibold">Sign in</h2>
          <p className="mt-1 text-sm text-[var(--muted)]">Use your course account.</p>
          <label className="mt-6 block text-sm font-medium">
            Email
            <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} className="input mt-1.5" placeholder="you@example.edu" />
          </label>
          <label className="mt-4 block text-sm font-medium">
            Password
            <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="input mt-1.5" />
          </label>
          {error && <p className="mt-3 rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">{error}</p>}
          <button type="submit" disabled={busy} className="btn btn-primary mt-6 w-full py-2.5">
            {busy ? <Loader2 size={16} className="spin" /> : null}
            {busy ? 'Signing in…' : 'Sign in'}
            {!busy && <ArrowRight size={16} />}
          </button>
          <p className="mt-4 text-center text-xs text-[var(--muted)]">Registration and password reset are handled on the main course site for now.</p>
        </form>
      </div>
    </div>
  );
}
