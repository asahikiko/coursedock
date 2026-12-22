import type { UserInputQuestion } from '@coursedock/contracts';
import type { Actor } from '../auth/actor.ts';

/**
 * What a running turn exposes to server-side tools that act on the student's
 * behalf (the GitHub MCP server, for one). A tool call arrives at the relay
 * with the attempt's grant token; the grant names the attempt, and this
 * registry turns that into the student, the chat, and the hooks the tool may
 * use: ask the student a question in the browser, or restart the reply in a
 * different workspace after a repository switch.
 */
export type AttemptContext = {
  attemptId: string;
  actor: Actor;
  chatId: number;
  /** The student's message that started this turn. */
  prompt: string;
  /** Blocks until the student answers in the browser (or the question expires). */
  askUser: (questions: UserInputQuestion[]) => Promise<Record<string, string[]>>;
  /**
   * Stop the current harness process and start it again, in the workspace the
   * connectors now provide, with `receipt` added to the prompt so the model does
   * not repeat what it already did. Returns false when no more restarts are allowed.
   */
  requestRestart: (receipt: string) => boolean;
};

export class AttemptRegistry {
  private byId = new Map<string, AttemptContext>();
  register(ctx: AttemptContext) { this.byId.set(ctx.attemptId, ctx); }
  unregister(attemptId: string) { this.byId.delete(attemptId); }
  get(attemptId: string): AttemptContext | null { return this.byId.get(attemptId) ?? null; }
}
