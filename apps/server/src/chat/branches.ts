import type { AppDeps } from '../deps.ts';
import type { ChatRow } from '../db/threads.ts';

/**
 * Branches: v1's "Branch in new chat". A student forks a private chat at one
 * of its AI replies into a new chat that inherits the conversation through
 * that reply and continues on its own. A family is one level deep (branching
 * a branch makes a sibling under the same root), and every member shares the
 * root's workspace, repository binding, assignment and announcement context,
 * so a branch is another line of work on the same project folder. Turns are
 * serialized across a family because the workspace is one directory.
 */

/** The chat whose workspace, repository and context a thread uses: itself, or the root it was branched from. */
export function familyRoot(deps: AppDeps, thread: ChatRow): ChatRow {
  if (thread.parent_chat_id === null) return thread;
  // An orphan (its root gone from a v1-era database without the cascade) stands on its own.
  return deps.threads.get(thread.parent_chat_id) ?? thread;
}

/** Every chat of a family, root first. */
export function familyIds(deps: AppDeps, root: ChatRow): number[] {
  return [root.id, ...deps.threads.branchIds(root.id)];
}

/** The attempt running anywhere in the thread's family, since all of it shares one workspace. */
export function familyRunning(deps: AppDeps, thread: ChatRow): string | null {
  for (const id of familyIds(deps, familyRoot(deps, thread))) {
    const attempt = deps.broker.runningForChat(id);
    if (attempt) return attempt;
  }
  return null;
}

/** `familyRunning` for callers that hold only a chat id (repository and submission checks). */
export function familyRunningById(deps: AppDeps, chatId: number): string | null {
  const thread = deps.threads.get(chatId);
  return thread ? familyRunning(deps, thread) : deps.broker.runningForChat(chatId);
}

/** Why a thread cannot be branched, or null when it can. Only a private chat with an AI conversation can. */
export function branchRefusal(thread: Pick<ChatRow, 'visibility' | 'announcement_id' | 'assignment_id' | 'announcement_ai_enabled'> & { exam_id?: number | null }): string | null {
  // An exam paper is one line of questions and answers; a fork would be a second paper.
  if (thread.exam_id != null) return 'An exam chat cannot be branched.';
  // A branch family shares one workspace, which in a group chat belongs to one member; v1 refused for the same reason.
  if (thread.visibility === 'group') return 'Shared group chats cannot be branched.';
  if (thread.visibility !== 'private') return 'Public posts and questions for the human TAs cannot be branched.';
  if (thread.announcement_id !== null && thread.assignment_id === null && thread.announcement_ai_enabled === 0) {
    return 'This announcement takes replies for course staff; there is no AI conversation to branch.';
  }
  return null;
}

/** v1's default title: the branch point's first words (already reduced to plain text), or a running number when it has none. */
export function branchTitle(branchPointText: string, existingBranches: number): string {
  const summary = branchPointText.slice(0, 45).trim();
  return summary ? `Branch: ${summary}` : `Branch ${existingBranches + 1}`;
}
