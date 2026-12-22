/**
 * Streaming path folder. The agent works in /workspace inside the container;
 * students should see project-relative paths. Folding a streaming text delta
 * needs a carry buffer, because a root can be split across two deltas.
 */
export function foldPaths(text: string, roots: string[]): string {
  let out = text;
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    const r = root.replace(/\/+$/, '');
    if (!r) continue;
    const esc = r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // "<root>/x" -> "x"; a bare "<root>" (followed by a non-path char) -> "."
    out = out.replace(new RegExp(`${esc}/(?=\\S)`, 'g'), '');
    out = out.replace(new RegExp(`${esc}(?=$|[\\s\`'"),.;:\\]])`, 'g'), '.');
  }
  return out;
}

export function createStreamFolder(roots: string[]) {
  const maxRoot = Math.max(0, ...roots.map((r) => r.length + 1));
  let carry = '';
  return {
    push(delta: string): string {
      const combined = carry + delta;
      // Keep a tail that could still be the start of a root; emit the rest folded.
      let keep = 0;
      for (let len = Math.min(maxRoot, combined.length); len > 0; len--) {
        const tail = combined.slice(combined.length - len);
        if (roots.some((r) => r.startsWith(tail) || (r + '/').startsWith(tail))) {
          keep = len;
          break;
        }
      }
      const emit = combined.slice(0, combined.length - keep);
      carry = combined.slice(combined.length - keep);
      return foldPaths(emit, roots);
    },
    flush(): string {
      const rest = foldPaths(carry, roots);
      carry = '';
      return rest;
    },
  };
}

const SECRET_PATTERNS = [/d8k_[A-Za-z0-9_-]{20,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /github_pat_[A-Za-z0-9_]{20,}/g, /sk-[A-Za-z0-9_-]{16,}/g];

export function redactSecrets(text: string, extra: string[] = []): string {
  let out = text;
  for (const s of extra) if (s) out = out.split(s).join('[redacted]');
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[redacted]');
  return out;
}
