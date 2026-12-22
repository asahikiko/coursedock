import type { Actor } from '../auth/actor.ts';
import type { McpServerSpec } from '../harness/types.ts';

/**
 * A connector is a third-party integration a user links to their account
 * (GitHub today). It owns its credentials server-side and contributes to a
 * turn without ever handing the sandbox a long-lived secret: it can swap the
 * workspace for a checkout, add MCP servers, append instructions, and run a
 * hook after the harness finishes (commit and push, for instance).
 */
export type ConnectorStatus = {
  id: string;
  label: string;
  /** Whether the operator configured the integration on this server. */
  configured: boolean;
  detail?: string;
};

/** For course staff: the student repositories their linked account reads for grading (GitHub). */
export type StaffAccess = {
  role: 'admin' | 'institute_ta';
  institute: string | null;
  /** Repositories granted so far; an organisation owner needs none. */
  repositories: number;
  orgOwner: boolean;
};

export type ConnectorAccount = {
  connector: string;
  externalId: string;
  handle: string;
  avatarUrl: string | null;
  state: string;
  linkedAt: string;
  checkedAt: string | null;
  lastError: string | null;
  /** Null for a student, or when the connector has no notion of staff access. */
  staffAccess?: StaffAccess | null;
};

export type TurnContribution = {
  /** Host directory to mount as the workspace instead of the chat's default one. */
  workspaceDir?: string;
  mcpServers?: Record<string, McpServerSpec>;
  /** Appended to the course instructions for this turn. */
  instructions?: string;
  /** Runs after the harness exits, whatever the outcome. May return a student-visible notice. */
  afterTurn?: (outcome: { status: string }) => Promise<{ notice?: string } | void>;
};

export interface Connector {
  readonly id: string;
  readonly label: string;
  status(): ConnectorStatus;
  accountFor(userId: number): ConnectorAccount | null;
  /** Begin linking: returns the URL to redirect the browser to. */
  connectUrl(actor: Actor, callbackUrl: string): string;
  /** Finish linking from the provider's redirect. Returns a short result code for the UI. */
  handleCallback(query: Record<string, string>, callbackUrl: string): Promise<string>;
  refresh(userId: number): Promise<ConnectorAccount | null>;
  /** Forget the link; may take back what the link granted (a promise when it does). */
  disconnect(userId: number): void | Promise<void>;
  /**
   * Called at the start of every turn (and again after a restart); null when this
   * connector has nothing to add. `relay` is how the sandbox reaches the server:
   * an MCP server mounted on the relay is addressed as `${relay.baseUrl}/mcp/<name>`
   * with `Authorization: Bearer ${relay.token}`.
   */
  prepareTurn(input: { actor: Actor; chatId: number; relay: { baseUrl: string; token: string } }): Promise<TurnContribution | null>;
  /**
   * The host directory a turn in this chat would get as its workspace, without
   * preparing anything (no network, no git): the Workspace panel lists, sizes
   * and deletes in the same folder the turn is measured in. Null when the chat
   * stays on its own workspace.
   */
  workspaceDir?(actor: Actor, chatId: number): string | null;
  /**
   * Whether `commitSha` exists in `fullName` on the hosting service. `unavailable`
   * means the service could not be asked (not configured, or unreachable), which
   * is not the same as the commit being absent.
   */
  verifyCommit?(input: { fullName: string; commitSha: string }): Promise<'found' | 'missing' | 'unavailable'>;
}
