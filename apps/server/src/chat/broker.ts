import type { TurnStreamEvent } from '@coursedock/contracts';

type Subscriber = (event: TurnStreamEvent, index: number) => void;

/**
 * Per-attempt event buffer with live subscribers. The POST that started the
 * turn streams from it, and a reconnecting tab can replay from an index, so a
 * closed laptop lid does not lose the reply.
 */
export class TurnBroker {
  private attempts = new Map<string, { chatId: number; userId: number; events: TurnStreamEvent[]; subs: Set<Subscriber>; done: boolean; abort: AbortController; sandboxed: boolean }>();
  private retention = 10 * 60 * 1000;

  /**
   * `sandboxed: false` is a reply that runs no container (an exam clarification): it streams and
   * can be stopped like any other, but is left out of the counts that ration sandboxes.
   */
  create(attemptId: string, chatId: number, userId: number, abort: AbortController, opts: { sandboxed?: boolean } = {}) {
    this.attempts.set(attemptId, { chatId, userId, events: [], subs: new Set(), done: false, abort, sandboxed: opts.sandboxed ?? true });
  }
  publish(attemptId: string, event: TurnStreamEvent) {
    const a = this.attempts.get(attemptId);
    if (!a || a.done) return;
    a.events.push(event);
    const index = a.events.length - 1;
    for (const s of a.subs) { try { s(event, index); } catch { /* dead subscriber */ } }
  }
  end(attemptId: string) {
    const a = this.attempts.get(attemptId);
    if (!a) return;
    a.done = true;
    a.subs.clear();
    setTimeout(() => this.attempts.delete(attemptId), this.retention).unref();
  }
  subscribe(attemptId: string, fromIndex: number, fn: Subscriber): (() => void) | null {
    const a = this.attempts.get(attemptId);
    if (!a) return null;
    for (let i = fromIndex; i < a.events.length; i++) fn(a.events[i]!, i);
    if (a.done) return () => {};
    a.subs.add(fn);
    return () => a.subs.delete(fn);
  }
  isDone(attemptId: string) {
    return this.attempts.get(attemptId)?.done ?? true;
  }
  get(attemptId: string) {
    return this.attempts.get(attemptId) ?? null;
  }
  runningForChat(chatId: number): string | null {
    for (const [id, a] of this.attempts) if (a.chatId === chatId && !a.done) return id;
    return null;
  }
  runningForUser(userId: number): number {
    let n = 0;
    for (const a of this.attempts.values()) if (a.userId === userId && !a.done && a.sandboxed) n++;
    return n;
  }
  runningTotal(): number {
    let n = 0;
    for (const a of this.attempts.values()) if (!a.done && a.sandboxed) n++;
    return n;
  }
  cancel(attemptId: string) {
    this.attempts.get(attemptId)?.abort.abort();
  }
}
