import { isDiscussion, type ThreadSummary } from '@coursedock/contracts';

/** Discussions live under their board so the sidebar highlights where the reader is. */
export const boardPath = (visibility: 'course' | 'institute') => (visibility === 'course' ? '/posts' : '/ask-ta');

/** Private and group chats open from the sidebar at /chat; discussions under their board. */
export const threadPath = (t: Pick<ThreadSummary, 'id' | 'visibility'>) =>
  isDiscussion(t.visibility) ? `${boardPath(t.visibility as 'course' | 'institute')}/${t.id}` : `/chat/${t.id}`;
