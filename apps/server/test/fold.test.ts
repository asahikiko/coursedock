import { describe, it, expect } from 'vitest';
import { createStreamFolder, foldPaths, redactSecrets } from '../src/sandbox/fold.ts';

describe('foldPaths', () => {
  it('folds workspace roots into relative paths', () => {
    expect(foldPaths('saved /workspace/out/report.md and /workspace', ['/workspace'])).toBe('saved out/report.md and .');
  });
  it('folds the longest root first', () => {
    expect(foldPaths('/data/workspaces/chat-1/a.py', ['/data', '/data/workspaces/chat-1'])).toBe('a.py');
  });
  it('leaves unrelated paths alone', () => {
    expect(foldPaths('/usr/bin/python3', ['/workspace'])).toBe('/usr/bin/python3');
  });
});

describe('createStreamFolder', () => {
  it('folds a root split across deltas', () => {
    const f = createStreamFolder(['/workspace']);
    const out = f.push('File at /work') + f.push('space/plot.png done') + f.flush();
    expect(out).toBe('File at plot.png done');
  });
  it('does not hold back text that cannot start a root', () => {
    const f = createStreamFolder(['/workspace']);
    expect(f.push('hello world')).toBe('hello world');
    expect(f.flush()).toBe('');
  });
});

describe('redactSecrets', () => {
  it('redacts grant tokens and provider-looking keys', () => {
    expect(redactSecrets('key d8k_abcdefghijklmnopqrstuvwxyz0123 and sk-abcdefghijklmnopqrstu', ['explicit'])).toBe('key [redacted] and [redacted]');
    expect(redactSecrets('the explicit value', ['explicit'])).toBe('the [redacted] value');
  });
});

import { briefError } from '../src/chat/turn-runner.ts';
describe('briefError', () => {
  it('keeps the provider message and drops the SSE dump', () => {
    const raw = 'unexpected status 403 Forbidden: {"error":{"message":"This account only allows Codex official clients","type":"forbidden_error"}}event: response.failed\ndata: {"type":"response.failed"}';
    expect(briefError(raw)).toBe('This account only allows Codex official clients');
    expect(briefError('plain failure')).toBe('plain failure');
  });
});
