/** Account-scoped notification fan-out for the /api/events SSE stream: ids only, clients refetch. */
export type BusEvent = { type: string; [k: string]: unknown };
type Listener = (event: BusEvent) => void;

/** What a connection knows about its account, so an audience can be matched without a database lookup. */
export type ListenerScope = { institute: string | null; admin: boolean };
/** Everyone signed in, or one institute's people plus the course admins, who read every institute's queue. */
export type Audience = 'all' | { institute: string };

export class EventBus {
  private listeners = new Map<number, Set<{ fn: Listener; scope: ListenerScope }>>();
  subscribe(userId: number, fn: Listener, scope: ListenerScope = { institute: null, admin: false }): () => void {
    let set = this.listeners.get(userId);
    if (!set) this.listeners.set(userId, (set = new Set()));
    const entry = { fn, scope };
    set.add(entry);
    return () => {
      set!.delete(entry);
      if (!set!.size) this.listeners.delete(userId);
    };
  }
  emit(userId: number, event: BusEvent) {
    for (const { fn } of this.listeners.get(userId) ?? []) {
      try { fn(event); } catch { /* a dead listener must not break the others */ }
    }
  }
  broadcast(event: BusEvent, audience: Audience) {
    for (const set of this.listeners.values()) {
      for (const { fn, scope } of set) {
        if (audience !== 'all' && !scope.admin && scope.institute !== audience.institute) continue;
        try { fn(event); } catch { /* as above */ }
      }
    }
  }
}
