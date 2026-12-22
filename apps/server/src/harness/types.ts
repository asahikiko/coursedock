import type { AgentEvent, HarnessId, ReasoningEffort, ToolKind, UserInputQuestion, WireApi } from '@coursedock/contracts';
import type { ProcessHandle } from '../sandbox/process.ts';

/** How long an MCP tool call may run: a tool that asks the student a question waits for the answer. */
export const MCP_TOOL_TIMEOUT_SEC = 900;

export type McpServerSpec = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
};

/** `speaker` names who wrote a user turn in a discussion, where several people share one thread. */
export type TranscriptMessage = { role: 'user' | 'assistant'; content: string; speaker?: string };

export type TurnContext = {
  attemptId: string;
  /** Workspace path as the process sees it (container: /workspace). */
  workspacePath: string;
  /** HOME as the process sees it (container: /home/agent). */
  homePath: string;
  relayBaseUrl: string;
  relayToken: string;
  model: {
    canonical: string;
    upstream: string;
    contextWindow?: number;
    effort: ReasoningEffort;
    upstreamEffort: string;
    /** Which wire API the relay grant speaks; the harness configures its client accordingly. */
    wire: WireApi;
  };
  /** Course instructions; each harness delivers them through its native instruction file. */
  instructions: string;
  transcript: TranscriptMessage[];
  prompt: string;
  /** Who wrote the prompt, in a discussion. */
  speaker?: string;
  /** Image paths as the process sees them. */
  imagePaths: string[];
  mcpServers: Record<string, McpServerSpec>;
  askUser?: (questions: UserInputQuestion[]) => Promise<Record<string, string[]>>;
  signal: AbortSignal;
};

export type HarnessLaunch = {
  argv: string[];
  env: Record<string, string>;
  /** Written under the attempt HOME before launch (config, auth shims). */
  homeFiles: Array<{ relPath: string; content: string; mode?: number }>;
  /** Written into the workspace before launch (instruction files). */
  workspaceFiles: Array<{ relPath: string; content: string }>;
};

export interface AgentHarness {
  readonly id: HarnessId;
  prepare(ctx: TurnContext): HarnessLaunch;
  run(ctx: TurnContext, proc: ProcessHandle): AsyncGenerator<AgentEvent>;
}

/**
 * The transcript is replayed into every turn so a harness needs no persisted
 * session. `maxChars` drops the oldest exchanges first; a harness that passes
 * the prompt on argv (Kimi Code) must stay under Linux's 128 KiB per-argument limit.
 */
export function buildPrompt(ctx: Pick<TurnContext, 'transcript' | 'prompt' | 'speaker'>, maxChars = Infinity): string {
  const parts: string[] = [];
  let transcript = ctx.transcript;
  const size = (t: TranscriptMessage[]) => t.reduce((n, m) => n + m.content.length + 16, ctx.prompt.length + 200);
  while (transcript.length && size(transcript) > maxChars) transcript = transcript.slice(1);
  if (transcript.length !== ctx.transcript.length) parts.push('(Earlier parts of this conversation were omitted for length.)\n');
  const label = (m: Pick<TranscriptMessage, 'role' | 'speaker'>) => (m.role === 'user' ? (m.speaker ? `User — ${m.speaker}` : 'User') : 'Assistant');
  if (transcript.length) {
    parts.push('Conversation so far (most recent last). Continue it; reply only to the final user message.\n');
    for (const m of transcript) parts.push(`[${label(m)}]\n${m.content.trim()}\n`);
    parts.push(`[${label({ role: 'user', speaker: ctx.speaker })}]\n`);
  } else if (ctx.speaker) {
    parts.push(`[${label({ role: 'user', speaker: ctx.speaker })}]\n`);
  }
  parts.push(ctx.prompt.trim());
  return parts.join('\n');
}

export function classifyTool(name: string): { kind: ToolKind } {
  const n = name.toLowerCase();
  if (/^(bash|shell|exec|run|terminal|command|execute)/.test(n)) return { kind: 'command' };
  if (/^(read|cat|view|readfile|read_file|open)/.test(n)) return { kind: 'read' };
  if (/^(edit|write|multiedit|str_replace|apply_patch|writefile|write_file|create|patch|notebookedit)/.test(n)) return { kind: 'file_change' };
  if (/^(grep|glob|search|find|ls|list)/.test(n)) return { kind: 'search' };
  if (/^(websearch|webfetch|web_search|web_fetch|browse|fetch)/.test(n)) return { kind: 'web_search' };
  if (/^mcp/.test(n)) return { kind: 'mcp' };
  if (/todo/.test(n)) return { kind: 'todo' };
  if (/plan/.test(n)) return { kind: 'plan' };
  return { kind: 'other' };
}
