import { MESSAGE_EDIT_WINDOW_MS, isDiscussion, type ThreadVisibility } from '@coursedock/contracts';
import type { Actor } from '../auth/actor.ts';

/**
 * One place answers "may this actor do this to that". Routes call it with the
 * resource they loaded; there is no rank-only middleware to forget a scope check
 * behind. Cross-institute lookups return `notFound` so a TA cannot probe another
 * institute's roster, matching v1's 404-not-403 rule.
 */
export type Decision = 'allow' | 'forbidden' | 'notFound';

export type ThreadResource = {
  kind: 'thread';
  ownerId: number;
  visibility: ThreadVisibility;
  /** The institute whose TAs a question is for; null unless `visibility` is `institute`. */
  institute: string | null;
  /** The project group a `group` chat is shared with, and whether the actor is currently one of its members. */
  groupId: number | null;
  member: boolean;
  locked: boolean;
  /** A course admin opened or moderated it. A course-level decision outranks the institute it lands in, so a TA may not undo it. */
  adminTouched: boolean;
  /** A course admin replied in it, so deleting the thread would destroy that reply too. */
  adminReplied: boolean;
};
export type MessageResource = {
  kind: 'message';
  thread: ThreadResource;
  /** The sender; null for the AI. */
  authorId: number | null;
  /** Milliseconds since it was posted, for the author's edit window. */
  ageMs: number;
  /** A course admin wrote, endorsed or deleted it. */
  adminTouched: boolean;
};
export type InstituteResource = { kind: 'institute'; institute: string | null };
export type StudentResource = { kind: 'student'; userId: number; institute: string | null; isStaff: boolean };
/** A Library item as loaded for the acting user, so visibility was already decided by the lookup. */
export type LibraryItemResource = { kind: 'library_item'; ownerId: number; scope: 'course' | 'personal' };
/**
 * An announcement as loaded (or as about to be published). `institutes` lists the
 * institutes its audience is confined to; null when it spans the course
 * (everyone, or people from several institutes), which only admins may address.
 */
export type AnnouncementResource = { kind: 'announcement'; authorId: number; institutes: string[] | null };
/** A project group as loaded for the acting user: who created it (null once staff manage it) and whether the actor is in it. */
export type GroupResource = { kind: 'group'; createdBy: number | null; member: boolean };
export type Resource = ThreadResource | MessageResource | InstituteResource | StudentResource | LibraryItemResource | AnnouncementResource | GroupResource;

export type Action =
  | 'thread.read'
  /** Add a message. */
  | 'thread.post'
  | 'thread.rename'
  /** Pin for everyone or lock. */
  | 'thread.moderate'
  | 'thread.delete'
  /** Change one's own discussion message, within the edit window. */
  | 'message.edit'
  | 'message.delete'
  /** The instructor's "good answer" mark. */
  | 'message.endorse'
  | 'usage.read'
  | 'usage.read_all'
  | 'student.read'
  | 'config.read'
  /** Add, rename or delete Course info tabs. */
  | 'course_info.write'
  /** Add shared (course) Library items and slides. */
  | 'library.publish'
  /** Rename or delete a Library item. Switching one on or off needs only visibility. */
  | 'library.manage'
  /** See the published list and the audience picker (course staff). */
  | 'announcement.list'
  /** Publish to the given audience: admins anywhere, institute TAs within their institute. */
  | 'announcement.publish'
  /** Open one announcement's details and replies as staff. */
  | 'announcement.read'
  /** Pin, archive or retract: admins any, institute TAs only what they published. */
  | 'announcement.manage'
  /** Create, edit, publish, close, archive or delete an assignment, and grant extensions. */
  | 'assignment.manage'
  /** See who received an assignment and open their submissions; institute TAs see their institute's students only (per-row `student.read`). */
  | 'assignment.review'
  /** Download submissions as a bundle and upload scores: the same people as `assignment.review`, scoped per student the same way. */
  | 'assignment.grade'
  /**
   * Let students see their scores, or take that back. The resource is the institute released
   * (null: the whole course). Admins release anywhere; an institute TA only for their institute.
   */
  | 'assignment.release_grades'
  /** Make and revoke one's own API keys for the grading API: course staff. */
  | 'api_key.manage'
  /** Create, edit, publish, open, close or delete an exam, see its bank with the keys, and reset a student's attempt. */
  | 'exam.manage'
  /** Watch an exam and download its results; institute TAs see their institute's students only (per-row `student.read`). */
  | 'exam.review'
  /** Start a project group. Anyone with an institute; admins always (the institute rule is checked on membership, not here). */
  | 'group.create'
  /** Delete a group and its shared chats: its creator or an admin. */
  | 'group.delete'
  /** Invite a classmate: any current member. */
  | 'group.invite'
  /** Leave: any current member. */
  | 'group.leave'
  /** Add or remove members directly and list every group: admins. */
  | 'group.manage';

const withinInstitute = (actor: Actor, r: AnnouncementResource) =>
  actor.institute !== null && r.institutes !== null && r.institutes.length > 0 && r.institutes.every((i) => i === actor.institute);

/**
 * A private chat has one reader. A group chat has the group's current members
 * (opening it keeps no back door once the opener leaves, as in v1). A public
 * post has the whole course. An institute question has that institute and the admins.
 */
function readThread(actor: Actor, t: ThreadResource): Decision {
  switch (t.visibility) {
    case 'private':
      return t.ownerId === actor.id ? 'allow' : 'notFound';
    case 'group':
      return t.member ? 'allow' : 'notFound';
    case 'course':
      return 'allow';
    case 'institute':
      return actor.role === 'admin' || (actor.institute !== null && actor.institute === t.institute) ? 'allow' : 'notFound';
  }
}

/** Admins moderate every discussion; an institute TA moderates the queue their own institute bounds, and nothing course-wide. Group chats are not moderated. */
const moderates = (actor: Actor, t: ThreadResource) =>
  (t.visibility === 'course' || t.visibility === 'institute') &&
  (actor.role === 'admin' || (actor.role === 'institute_ta' && t.visibility === 'institute' && t.institute === actor.institute));

/**
 * The moderation decision on a thread or one of its messages. `adminTouched`
 * is the provenance of the target: a TA may act freely inside their queue except
 * where a course admin already acted, which only an admin may change.
 */
function moderate(actor: Actor, t: ThreadResource, adminTouched: boolean): Decision {
  const read = readThread(actor, t);
  if (read !== 'allow') return read;
  if (!moderates(actor, t)) return 'forbidden';
  if (actor.role === 'admin') return 'allow';
  return adminTouched ? 'forbidden' : 'allow';
}

export function authorize(actor: Actor, action: Action, resource?: Resource): Decision {
  switch (action) {
    case 'thread.read': {
      if (resource?.kind !== 'thread') return 'forbidden';
      return readThread(actor, resource);
    }
    case 'thread.post': {
      if (resource?.kind !== 'thread') return 'forbidden';
      const read = readThread(actor, resource);
      if (read !== 'allow') return read;
      return resource.locked && !moderates(actor, resource) ? 'forbidden' : 'allow';
    }
    case 'thread.rename': {
      if (resource?.kind !== 'thread') return 'forbidden';
      const read = readThread(actor, resource);
      if (read !== 'allow') return read;
      if (resource.ownerId === actor.id) return 'allow';
      // A group chat belongs to the group: any member may name it.
      if (resource.visibility === 'group') return 'allow';
      return moderate(actor, resource, resource.adminTouched);
    }
    case 'thread.moderate': {
      if (resource?.kind !== 'thread') return 'forbidden';
      return moderate(actor, resource, resource.adminTouched);
    }
    case 'thread.delete': {
      if (resource?.kind !== 'thread') return 'forbidden';
      const read = readThread(actor, resource);
      if (read !== 'allow') return read;
      // A group chat is shared history: only an admin (who must be a member to see it) deletes one, as in v1;
      // the group's creator removes it with the group instead.
      if (resource.visibility === 'group') return actor.role === 'admin' ? 'allow' : 'forbidden';
      // Authors delete their own posts at any time, as in v1; staff follow the moderation rule,
      // where an admin's reply protects the whole thread because deleting it destroys that reply.
      if (resource.ownerId === actor.id) return 'allow';
      return moderate(actor, resource, resource.adminTouched || resource.adminReplied);
    }
    case 'message.edit': {
      if (resource?.kind !== 'message') return 'forbidden';
      const read = readThread(actor, resource.thread);
      if (read !== 'allow') return read;
      // Editing and deleting messages exist in discussions only (v1's rule): a group chat is an AI transcript.
      if (!isDiscussion(resource.thread.visibility)) return 'forbidden';
      return resource.authorId === actor.id && resource.ageMs <= MESSAGE_EDIT_WINDOW_MS ? 'allow' : 'forbidden';
    }
    case 'message.delete': {
      if (resource?.kind !== 'message') return 'forbidden';
      const read = readThread(actor, resource.thread);
      if (read !== 'allow') return read;
      if (!isDiscussion(resource.thread.visibility)) return 'forbidden';
      if (resource.authorId === actor.id && resource.ageMs <= MESSAGE_EDIT_WINDOW_MS) return 'allow';
      return moderate(actor, resource.thread, resource.adminTouched);
    }
    case 'message.endorse': {
      if (resource?.kind !== 'message') return 'forbidden';
      return moderate(actor, resource.thread, resource.adminTouched);
    }
    case 'usage.read_all':
    case 'config.read':
    case 'course_info.write':
    case 'library.publish':
      return actor.role === 'admin' ? 'allow' : 'forbidden';
    case 'usage.read': {
      if (actor.role === 'admin') return 'allow';
      if (resource?.kind !== 'institute') return 'forbidden';
      if (actor.role === 'institute_ta' && resource.institute === actor.institute) return 'allow';
      return 'forbidden';
    }
    case 'student.read': {
      if (resource?.kind !== 'student') return 'forbidden';
      if (actor.role === 'admin') return 'allow';
      if (actor.role !== 'institute_ta') return 'forbidden';
      if (resource.institute !== actor.institute) return 'notFound';
      if (resource.isStaff) return 'forbidden';
      return 'allow';
    }
    case 'library.manage': {
      if (resource?.kind !== 'library_item') return 'forbidden';
      // Personal items belong to their uploader alone; shared items are the course admins'.
      if (resource.scope === 'personal') return resource.ownerId === actor.id ? 'allow' : 'forbidden';
      return actor.role === 'admin' ? 'allow' : 'forbidden';
    }
    case 'announcement.list':
      return actor.role === 'admin' || actor.role === 'institute_ta' ? 'allow' : 'forbidden';
    case 'announcement.publish': {
      if (resource?.kind !== 'announcement') return 'forbidden';
      if (actor.role === 'admin') return 'allow';
      if (actor.role !== 'institute_ta') return 'forbidden';
      return withinInstitute(actor, resource) ? 'allow' : 'forbidden';
    }
    case 'announcement.read':
    case 'announcement.manage': {
      if (resource?.kind !== 'announcement') return 'forbidden';
      if (actor.role === 'admin') return 'allow';
      if (actor.role !== 'institute_ta') return 'forbidden';
      // Cross-institute announcements do not exist for a TA, matching the 404 rule elsewhere.
      if (!withinInstitute(actor, resource)) return 'notFound';
      if (action === 'announcement.read') return 'allow';
      return resource.authorId === actor.id ? 'allow' : 'forbidden';
    }
    case 'assignment.manage':
    case 'exam.manage':
      return actor.role === 'admin' ? 'allow' : 'forbidden';
    case 'assignment.release_grades': {
      if (resource?.kind !== 'institute') return 'forbidden';
      if (actor.role === 'admin') return 'allow';
      if (actor.role !== 'institute_ta') return 'forbidden';
      return resource.institute !== null && resource.institute === actor.institute ? 'allow' : 'forbidden';
    }
    case 'assignment.review':
    case 'assignment.grade':
    case 'api_key.manage':
    case 'exam.review':
      return actor.role === 'admin' || actor.role === 'institute_ta' ? 'allow' : 'forbidden';
    case 'group.create':
      return actor.role === 'admin' || actor.institute !== null ? 'allow' : 'forbidden';
    case 'group.delete': {
      if (resource?.kind !== 'group') return 'forbidden';
      return actor.role === 'admin' || (resource.createdBy !== null && resource.createdBy === actor.id) ? 'allow' : 'forbidden';
    }
    case 'group.invite':
    case 'group.leave': {
      if (resource?.kind !== 'group') return 'forbidden';
      return resource.member ? 'allow' : 'forbidden';
    }
    case 'group.manage':
      return actor.role === 'admin' ? 'allow' : 'forbidden';
  }
}

export const can = (actor: Actor, action: Action, resource?: Resource) => authorize(actor, action, resource) === 'allow';
