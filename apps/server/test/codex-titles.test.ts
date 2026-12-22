import { describe, it, expect } from 'vitest';
import { describeCommand } from '../src/harness/codex.ts';

describe('describeCommand', () => {
  it('turns Codex parsed reads into a read step', () => {
    expect(describeCommand({ command: '/usr/bin/bash -lc "cat plot.py"', commandActions: [{ type: 'read', command: 'cat plot.py', name: 'plot.py', path: '/workspace/plot.py' }] }))
      .toEqual({ kind: 'read', title: 'plot.py', path: '/workspace/plot.py' });
  });
  it('turns searches and listings into a search step', () => {
    expect(describeCommand({ command: 'rg -n "def main" src', commandActions: [{ type: 'search', command: 'rg', query: 'def main', path: 'src' }] })).toMatchObject({ kind: 'search', title: 'def main in src' });
    expect(describeCommand({ command: 'ls -la out', commandActions: [{ type: 'listFiles', command: 'ls', path: 'out' }] })).toMatchObject({ kind: 'search', title: 'out' });
  });
  it('strips the bash -lc wrapper and keeps one line for unknown commands', () => {
    expect(describeCommand({ command: "/usr/bin/bash -lc 'python plot.py\necho done'", commandActions: [{ type: 'unknown', command: 'python plot.py' }] })).toEqual({ kind: 'command', title: 'python plot.py' });
    expect(describeCommand({ command: 'python x.py' })).toEqual({ kind: 'command', title: 'python x.py' });
  });
});
