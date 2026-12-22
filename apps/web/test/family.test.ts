import { describe, it, expect } from 'vitest';
import type { ThreadSummary } from '@coursedock/contracts';
import { branchPointId, familyOf, familyTree } from '../src/chat/family.ts';

const thread = (over: Partial<ThreadSummary> & { id: number }): ThreadSummary => ({
  title: `T${over.id}`, createdAt: '2026-09-01 00:00:00', updatedAt: '2026-09-01 00:00:00', pinned: false, archived: false, running: false,
  visibility: 'private', institute: null, instituteLabel: null, author: null, pinnedGlobal: false, locked: false, replyCount: 0, excerpt: null,
  permissions: { post: true, rename: true, moderate: false, delete: true, branch: true }, announcement: null, assignment: null, branch: null, branchCount: 0,
  ...over,
});
const branchOf = (id: number, rootId: number, updatedAt = '2026-09-01 00:00:00') => thread({ id, updatedAt, branch: { rootId, rootTitle: `T${rootId}`, inheritedCount: 2, inheritedFromTitle: `T${rootId}` } });

describe('familyTree', () => {
  it('nests branches under their root and dates the family by its latest member', () => {
    const items = [branchOf(3, 1, '2026-09-20 10:00:00'), thread({ id: 2, updatedAt: '2026-09-15 00:00:00' }), thread({ id: 1, updatedAt: '2026-09-02 00:00:00', branchCount: 1 })];
    const tree = familyTree(items);
    expect(tree.map((f) => [f.root.id, f.branches.map((b) => b.id), f.latest])).toEqual([[2, [], '2026-09-15 00:00:00'], [1, [3], '2026-09-20 10:00:00']]);
  });
  it('lets a branch stand alone when its root is not in the list', () => {
    const tree = familyTree([branchOf(3, 1)]);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.root.id).toBe(3);
    expect(tree[0]!.branches).toEqual([]);
  });
});

describe('familyOf', () => {
  it('returns the root first and every branch of it, including the thread itself when the list lacks it', () => {
    const all = [branchOf(4, 1), thread({ id: 1 }), branchOf(3, 1), thread({ id: 2 })];
    expect(familyOf(all, all[2]!).map((t) => t.id)).toEqual([1, 3, 4]);
    expect(familyOf(all, all[1]!).map((t) => t.id)).toEqual([1, 3, 4]);
    expect(familyOf([], branchOf(9, 1)).map((t) => t.id)).toEqual([9]);
    expect(familyOf(all, all[3]!).map((t) => t.id)).toEqual([2]);
  });
});

describe('branchPointId', () => {
  it('finds the last inherited message, where the divider goes', () => {
    expect(branchPointId([{ id: 1, inherited: true }, { id: 2, inherited: true }, { id: 3 }])).toBe(2);
    expect(branchPointId([{ id: 1, inherited: true }])).toBe(1);
    expect(branchPointId([{ id: 1 }, { id: 2 }])).toBeNull();
    expect(branchPointId([])).toBeNull();
  });
});
