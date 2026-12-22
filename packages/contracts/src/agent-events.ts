import { z } from 'zod';

/**
 * The harness-neutral event vocabulary. Every agent adapter (Codex app-server,
 * Claude Code stream-json, Kimi CLI print mode) is normalised into this stream
 * before anything else in the system sees it: the chat orchestrator persists it,
 * the SSE layer forwards it to the browser, and the web client maps it onto
 * assistant-ui message parts. Adding a harness must never require a UI change.
 */

export const HarnessIdSchema = z.enum(['codex', 'claude-code', 'kimi']);
export type HarnessId = z.infer<typeof HarnessIdSchema>;

export const ToolKindSchema = z.enum([
  'command',
  'file_change',
  'read',
  'search',
  'web_search',
  'mcp',
  'image_view',
  'plan',
  'todo',
  'other',
]);
export type ToolKind = z.infer<typeof ToolKindSchema>;

export const FileChangeSchema = z.object({
  path: z.string(),
  kind: z.enum(['add', 'delete', 'update']),
  diff: z.string(),
  movePath: z.string().nullable().optional(),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ToolInputSchema = z.object({
  command: z.string().optional(),
  cwd: z.string().optional(),
  path: z.string().optional(),
  query: z.string().optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
  changes: z.array(FileChangeSchema).optional(),
  args: z.unknown().optional(),
});
export type ToolInput = z.infer<typeof ToolInputSchema>;

export const ToolOutputSchema = z.object({
  text: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  changes: z.array(FileChangeSchema).optional(),
  error: z.string().optional(),
});
export type ToolOutput = z.infer<typeof ToolOutputSchema>;

export const ToolStatusSchema = z.enum(['completed', 'failed', 'declined']);
export type ToolStatus = z.infer<typeof ToolStatusSchema>;

export const UserInputQuestionSchema = z.object({
  id: z.string(),
  header: z.string().optional(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).nullable(),
  allowFreeText: z.boolean().default(true),
  secret: z.boolean().default(false),
});
export type UserInputQuestion = z.infer<typeof UserInputQuestionSchema>;

export const TurnEndStatusSchema = z.enum([
  'completed',
  'cancelled',
  'failed',
  'timed_out',
  'quota_interrupted',
]);
export type TurnEndStatus = z.infer<typeof TurnEndStatusSchema>;

export const AgentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('turn_started'), harness: HarnessIdSchema, model: z.string() }),
  z.object({ type: z.literal('text_delta'), delta: z.string() }),
  z.object({ type: z.literal('reasoning_delta'), delta: z.string() }),
  z.object({
    type: z.literal('tool_started'),
    toolCallId: z.string(),
    kind: ToolKindSchema,
    title: z.string(),
    input: ToolInputSchema,
  }),
  z.object({
    type: z.literal('tool_delta'),
    toolCallId: z.string(),
    outputDelta: z.string().optional(),
    changes: z.array(FileChangeSchema).optional(),
  }),
  z.object({
    type: z.literal('tool_completed'),
    toolCallId: z.string(),
    status: ToolStatusSchema,
    output: ToolOutputSchema.optional(),
  }),
  z.object({ type: z.literal('usage'), usage: TokenUsageSchema }),
  z.object({
    type: z.literal('user_input_request'),
    requestId: z.string(),
    questions: z.array(UserInputQuestionSchema),
  }),
  z.object({
    type: z.literal('notice'),
    level: z.enum(['info', 'warning']),
    message: z.string(),
  }),
  z.object({
    type: z.literal('turn_completed'),
    status: TurnEndStatusSchema,
    error: z.string().optional(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;

/**
 * Persisted shape of an assistant message: the ordered parts the timeline was
 * built from, so a reloaded chat renders exactly what the student watched live.
 */
export const MessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('reasoning'), text: z.string() }),
  z.object({
    type: z.literal('tool'),
    toolCallId: z.string(),
    kind: ToolKindSchema,
    title: z.string(),
    input: ToolInputSchema,
    status: z.enum(['running', 'completed', 'failed', 'declined']),
    output: ToolOutputSchema.optional(),
  }),
]);
export type MessagePart = z.infer<typeof MessagePartSchema>;
export const MessagePartsSchema = z.array(MessagePartSchema);
