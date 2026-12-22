import type { ChatMessage, ThreadSummary } from '@coursedock/contracts';

/**
 * Branch families in the browser. A branch is a private chat forked from
 * another at one of its AI replies (`ThreadSummary.branch` names the root).
 * The sidebar nests branches under their root, the chat page offers the
 * family as a switcher, and the transcript marks where the fork happened.
 */

/** A root with the branches forked from it. */
export type Family = {
  root: ThreadSummary;
  branches: ThreadSummary[];
  /** The latest activity anywhere in the family, so a root surfaces when one of its branches is used. */
  latest: string;
};

/**
 * Groups a list into families. A branch whose root is not in the list (archived
 * apart from it, filtered out by a search, gone) stands on its own line.
 */
export function familyTree(items: readonly ThreadSummary[]): Family[] {
  const ids = new Set(items.map((t) => t.id));
  const byRoot = new Map<number, ThreadSummary[]>();
  const roots: ThreadSummary[] = [];
  for (const t of items) {
    const rootId = t.branch && t.branch.rootId !== t.id && ids.has(t.branch.rootId) ? t.branch.rootId : null;
    if (rootId === null) roots.push(t);
    else byRoot.set(rootId, [...(byRoot.get(rootId) ?? []), t]);
  }
  return roots.map((root) => {
    const branches = byRoot.get(root.id) ?? [];
    return { root, branches, latest: [root, ...branches].map((t) => t.updatedAt).sort().at(-1)! };
  });
}

/** The family a thread belongs to among the threads the viewer holds, root first; the thread alone when nothing else is known. */
export function familyOf(threads: readonly ThreadSummary[], thread: ThreadSummary): ThreadSummary[] {
  const rootId = thread.branch?.rootId ?? thread.id;
  const members = threads.filter((t) => t.id === rootId || t.branch?.rootId === rootId);
  if (!members.some((t) => t.id === thread.id)) members.push(thread);
  return members.sort((a, b) => (a.id === rootId ? -1 : b.id === rootId ? 1 : a.id - b.id));
}

/** The id of the last message a branch inherited (where the "Branched here" divider goes), or null when nothing was inherited. */
export function branchPointId(messages: ReadonlyArray<Pick<ChatMessage, 'id' | 'inherited'>>): number | null {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.inherited) return messages[i]!.id;
  return null;
}
