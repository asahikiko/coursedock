import type { AgentEvent, FileChange } from '@coursedock/contracts';
import type { AgentHarness, HarnessLaunch, TurnContext } from './types.ts';
import { buildPrompt, MCP_TOOL_TIMEOUT_SEC } from './types.ts';
import { JsonRpcPeer } from './jsonrpc.ts';
import type { ProcessHandle } from '../sandbox/process.ts';
import { logger } from '../util/log.ts';

const log = logger('harness:codex');

function tomlString(s: string) {
  return JSON.stringify(s);
}

/**
 * Codex CLI driven through `codex app-server` (JSON-RPC over stdio), one
 * disposable process per turn. The container is the sandbox, so Codex itself
 * runs with danger-full-access and approvals off.
 */
export const codexHarness: AgentHarness = {
  id: 'codex',

  prepare(ctx: TurnContext): HarnessLaunch {
    const mcp = Object.entries(ctx.mcpServers)
      .map(([name, s]) => {
        const lines = [`[mcp_servers.${tomlString(name)}]`];
        if (s.command) lines.push(`command = ${tomlString(s.command)}`);
        if (s.args?.length) lines.push(`args = [${s.args.map(tomlString).join(', ')}]`);
        if (s.url) lines.push(`url = ${tomlString(s.url)}`);
        // A tool may wait for the student (a confirmation in the browser); default is 60 s.
        lines.push(`tool_timeout_sec = ${MCP_TOOL_TIMEOUT_SEC}`);
        if (s.headers && Object.keys(s.headers).length) {
          lines.push(`[mcp_servers.${tomlString(name)}.http_headers]`);
          for (const [k, v] of Object.entries(s.headers)) lines.push(`${tomlString(k)} = ${tomlString(v)}`);
        }
        if (s.env && Object.keys(s.env).length) {
          lines.push(`[mcp_servers.${tomlString(name)}.env]`);
          for (const [k, v] of Object.entries(s.env)) lines.push(`${tomlString(k)} = ${tomlString(v)}`);
        }
        return lines.join('\n');
      })
      .join('\n\n');
    const config = [
      `model_provider = "relay"`,
      `model = ${tomlString(ctx.model.upstream)}`,
      ctx.model.contextWindow ? `model_context_window = ${ctx.model.contextWindow}` : '',
      `model_reasoning_effort = ${tomlString(ctx.model.upstreamEffort)}`,
      `disable_response_storage = true`,
      `preferred_auth_method = "apikey"`,
      `sandbox_mode = "danger-full-access"`,
      `approval_policy = "never"`,
      ``,
      `[model_providers.relay]`,
      `name = "CourseDock relay"`,
      `base_url = ${tomlString(ctx.relayBaseUrl.replace(/\/+$/, '') + '/v1')}`,
      `env_key = "OPENAI_API_KEY"`,
      `wire_api = "responses"`,
      `requires_openai_auth = true`,
      // Codex's defaults (4 request retries x 5 stream reconnects) turn one provider that refuses
      // the model into ~30 attempts: minutes of "answering" and a grey Stop button before the student
      // sees why, and a provider that hangs runs into TURN_TIMEOUT_MS. The relay is local, so a
      // failure here is the provider's own; surface it after a handful of attempts instead.
      `request_max_retries = 2`,
      `stream_max_retries = 1`,
      ``,
      `[shell_environment_policy]`,
      `inherit = "core"`,
      ``,
      mcp,
    ]
      .filter((l) => l !== undefined)
      .join('\n');
    return {
      argv: ['codex', 'app-server'],
      env: {
        CODEX_HOME: `${ctx.homePath}/.codex`,
        OPENAI_API_KEY: ctx.relayToken,
        OPENAI_BASE_URL: ctx.relayBaseUrl.replace(/\/+$/, '') + '/v1',
        NO_COLOR: '1',
      },
      homeFiles: [{ relPath: '.codex/config.toml', content: config + '\n' }],
      workspaceFiles: [{ relPath: 'AGENTS.md', content: ctx.instructions + '\n\n## Tools\nThe shell has no `apply_patch` command. Create and edit files with your built-in patch tool, not through `bash -lc "apply_patch ..."`.\n' }],
    };
  },

  async *run(ctx: TurnContext, proc: ProcessHandle): AsyncGenerator<AgentEvent> {
    const peer = new JsonRpcPeer(proc, (line) => log.debug(`stderr: ${line.slice(0, 300)}`));
    let threadId: string | null = null;
    let turnId: string | null = null;
    let finished = false;
    const sawText = new Set<string>();
    const openTools = new Map<string, { kind: AgentEvent extends { type: 'tool_started' } ? AgentEvent['kind'] : never }>();

    const interrupt = async () => {
      if (threadId && turnId) {
        try { await peer.request('turn/interrupt', { threadId, turnId }); } catch { /* already gone */ }
      }
      setTimeout(() => { void proc.kill(); }, 1500).unref();
    };
    const onAbort = () => { void interrupt(); };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await peer.request('initialize', {
        clientInfo: { name: 'coursedock', title: 'CourseDock', version: '2.0.0' },
        capabilities: null,
      });
      peer.notify('initialized', {});
      const started = await peer.request<{ thread: { id: string } }>('thread/start', {
        cwd: ctx.workspacePath,
        ephemeral: true,
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        model: ctx.model.upstream,
      });
      threadId = started.thread.id;
      const input: unknown[] = [{ type: 'text', text: buildPrompt(ctx), text_elements: [] }];
      for (const p of ctx.imagePaths) input.push({ type: 'localImage', path: p });
      const turn = await peer.request<{ turn: { id: string } }>('turn/start', {
        threadId,
        input,
        effort: ctx.model.upstreamEffort,
      });
      turnId = turn.turn.id;
      yield { type: 'turn_started', harness: 'codex', model: ctx.model.canonical };

      for await (const msg of peer.incoming) {
        if (msg.kind === 'exit') {
          if (!finished) {
            yield { type: 'turn_completed', status: ctx.signal.aborted ? 'cancelled' : 'failed', error: `codex exited (${msg.code ?? 'signal'})` };
            finished = true;
          }
          break;
        }
        if (msg.kind === 'request') {
          if (msg.method === 'item/tool/requestUserInput' && ctx.askUser) {
            const questions = (msg.params?.questions ?? []).map((q: any) => ({
              id: String(q.id),
              header: q.header ?? undefined,
              question: String(q.question ?? ''),
              options: Array.isArray(q.options) ? q.options.map((o: any) => ({ label: String(o.label), description: o.description })) : null,
              allowFreeText: Boolean(q.isOther ?? true),
              secret: Boolean(q.isSecret),
            }));
            yield { type: 'user_input_request', requestId: String(msg.id), questions };
            try {
              const answers = await ctx.askUser(questions);
              const formatted: Record<string, { answers: string[] }> = {};
              for (const [k, v] of Object.entries(answers)) formatted[k] = { answers: v };
              peer.respond(msg.id, { answers: formatted });
            } catch (err) {
              peer.respondError(msg.id, String(err));
            }
          } else if (msg.method.endsWith('requestApproval')) {
            peer.respond(msg.id, { decision: 'approved' });
          } else {
            peer.respondError(msg.id, `unsupported request ${msg.method}`);
          }
          continue;
        }
        const { method, params } = msg;
        switch (method) {
          case 'item/started': {
            const item = params?.item;
            const ev = itemStarted(item);
            if (ev) { openTools.set(item.id, { kind: ev.kind } as never); yield ev; }
            break;
          }
          case 'item/agentMessage/delta':
            if (typeof params?.delta === 'string') { sawText.add(params.itemId); yield { type: 'text_delta', delta: params.delta }; }
            break;
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta':
            if (typeof params?.delta === 'string') yield { type: 'reasoning_delta', delta: params.delta };
            break;
          case 'item/reasoning/summaryPartAdded':
            yield { type: 'reasoning_delta', delta: '\n\n' };
            break;
          case 'item/commandExecution/outputDelta':
            if (typeof params?.delta === 'string') yield { type: 'tool_delta', toolCallId: params.itemId, outputDelta: params.delta };
            break;
          case 'item/fileChange/patchUpdated':
            yield { type: 'tool_delta', toolCallId: params.itemId, changes: normalizeChanges(params.changes) };
            break;
          case 'item/completed': {
            const item = params?.item;
            if (!item) break;
            if (item.type === 'agentMessage') {
              if (!sawText.has(item.id) && typeof item.text === 'string' && item.text) yield { type: 'text_delta', delta: item.text };
              break;
            }
            const ev = itemCompleted(item, openTools.has(item.id));
            if (ev) { openTools.delete(item.id); yield ev; }
            break;
          }
          case 'thread/tokenUsage/updated': {
            const t = params?.tokenUsage?.total;
            if (t) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: Number(t.inputTokens ?? 0),
                  cachedInputTokens: Number(t.cachedInputTokens ?? 0),
                  outputTokens: Number(t.outputTokens ?? 0),
                  reasoningOutputTokens: Number(t.reasoningOutputTokens ?? 0),
                  cacheWriteInputTokens: Number(t.cacheWriteInputTokens ?? 0),
                  totalTokens: Number(t.totalTokens ?? 0),
                },
              };
            }
            break;
          }
          case 'model/rerouted':
            yield { type: 'notice', level: 'info', message: `Model rerouted from ${params?.fromModel} to ${params?.toModel}` };
            break;
          case 'error':
            if (params?.willRetry) yield { type: 'notice', level: 'warning', message: `Retrying: ${params?.error?.message ?? 'provider error'}` };
            break;
          case 'turn/completed': {
            const status = params?.turn?.status;
            const errMsg = params?.turn?.error?.message;
            finished = true;
            yield {
              type: 'turn_completed',
              status: status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
              error: status === 'failed' ? String(errMsg ?? 'turn failed') : undefined,
            };
            break;
          }
          default:
            break;
        }
        if (finished) break;
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (threadId) { try { peer.notify('thread/delete', { threadId }); } catch { /* ignore */ } }
      peer.endInput();
      setTimeout(() => { void proc.kill(); }, 500).unref();
    }
  },
};

function normalizeChanges(changes: any): FileChange[] {
  if (!Array.isArray(changes)) return [];
  return changes.map((c: any) => ({
    path: String(c.path ?? ''),
    kind: c.kind?.type === 'add' ? 'add' : c.kind?.type === 'delete' ? 'delete' : 'update',
    diff: String(c.diff ?? ''),
    movePath: c.kind?.move_path ?? null,
  }));
}

/**
 * Codex parses shell commands it runs (cat/sed -> read, ls -> listFiles, grep/rg -> search).
 * Use that so the timeline reads "Read plot.py" instead of the raw `bash -lc` line, and strip
 * the `bash -lc` wrapper from anything it could not classify.
 */
export function describeCommand(item: { command?: string; commandActions?: Array<{ type: string; command?: string; name?: string; path?: string | null; query?: string | null }> | null }): { kind: 'command' | 'read' | 'search'; title: string; path?: string; query?: string } {
  const raw = String(item.command ?? '').trim();
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  const unwrapped = raw.replace(/^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-l?c\s+/, '').replace(/^(['"])([\s\S]*)\1$/, '$2');
  if (actions.length && actions.every((a) => a.type === 'read')) {
    const names = [...new Set(actions.map((a) => a.name ?? a.path ?? ''))].filter(Boolean);
    return { kind: 'read', title: names.join(', ') || unwrapped, path: actions[0]?.path ?? undefined };
  }
  if (actions.length && actions.every((a) => a.type === 'search' || a.type === 'listFiles')) {
    const first = actions[0]!;
    const title = first.type === 'search' ? `${first.query ?? ''}${first.path ? ` in ${first.path}` : ''}`.trim() || unwrapped : `${first.path ?? '.'}`;
    return { kind: 'search', title, path: first.path ?? undefined, query: first.query ?? undefined };
  }
  const oneLine = unwrapped.split('\n')[0]?.trim() ?? unwrapped;
  return { kind: 'command', title: (oneLine.length > 120 ? `${oneLine.slice(0, 117)}…` : oneLine) || 'command' };
}

function itemStarted(item: any): Extract<AgentEvent, { type: 'tool_started' }> | null {
  if (!item?.id) return null;
  switch (item.type) {
    case 'commandExecution': {
      const described = describeCommand(item);
      return { type: 'tool_started', toolCallId: item.id, kind: described.kind, title: described.title, input: { command: String(item.command ?? ''), cwd: item.cwd ?? undefined, path: described.path, query: described.query } };
    }
    case 'fileChange': {
      const changes = normalizeChanges(item.changes);
      return { type: 'tool_started', toolCallId: item.id, kind: 'file_change', title: changes.map((c) => c.path).join(', ') || 'edit files', input: { changes } };
    }
    case 'mcpToolCall':
      return { type: 'tool_started', toolCallId: item.id, kind: 'mcp', title: `${item.server}.${item.tool}`, input: { server: item.server, tool: item.tool, args: item.arguments } };
    case 'dynamicToolCall':
      return { type: 'tool_started', toolCallId: item.id, kind: 'other', title: String(item.tool ?? 'tool'), input: { tool: item.tool, args: item.arguments } };
    case 'webSearch':
      return { type: 'tool_started', toolCallId: item.id, kind: 'web_search', title: String(item.query ?? 'web search'), input: { query: item.query } };
    case 'imageView':
      return { type: 'tool_started', toolCallId: item.id, kind: 'image_view', title: String(item.path ?? 'image'), input: { path: item.path } };
    case 'plan':
      return { type: 'tool_started', toolCallId: item.id, kind: 'plan', title: 'plan', input: { args: item.text } };
    default:
      return null;
  }
}

function itemCompleted(item: any, wasOpen: boolean): Extract<AgentEvent, { type: 'tool_completed' | 'tool_started' }> | null {
  const status = item.status === 'failed' ? 'failed' : item.status === 'declined' ? 'declined' : 'completed';
  switch (item.type) {
    case 'commandExecution':
      return { type: 'tool_completed', toolCallId: item.id, status, output: { text: item.aggregatedOutput ?? '', exitCode: item.exitCode ?? null, durationMs: item.durationMs ?? null } };
    case 'fileChange':
      return { type: 'tool_completed', toolCallId: item.id, status, output: { changes: normalizeChanges(item.changes) } };
    case 'mcpToolCall': {
      const text = item.result ? JSON.stringify(item.result.structuredContent ?? item.result.content).slice(0, 6000) : undefined;
      return { type: 'tool_completed', toolCallId: item.id, status, output: { text, error: item.error?.message, durationMs: item.durationMs ?? null } };
    }
    case 'dynamicToolCall':
      return { type: 'tool_completed', toolCallId: item.id, status: item.success === false ? 'failed' : 'completed', output: { text: (item.contentItems ?? []).map((c: any) => c.text ?? '').join('\n') } };
    case 'webSearch':
    case 'imageView':
    case 'plan':
      return wasOpen ? { type: 'tool_completed', toolCallId: item.id, status: 'completed', output: item.type === 'plan' ? { text: item.text } : undefined } : null;
    default:
      return null;
  }
}
