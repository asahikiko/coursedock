import crypto from 'node:crypto';
import type { TokenUsage, WireApi } from '@coursedock/contracts';

/**
 * A grant is what a sandboxed agent holds instead of a provider key: a random
 * per-attempt token the relay swaps for the real credential. It carries the
 * routing decision (provider, upstream model, wire) and the hooks that meter
 * usage and enforce the budget on every upstream call.
 */
export type RelayGrant = {
  token: string;
  attemptId: string;
  userId: number;
  providerId: string;
  canonicalModel: string;
  upstreamModel: string;
  wire: WireApi;
  createdAt: number;
  /** Called with the usage of one upstream call; the orchestrator accumulates. */
  onUsage: (usage: TokenUsage) => void;
  /** Return null to allow, or a message to refuse the upstream call. */
  checkBudget: () => string | null;
  onUpstreamError?: (status: number, body: string) => void;
};

export class RelayGrants {
  private byToken = new Map<string, RelayGrant>();
  issue(grant: Omit<RelayGrant, 'token' | 'createdAt'>): RelayGrant {
    const token = `d8k_${crypto.randomBytes(24).toString('base64url')}`;
    const full: RelayGrant = { ...grant, token, createdAt: Date.now() };
    this.byToken.set(token, full);
    return full;
  }
  lookup(token: string): RelayGrant | null {
    return this.byToken.get(token) ?? null;
  }
  revoke(token: string) {
    this.byToken.delete(token);
  }
  size() {
    return this.byToken.size;
  }
}
