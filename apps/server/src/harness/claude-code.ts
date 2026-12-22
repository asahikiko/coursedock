import type { AgentEvent, FileChange, ToolKind } from '@coursedock/contracts';
import type { AgentHarness, HarnessLaunch, TurnContext } from './types.ts';
import { buildPrompt, classifyTool, MCP_TOOL_TIMEOUT_SEC } from './types.ts';
import type { ProcessHandle } from '../sandbox/process.ts';
import { readLines } from '../util/async.ts';
import { logger } from '../util/log.ts';

const log = logger('harness:claude');

/**
 * Claude Code in headless mode: `claude -p` with stream-json on both stdin and
 * stdout. Provider switching is the same trick cc-switch uses: point
 * ANTHROPIC_BASE_URL at the relay and hand it a bearer token, so any provider
 * that exposes an Anthropic Messages endpoint can drive Claude Code.
 */
export const claudeCodeHarness: AgentHarness = {
  id: 'claude-code',

  prepare(ctx: TurnContext): HarnessLaunch {
    const effort = ({ none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high' } as Record<string, string>)[ctx.model.effort] ?? 'medium';
    const argv = [
      'claude', '-p',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      '--setting-sources', 'project',
      '--model', ctx.model.upstream,
      '--effort', effort,
    ];
    if (Object.keys(ctx.mcpServers).length) {
      const mcpServers: Record<string, unknown> = {};
      for (const [name, s] of Object.entries(ctx.mcpServers)) {
        mcpServers[name] = s.url
          ? { type: 'http', url: s.url, headers: s.headers ?? {} }
          : { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} };
      }
      argv.push('--mcp-config', JSON.stringify({ mcpServers }));
    }
    return {
      argv,
      env: {
        ANTHROPIC_BASE_URL: ctx.relayBaseUrl.replace(/\/+$/, ''),
        ANTHROPIC_AUTH_TOKEN: ctx.relayToken,
        ANTHROPIC_MODEL: ctx.model.upstream,
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // An MCP tool may wait for the student (a confirmation in the browser).
        MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_SEC * 1000),
        NO_COLOR: '1',
      },
      homeFiles: [
        // Marks onboarding as done so the CLI never tries an interactive login.
        { relPath: '.claude.json', content: JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark' }) + '\n' },
      ],
      workspaceFiles: [{ relPath: 'CLAUDE.md', content: ctx.instructions }],
    };
  },

  async *run(ctx: TurnContext, proc: ProcessHandle): AsyncGenerator<AgentEvent> {
    const prompt = buildPrompt(ctx) + (ctx.imagePaths.length ? `\n\nAttached images: ${ctx.imagePaths.join(', ')} (read them with the Read tool).` : '');
    proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');

    const stderrLines: string[] = [];
    void (async () => { try { for await (const l of readLines(proc.stderr)) { stderrLines.push(l); if (stderrLines.length > 50) stderrLines.shift(); log.debug(`stderr: ${l.slice(0, 300)}`); } } catch { /* closed */ } })();

    let finished = false;
    const onAbort = () => {
      try { proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n'); } catch { /* closed */ }
      setTimeout(() => { void proc.kill(); }, 2000).unref();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    // Streamed content blocks by index, so partial tool_use JSON can be shown early.
    const blocks = new Map<number, { type: string; id?: string; name?: string; partial: string }>();
    const toolsSeen = new Set<string>();
    const textStreamed = new Set<string>(); // message ids whose text arrived as deltas
    let currentMessageStreamed = false;
    let sawInit = false;

    try {
      for await (const line of readLines(proc.stdout)) {
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        switch (msg.type) {
          case 'system':
            if (msg.subtype === 'init' && !sawInit) { sawInit = true; yield { type: 'turn_started', harness: 'claude-code', model: ctx.model.canonical }; }
            break;
          case 'stream_event': {
            const ev = msg.event;
            if (!ev) break;
            if (ev.type === 'message_start') { blocks.clear(); currentMessageStreamed = false; }
            else if (ev.type === 'content_block_start') {
              blocks.set(ev.index, { type: ev.content_block?.type, id: ev.content_block?.id, name: ev.content_block?.name, partial: '' });
            } else if (ev.type === 'content_block_delta') {
              const d = ev.delta;
              if (d?.type === 'text_delta' && d.text) { currentMessageStreamed = true; yield { type: 'text_delta', delta: d.text }; }
              else if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning_delta', delta: d.thinking };
              else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                const b = blocks.get(ev.index); if (b) b.partial += d.partial_json;
              }
            } else if (ev.type === 'message_stop' && currentMessageStreamed && msg.session_id) {
              textStreamed.add(msg.uuid ?? '');
            }
            break;
          }
          case 'assistant': {
            const content = msg.message?.content ?? [];
            const streamedText = currentMessageStreamed;
            for (const block of content) {
              if (block.type === 'text' && !streamedText && block.text) yield { type: 'text_delta', delta: block.text };
              if (block.type === 'thinking' && !streamedText && block.thinking) yield { type: 'reasoning_delta', delta: block.thinking };
              if (block.type === 'tool_use' && block.id && !toolsSeen.has(block.id)) {
                toolsSeen.add(block.id);
                yield toolStarted(block.id, String(block.name ?? 'tool'), block.input ?? {});
              }
            }
            currentMessageStreamed = false;
            break;
          }
          case 'user': {
            const content = msg.message?.content;
            if (!Array.isArray(content)) break;
            for (const block of content) {
              if (block.type !== 'tool_result' || !block.tool_use_id) continue;
              const text = typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content) ? block.content.map((c: any) => (c.type === 'text' ? c.text : '')).join('\n') : '';
              yield { type: 'tool_completed', toolCallId: block.tool_use_id, status: block.is_error ? 'failed' : 'completed', output: { text: text.slice(0, 12_000) } };
            }
            break;
          }
          case 'result': {
            finished = true;
            const u = msg.usage;
            if (u) {
              const uncached = Number(u.input_tokens ?? 0), read = Number(u.cache_read_input_tokens ?? 0), write = Number(u.cache_creation_input_tokens ?? 0);
              yield { type: 'usage', usage: { inputTokens: uncached + read + write, cachedInputTokens: read, cacheWriteInputTokens: write, outputTokens: Number(u.output_tokens ?? 0), totalTokens: uncached + read + write + Number(u.output_tokens ?? 0) } };
            }
            const ok = msg.subtype === 'success' && !msg.is_error;
            yield { type: 'turn_completed', status: ok ? 'completed' : ctx.signal.aborted ? 'cancelled' : 'failed', error: ok ? undefined : String(msg.result ?? msg.subtype ?? 'claude failed') };
            break;
          }
          default:
            break;
        }
        if (finished) break;
      }
      if (!finished) {
        const code = await proc.exited;
        yield { type: 'turn_completed', status: ctx.signal.aborted ? 'cancelled' : 'failed', error: `claude exited (${code ?? 'signal'})${stderrLines.length ? `: ${stderrLines.slice(-3).join(' | ').slice(0, 400)}` : ''}` };
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      try { proc.stdin.end(); } catch { /* closed */ }
      setTimeout(() => { void proc.kill(); }, 500).unref();
    }
  },
};

function toolStarted(id: string, name: string, input: any): Extract<AgentEvent, { type: 'tool_started' }> {
  const { kind } = classifyTool(name);
  const k: ToolKind = name.startsWith('mcp__') ? 'mcp' : kind;
  switch (k) {
    case 'command':
      return { type: 'tool_started', toolCallId: id, kind: k, title: String(input.description || input.command || name), input: { command: String(input.command ?? ''), args: input } };
    case 'read':
      return { type: 'tool_started', toolCallId: id, kind: k, title: String(input.file_path ?? input.path ?? name), input: { path: input.file_path ?? input.path } };
    case 'file_change': {
      const path = String(input.file_path ?? input.path ?? '');
      const change: FileChange = {
        path,
        kind: name.toLowerCase() === 'write' ? 'add' : 'update',
        diff: input.old_string !== undefined
          ? `--- ${path}\n+++ ${path}\n${String(input.old_string).split('\n').map((l: string) => `-${l}`).join('\n')}\n${String(input.new_string ?? '').split('\n').map((l: string) => `+${l}`).join('\n')}`
          : input.content !== undefined ? String(input.content).split('\n').map((l: string) => `+${l}`).join('\n') : '',
      };
      return { type: 'tool_started', toolCallId: id, kind: k, title: path || name, input: { changes: [change], args: input } };
    }
    case 'search':
      return { type: 'tool_started', toolCallId: id, kind: k, title: String(input.pattern ?? input.query ?? name), input: { query: input.pattern ?? input.query, path: input.path, args: input } };
    case 'web_search':
      return { type: 'tool_started', toolCallId: id, kind: k, title: String(input.query ?? input.url ?? name), input: { query: input.query ?? input.url, args: input } };
    case 'mcp': {
      const [, server, tool] = name.split('__');
      return { type: 'tool_started', toolCallId: id, kind: k, title: `${server ?? 'mcp'}.${tool ?? name}`, input: { server, tool, args: input } };
    }
    default:
      return { type: 'tool_started', toolCallId: id, kind: k, title: name, input: { args: input } };
  }
}
