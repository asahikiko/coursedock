import type { AgentEvent } from '@coursedock/contracts';
import type { AgentHarness, HarnessLaunch, TurnContext } from './types.ts';
import { buildPrompt, classifyTool } from './types.ts';
import type { ProcessHandle } from '../sandbox/process.ts';
import { readLines } from '../util/async.ts';
import { logger } from '../util/log.ts';

const log = logger('harness:kimi');
const toml = (s: string) => JSON.stringify(s);

/** Linux limits one argv string to 128 KiB; keep the prompt comfortably under it. */
const MAX_PROMPT_CHARS = 96_000;

/**
 * Kimi Code CLI (`@moonshot-ai/kimi-code`, the TypeScript successor of the
 * archived Python kimi-cli) in prompt mode: `kimi -p <prompt> --output-format
 * stream-json`. It prints one JSONL message per agent step (assistant text and
 * tool_calls, then tool results), not token deltas. The provider `type` follows
 * the route's wire: chat -> openai, responses -> openai_responses, anthropic -> anthropic.
 */
export const kimiHarness: AgentHarness = {
  id: 'kimi',

  prepare(ctx: TurnContext): HarnessLaunch {
    const providerType = ctx.model.wire === 'responses' ? 'openai_responses' : ctx.model.wire === 'anthropic' ? 'anthropic' : 'openai';
    const base = ctx.relayBaseUrl.replace(/\/+$/, '') + (ctx.model.wire === 'anthropic' ? '' : '/v1');
    const config = [
      `default_model = "course"`,
      `default_permission_mode = "auto"`,
      `telemetry = false`,
      ``,
      `[providers.relay]`,
      `type = ${toml(providerType)}`,
      `base_url = ${toml(base)}`,
      `api_key = ${toml(ctx.relayToken)}`,
      ``,
      `[models.course]`,
      `provider = "relay"`,
      `model = ${toml(ctx.model.upstream)}`,
      `max_context_size = ${ctx.model.contextWindow ?? 262144}`,
      ``,
    ].join('\n');
    const homeFiles: HarnessLaunch['homeFiles'] = [{ relPath: '.kimi-code/config.toml', content: config }];
    if (Object.keys(ctx.mcpServers).length) {
      const mcpServers = Object.fromEntries(Object.entries(ctx.mcpServers).map(([n, s]) => [n, s.url ? { url: s.url, headers: s.headers ?? {} } : { command: s.command, args: s.args ?? [], env: s.env ?? {} }]));
      homeFiles.push({ relPath: '.kimi-code/mcp.json', content: JSON.stringify({ mcpServers }, null, 2) + '\n' });
    }
    return {
      argv: ['kimi', '-p', buildPrompt(ctx, MAX_PROMPT_CHARS) + (ctx.imagePaths.length ? `\n\nAttached images: ${ctx.imagePaths.join(', ')}` : ''), '--output-format', 'stream-json', '-m', 'course'],
      env: { KIMI_CODE_HOME: `${ctx.homePath}/.kimi-code`, KIMI_DISABLE_TELEMETRY: '1', NO_COLOR: '1', CI: '1' },
      homeFiles,
      workspaceFiles: [{ relPath: 'AGENTS.md', content: ctx.instructions }],
    };
  },

  async *run(ctx: TurnContext, proc: ProcessHandle): AsyncGenerator<AgentEvent> {
    try { proc.stdin.end(); } catch { /* nothing to send */ }
    const stderrLines: string[] = [];
    void (async () => { try { for await (const l of readLines(proc.stderr)) { stderrLines.push(l); if (stderrLines.length > 50) stderrLines.shift(); log.debug(`stderr: ${l.slice(0, 300)}`); } } catch { /* closed */ } })();

    const onAbort = () => { void proc.kill(); };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    yield { type: 'turn_started', harness: 'kimi', model: ctx.model.canonical };

    const open = new Set<string>();
    const textOf = (content: unknown): string =>
      typeof content === 'string' ? content
        : Array.isArray(content) ? content.map((c: any) => (c?.type === 'text' ? String(c.text ?? '') : c?.type === 'think' ? '' : '')).join('') : '';
    try {
      for await (const line of readLines(proc.stdout)) {
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.role === 'assistant') {
          if (Array.isArray(msg.content)) {
            for (const part of msg.content) if (part?.type === 'think' && part.think) yield { type: 'reasoning_delta', delta: String(part.think) + '\n' };
          }
          const text = textOf(msg.content);
          if (text) yield { type: 'text_delta', delta: text.endsWith('\n') ? text : text + '\n' };
          for (const call of msg.tool_calls ?? []) {
            const name = String(call.function?.name ?? 'tool');
            let args: any = {};
            try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch { args = { raw: call.function?.arguments }; }
            const { kind } = classifyTool(name);
            const title = kind === 'command' ? String(args.command ?? args.cmd ?? name)
              : kind === 'read' || kind === 'file_change' ? String(args.path ?? args.file_path ?? name)
              : kind === 'search' || kind === 'web_search' ? String(args.pattern ?? args.query ?? args.url ?? name)
              : name;
            open.add(String(call.id));
            yield { type: 'tool_started', toolCallId: String(call.id), kind, title, input: { command: args.command ?? args.cmd, path: args.path ?? args.file_path, query: args.pattern ?? args.query, args } };
          }
        } else if (msg.role === 'tool' && msg.tool_call_id) {
          const text = textOf(msg.content);
          const failed = /^\s*(error|failed)\b/i.test(text);
          open.delete(String(msg.tool_call_id));
          yield { type: 'tool_completed', toolCallId: String(msg.tool_call_id), status: failed ? 'failed' : 'completed', output: { text: text.slice(0, 12_000) } };
        } else if (msg.role === 'meta') {
          if (typeof msg.type === 'string' && /error/i.test(msg.type)) yield { type: 'notice', level: 'warning', message: String(msg.content ?? msg.message ?? msg.type) };
        }
      }
      const code = await proc.exited;
      for (const id of open) yield { type: 'tool_completed', toolCallId: id, status: 'completed' };
      if (ctx.signal.aborted) yield { type: 'turn_completed', status: 'cancelled' };
      else if (code === 0) yield { type: 'turn_completed', status: 'completed' };
      else yield { type: 'turn_completed', status: 'failed', error: `kimi exited (${code ?? 'signal'}${code === 75 ? ', retryable provider error' : ''})${stderrLines.length ? `: ${stderrLines.slice(-3).join(' | ').slice(0, 400)}` : ''}` };
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      setTimeout(() => { void proc.kill(); }, 500).unref();
    }
  },
};
