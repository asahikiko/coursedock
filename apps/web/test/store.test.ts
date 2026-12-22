import { describe, it, expect } from 'vitest';
import { applyAgentEvent } from '../src/chat/store.ts';
import { toThreadMessage } from '../src/chat/runtime.ts';
import type { MessagePart } from '@coursedock/contracts';

describe('applyAgentEvent', () => {
  it('folds deltas and tool lifecycle into persisted-shaped parts', () => {
    let parts: MessagePart[] = [];
    parts = applyAgentEvent(parts, { type: 'reasoning_delta', delta: 'think ' });
    parts = applyAgentEvent(parts, { type: 'reasoning_delta', delta: 'more' });
    parts = applyAgentEvent(parts, { type: 'tool_started', toolCallId: 't1', kind: 'command', title: 'ls', input: { command: 'ls' } });
    parts = applyAgentEvent(parts, { type: 'tool_delta', toolCallId: 't1', outputDelta: 'a\n' });
    parts = applyAgentEvent(parts, { type: 'tool_delta', toolCallId: 't1', outputDelta: 'b\n' });
    parts = applyAgentEvent(parts, { type: 'tool_completed', toolCallId: 't1', status: 'completed', output: { exitCode: 0 } });
    parts = applyAgentEvent(parts, { type: 'text_delta', delta: 'Hello ' });
    parts = applyAgentEvent(parts, { type: 'text_delta', delta: 'world' });
    expect(parts).toEqual([
      { type: 'reasoning', text: 'think more' },
      { type: 'tool', toolCallId: 't1', kind: 'command', title: 'ls', input: { command: 'ls' }, status: 'completed', output: { text: 'a\nb\n', exitCode: 0 } },
      { type: 'text', text: 'Hello world' },
    ]);
  });
});

describe('toThreadMessage', () => {
  it('maps parts onto assistant-ui content with tool status', () => {
    const m = toThreadMessage({ id: 7, role: 'assistant', content: 'x', createdAt: '2026-09-22T00:00:00Z', status: 'running', parts: [
      { type: 'text', text: 'x' },
      { type: 'tool', toolCallId: 't', kind: 'file_change', title: 'a.py', input: { changes: [] }, status: 'running' },
    ] });
    expect(m.status).toEqual({ type: 'running' });
    expect(m.content).toHaveLength(2);
    const tool = (m.content as any[])[1];
    expect(tool).toMatchObject({ type: 'tool-call', toolCallId: 't', toolName: 'file_change', result: undefined });
  });
  it('falls back to plain text for v1 messages without parts', () => {
    const m = toThreadMessage({ id: 1, role: 'assistant', content: 'legacy', createdAt: '2026-09-22T00:00:00Z', status: 'complete', parts: null });
    expect(m.content).toEqual([{ type: 'text', text: 'legacy' }]);
    expect(m.status).toEqual({ type: 'complete', reason: 'stop' });
  });
});
