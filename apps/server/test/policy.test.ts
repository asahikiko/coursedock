import { describe, it, expect } from 'vitest';
import { MESSAGE_EDIT_WINDOW_MS, mentionsAi } from '@coursedock/contracts';
import { authorize, type MessageResource, type ThreadResource } from '../src/policy/authorize.ts';
import type { Actor } from '../src/auth/actor.ts';

const actor = (over: Partial<Actor>): Actor => ({ id: 1, email: 'a@x', displayName: 'a', role: 'student', institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed', avatar: null, ...over });
const thread = (over: Partial<ThreadResource>): ThreadResource => ({ kind: 'thread', ownerId: 1, visibility: 'private', institute: null, groupId: null, member: false, locked: false, adminTouched: false, adminReplied: false, ...over });
const message = (t: ThreadResource, over: Partial<MessageResource>): MessageResource => ({ kind: 'message', thread: t, authorId: 1, ageMs: 0, adminTouched: false, ...over });

const student = actor({});
const classmate = actor({ id: 2 });
const northStudent = actor({ id: 3, institute: 'north', instituteLabel: 'NORTH' });
const ta = actor({ id: 4, role: 'institute_ta' });
const northTa = actor({ id: 5, role: 'institute_ta', institute: 'north', instituteLabel: 'NORTH' });
const admin = actor({ id: 6, role: 'admin', institute: null, instituteLabel: null });

describe('authorize', () => {
  it('lets only the owner read a private thread, hiding others as not found', () => {
    expect(authorize(student, 'thread.read', thread({}))).toBe('allow');
    expect(authorize(classmate, 'thread.read', thread({}))).toBe('notFound');
    expect(authorize(admin, 'thread.read', thread({}))).toBe('notFound');
  });
  it('scopes institute usage to the TA institute and lets admins see all', () => {
    expect(authorize(actor({ role: 'institute_ta' }), 'usage.read', { kind: 'institute', institute: 'demo' })).toBe('allow');
    expect(authorize(actor({ role: 'institute_ta' }), 'usage.read', { kind: 'institute', institute: 'north' })).toBe('forbidden');
    expect(authorize(actor({ role: 'admin', institute: null }), 'usage.read', { kind: 'institute', institute: 'north' })).toBe('allow');
    expect(authorize(actor({ role: 'student' }), 'usage.read_all')).toBe('forbidden');
  });
  it('hides cross-institute students and protects staff from TAs', () => {
    const ta = actor({ role: 'institute_ta' });
    expect(authorize(ta, 'student.read', { kind: 'student', userId: 5, institute: 'demo', isStaff: false })).toBe('allow');
    expect(authorize(ta, 'student.read', { kind: 'student', userId: 5, institute: 'north', isStaff: false })).toBe('notFound');
    expect(authorize(ta, 'student.read', { kind: 'student', userId: 5, institute: 'demo', isStaff: true })).toBe('forbidden');
  });
});

describe('grading', () => {
  it('lets course staff grade and hold API keys, students neither', () => {
    for (const action of ['assignment.grade', 'api_key.manage'] as const) {
      expect(authorize(admin, action)).toBe('allow');
      expect(authorize(ta, action)).toBe('allow');
      expect(authorize(northTa, action)).toBe('allow');
      expect(authorize(student, action)).toBe('forbidden');
    }
  });
  it('lets admins release grades anywhere and an institute TA only to their own institute', () => {
    const demo = { kind: 'institute', institute: 'demo' } as const;
    const everyone = { kind: 'institute', institute: null } as const;
    expect(authorize(admin, 'assignment.release_grades', demo)).toBe('allow');
    expect(authorize(admin, 'assignment.release_grades', everyone)).toBe('allow');
    expect(authorize(ta, 'assignment.release_grades', demo)).toBe('allow');
    expect(authorize(ta, 'assignment.release_grades', everyone)).toBe('forbidden');
    expect(authorize(northTa, 'assignment.release_grades', demo)).toBe('forbidden');
    expect(authorize(student, 'assignment.release_grades', demo)).toBe('forbidden');
    expect(authorize(admin, 'assignment.release_grades')).toBe('forbidden');
  });
});

describe('discussions', () => {
  const post = thread({ visibility: 'course' });
  const question = thread({ visibility: 'institute', institute: 'demo' });

  it('opens a public post to the whole course and an institute question to that institute plus admins', () => {
    for (const a of [student, classmate, northStudent, ta, northTa, admin]) expect(authorize(a, 'thread.read', post)).toBe('allow');
    for (const a of [student, classmate, ta, admin]) expect(authorize(a, 'thread.read', question)).toBe('allow');
    expect(authorize(northStudent, 'thread.read', question)).toBe('notFound');
    expect(authorize(northTa, 'thread.read', question)).toBe('notFound');
  });

  it('lets everyone post until a thread is locked, after which only its moderators may', () => {
    expect(authorize(classmate, 'thread.post', post)).toBe('allow');
    expect(authorize(classmate, 'thread.post', thread({ ...post, locked: true }))).toBe('forbidden');
    expect(authorize(ta, 'thread.post', thread({ ...post, locked: true }))).toBe('forbidden');
    expect(authorize(admin, 'thread.post', thread({ ...post, locked: true }))).toBe('allow');
    expect(authorize(ta, 'thread.post', thread({ ...question, locked: true }))).toBe('allow');
    expect(authorize(northTa, 'thread.post', thread({ ...question, locked: true }))).toBe('notFound');
  });

  it('gives admins every discussion and an institute TA only their own queue', () => {
    expect(authorize(admin, 'thread.moderate', post)).toBe('allow');
    expect(authorize(admin, 'thread.moderate', question)).toBe('allow');
    expect(authorize(ta, 'thread.moderate', post)).toBe('forbidden');
    expect(authorize(ta, 'thread.moderate', question)).toBe('allow');
    expect(authorize(northTa, 'thread.moderate', question)).toBe('notFound');
    expect(authorize(student, 'thread.moderate', question)).toBe('forbidden');
    expect(authorize(admin, 'thread.moderate', thread({}))).toBe('notFound');
    expect(authorize(student, 'thread.moderate', thread({}))).toBe('forbidden');
  });

  it("stops a TA from undoing an admin's decision, which the admin can still change", () => {
    const touched = thread({ ...question, adminTouched: true });
    expect(authorize(ta, 'thread.moderate', touched)).toBe('forbidden');
    expect(authorize(admin, 'thread.moderate', touched)).toBe('allow');
    expect(authorize(ta, 'message.endorse', message(question, { adminTouched: true }))).toBe('forbidden');
    expect(authorize(ta, 'message.endorse', message(question, {}))).toBe('allow');
    expect(authorize(ta, 'message.delete', message(question, { authorId: 6, adminTouched: true }))).toBe('forbidden');
  });

  it('lets authors delete their posts, and an admin reply protects the thread from a TA', () => {
    expect(authorize(student, 'thread.delete', post)).toBe('allow');
    expect(authorize(classmate, 'thread.delete', post)).toBe('forbidden');
    expect(authorize(ta, 'thread.delete', post)).toBe('forbidden');
    expect(authorize(admin, 'thread.delete', post)).toBe('allow');
    expect(authorize(ta, 'thread.delete', question)).toBe('allow');
    expect(authorize(ta, 'thread.delete', thread({ ...question, adminReplied: true }))).toBe('forbidden');
    expect(authorize(admin, 'thread.delete', thread({ ...question, adminReplied: true }))).toBe('allow');
    expect(authorize(classmate, 'thread.delete', thread({}))).toBe('notFound');
  });

  it('gives authors a 15-minute window to edit or delete their own messages, and staff no edit at all', () => {
    const own = message(post, { authorId: 2 });
    expect(authorize(classmate, 'message.edit', own)).toBe('allow');
    expect(authorize(classmate, 'message.edit', { ...own, ageMs: MESSAGE_EDIT_WINDOW_MS + 1 })).toBe('forbidden');
    expect(authorize(classmate, 'message.delete', own)).toBe('allow');
    expect(authorize(classmate, 'message.delete', { ...own, ageMs: MESSAGE_EDIT_WINDOW_MS + 1 })).toBe('forbidden');
    expect(authorize(student, 'message.edit', own)).toBe('forbidden');
    expect(authorize(admin, 'message.edit', own)).toBe('forbidden');
    expect(authorize(admin, 'message.delete', { ...own, ageMs: MESSAGE_EDIT_WINDOW_MS + 1 })).toBe('allow');
    expect(authorize(ta, 'message.delete', { ...own, ageMs: MESSAGE_EDIT_WINDOW_MS + 1 })).toBe('forbidden');
    expect(authorize(ta, 'message.delete', message(question, { authorId: 2, ageMs: MESSAGE_EDIT_WINDOW_MS + 1 }))).toBe('allow');
    // The AI's replies have no author: only moderators remove them.
    expect(authorize(classmate, 'message.delete', message(post, { authorId: null }))).toBe('forbidden');
    expect(authorize(admin, 'message.delete', message(post, { authorId: null }))).toBe('allow');
  });

  it('keeps private chats out of the moderation and editing routes', () => {
    const own = message(thread({}), { authorId: 1 });
    expect(authorize(student, 'message.edit', own)).toBe('forbidden');
    expect(authorize(student, 'message.delete', own)).toBe('forbidden');
    expect(authorize(student, 'message.endorse', own)).toBe('forbidden');
    expect(authorize(admin, 'message.endorse', own)).toBe('notFound');
  });

  it('summons the AI on the mentions v1 recognised, and nothing else', () => {
    for (const s of ['@ai what is a manifold?', 'hey @ta, help', '@bot', 'ping @tabot please', 'Is this right, @AI?']) expect(mentionsAi(s)).toBe(true);
    for (const s of ['email me at ta@example.edu', 'the @aim of this', '@taboo', 'no mention here', '@tab']) expect(mentionsAi(s)).toBe(false);
  });
});

describe('project groups', () => {
  const groupChat = thread({ visibility: 'group', groupId: 7, member: true, ownerId: 2 });
  const left = thread({ ...groupChat, member: false });

  it('opens a group chat to current members only, hiding it from everyone else', () => {
    expect(authorize(student, 'thread.read', groupChat)).toBe('allow');
    expect(authorize(student, 'thread.read', left)).toBe('notFound');
    expect(authorize(admin, 'thread.read', left)).toBe('notFound');
    expect(authorize(student, 'thread.post', groupChat)).toBe('allow');
    expect(authorize(student, 'thread.rename', groupChat)).toBe('allow');
  });

  it('lets only an admin member delete a group chat, and nobody moderate or edit inside one', () => {
    expect(authorize(student, 'thread.delete', groupChat)).toBe('forbidden');
    expect(authorize(classmate, 'thread.delete', groupChat)).toBe('forbidden'); // the opener too
    expect(authorize(admin, 'thread.delete', groupChat)).toBe('allow');
    expect(authorize(admin, 'thread.moderate', groupChat)).toBe('forbidden');
    expect(authorize(ta, 'thread.moderate', groupChat)).toBe('forbidden');
    expect(authorize(student, 'message.edit', message(groupChat, {}))).toBe('forbidden');
    expect(authorize(admin, 'message.delete', message(groupChat, {}))).toBe('forbidden');
    expect(authorize(admin, 'message.endorse', message(groupChat, {}))).toBe('forbidden');
  });

  it('lets anyone with an institute start a group, members invite and leave, and creators or admins delete', () => {
    expect(authorize(student, 'group.create')).toBe('allow');
    expect(authorize(actor({ institute: null, instituteLabel: null }), 'group.create')).toBe('forbidden');
    expect(authorize(admin, 'group.create')).toBe('allow');
    const own = { kind: 'group' as const, createdBy: 1, member: true };
    const other = { kind: 'group' as const, createdBy: 2, member: true };
    const staffManaged = { kind: 'group' as const, createdBy: null, member: true };
    expect(authorize(student, 'group.delete', own)).toBe('allow');
    expect(authorize(student, 'group.delete', other)).toBe('forbidden');
    expect(authorize(student, 'group.delete', staffManaged)).toBe('forbidden');
    expect(authorize(admin, 'group.delete', other)).toBe('allow');
    expect(authorize(student, 'group.invite', other)).toBe('allow');
    expect(authorize(student, 'group.invite', { ...other, member: false })).toBe('forbidden');
    expect(authorize(student, 'group.leave', { ...other, member: false })).toBe('forbidden');
    expect(authorize(ta, 'group.manage')).toBe('forbidden');
    expect(authorize(admin, 'group.manage')).toBe('allow');
  });
});

describe('course pages', () => {
  it('reserves Course info edits and shared Library publishing to admins', () => {
    expect(authorize(actor({}), 'course_info.write')).toBe('forbidden');
    expect(authorize(actor({ role: 'institute_ta' }), 'course_info.write')).toBe('forbidden');
    expect(authorize(actor({ role: 'admin' }), 'course_info.write')).toBe('allow');
    expect(authorize(actor({ role: 'institute_ta' }), 'library.publish')).toBe('forbidden');
    expect(authorize(actor({ role: 'admin' }), 'library.publish')).toBe('allow');
  });
  it('lets owners manage personal items and only admins manage shared ones', () => {
    expect(authorize(actor({}), 'library.manage', { kind: 'library_item', ownerId: 1, scope: 'personal' })).toBe('allow');
    expect(authorize(actor({}), 'library.manage', { kind: 'library_item', ownerId: 2, scope: 'personal' })).toBe('forbidden');
    expect(authorize(actor({ role: 'admin' }), 'library.manage', { kind: 'library_item', ownerId: 2, scope: 'personal' })).toBe('forbidden');
    expect(authorize(actor({}), 'library.manage', { kind: 'library_item', ownerId: 1, scope: 'course' })).toBe('forbidden');
    expect(authorize(actor({ role: 'institute_ta' }), 'library.manage', { kind: 'library_item', ownerId: 1, scope: 'course' })).toBe('forbidden');
    expect(authorize(actor({ role: 'admin' }), 'library.manage', { kind: 'library_item', ownerId: 2, scope: 'course' })).toBe('allow');
    expect(authorize(actor({ role: 'admin' }), 'library.manage')).toBe('forbidden');
  });
});

describe('announcements', () => {
  const demo = { kind: 'announcement' as const, authorId: 7, institutes: ['demo'] };
  const course = { kind: 'announcement' as const, authorId: 7, institutes: null };
  it('lets course staff list and publish, students neither', () => {
    expect(authorize(actor({}), 'announcement.list')).toBe('forbidden');
    expect(authorize(actor({ role: 'institute_ta' }), 'announcement.list')).toBe('allow');
    expect(authorize(actor({ role: 'admin' }), 'announcement.list')).toBe('allow');
    expect(authorize(actor({}), 'announcement.publish', demo)).toBe('forbidden');
    expect(authorize(actor({ role: 'admin', institute: null }), 'announcement.publish', course)).toBe('allow');
  });
  it('confines institute TAs to audiences inside their institute', () => {
    const ta = actor({ role: 'institute_ta' });
    expect(authorize(ta, 'announcement.publish', demo)).toBe('allow');
    expect(authorize(ta, 'announcement.publish', course)).toBe('forbidden');
    expect(authorize(ta, 'announcement.publish', { ...demo, institutes: ['demo', 'north'] })).toBe('forbidden');
    expect(authorize(ta, 'announcement.publish', { ...demo, institutes: [] })).toBe('forbidden');
    expect(authorize(ta, 'announcement.read', demo)).toBe('allow');
    expect(authorize(ta, 'announcement.read', course)).toBe('notFound');
  });
  it('lets a TA manage only what they published; admins manage everything', () => {
    const ta = actor({ role: 'institute_ta', id: 7 });
    expect(authorize(ta, 'announcement.manage', demo)).toBe('allow');
    expect(authorize(ta, 'announcement.manage', { ...demo, authorId: 8 })).toBe('forbidden');
    expect(authorize(ta, 'announcement.manage', { ...course, authorId: 7 })).toBe('notFound');
    expect(authorize(actor({ role: 'admin' }), 'announcement.manage', { ...demo, authorId: 8 })).toBe('allow');
    expect(authorize(actor({ role: 'admin' }), 'announcement.manage')).toBe('forbidden');
  });
});

describe('assignments', () => {
  it('lets admins manage and staff review; students neither', () => {
    expect(authorize(actor({ role: 'admin' }), 'assignment.manage')).toBe('allow');
    expect(authorize(actor({ role: 'institute_ta' }), 'assignment.manage')).toBe('forbidden');
    expect(authorize(actor({}), 'assignment.manage')).toBe('forbidden');
    expect(authorize(actor({ role: 'admin' }), 'assignment.review')).toBe('allow');
    expect(authorize(actor({ role: 'institute_ta' }), 'assignment.review')).toBe('allow');
    expect(authorize(actor({}), 'assignment.review')).toBe('forbidden');
  });
});

describe('exams', () => {
  it('lets admins manage and staff watch; students neither', () => {
    expect(authorize(admin, 'exam.manage')).toBe('allow');
    expect(authorize(ta, 'exam.manage')).toBe('forbidden');
    expect(authorize(student, 'exam.manage')).toBe('forbidden');
    expect(authorize(admin, 'exam.review')).toBe('allow');
    expect(authorize(ta, 'exam.review')).toBe('allow');
    expect(authorize(student, 'exam.review')).toBe('forbidden');
  });
});
