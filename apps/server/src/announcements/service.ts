import type { Announcement, AnnouncementAudience } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { authorize, type AnnouncementResource } from '../policy/authorize.ts';
import { nowIso } from '../db/index.ts';
import { parseAttendance, parseAudience, type AnnouncementAttachmentRow, type AnnouncementRow } from '../db/announcements.ts';

/** Distinct institute codes, or null when any account has no known institute (then only admins may address the set). */
function institutesOf(deps: AppDeps, affiliations: Array<string | null>): string[] | null {
  const codes = new Set<string>();
  for (const a of affiliations) {
    if (!a || !deps.config.institutes[a]) return null;
    codes.add(a);
  }
  return [...codes];
}

/** The policy view of an audience: which institutes it is confined to. */
export function audienceInstitutes(deps: AppDeps, audience: AnnouncementAudience): string[] | null {
  switch (audience.type) {
    case 'everyone':
      return null;
    case 'institutes':
      return audience.institutes.every((code) => deps.config.institutes[code]) ? audience.institutes : null;
    case 'groups':
      return institutesOf(deps, audience.groupIds.flatMap((id) => deps.announcements.activeMembersOf(id).map((m) => m.affiliation)));
    case 'users':
      return institutesOf(deps, audience.emails.map((email) => deps.users.findByEmail(email)?.affiliation ?? null));
  }
}

export function announcementResource(deps: AppDeps, row: AnnouncementRow): AnnouncementResource {
  return { kind: 'announcement', authorId: row.user_id, institutes: audienceInstitutes(deps, parseAudience(row.audience)) };
}

/**
 * Who receives an announcement: people who each get a private chat (`userIds`),
 * and project groups that each get one shared chat (`groups`, as v1 delivered
 * them). `institutes` is the policy view of the audience.
 */
export type ResolvedAudience = { userIds: number[]; groups: Array<{ id: number; memberIds: number[] }>; institutes: string[] | null; label: string };

/**
 * Turns an audience into the accounts that receive it. Disabled accounts never
 * receive anything; an address that resolves to no active account is an error
 * rather than a silent skip, as in v1.
 */
export function resolveRecipients(deps: AppDeps, audience: AnnouncementAudience): { ok: true; value: ResolvedAudience } | { ok: false; message: string } {
  switch (audience.type) {
    case 'everyone':
      return { ok: true, value: { userIds: deps.users.listActive().map((u) => u.id), groups: [], institutes: null, label: 'Everyone' } };
    case 'institutes': {
      const unknown = audience.institutes.filter((code) => !deps.config.institutes[code]);
      if (unknown.length) return { ok: false, message: `Unknown institute: ${unknown.join(', ')}.` };
      const userIds = audience.institutes.flatMap((code) => deps.users.listByInstitute(code).map((u) => u.id));
      return { ok: true, value: { userIds, groups: [], institutes: audience.institutes, label: audience.institutes.map((code) => deps.config.institutes[code]!.label).join(', ') } };
    }
    case 'groups': {
      const known = new Map(deps.announcements.groups().map((g) => [g.id, g.name]));
      const missing = audience.groupIds.filter((id) => !known.has(id));
      if (missing.length) return { ok: false, message: 'One of the groups no longer exists.' };
      // Kicked students keep their membership rows, so the roster here is the active members only (v1's rule).
      const groups = audience.groupIds.map((id) => ({ id, members: deps.announcements.activeMembersOf(id) }));
      const members = groups.flatMap((g) => g.members);
      return { ok: true, value: { userIds: [], groups: groups.map((g) => ({ id: g.id, memberIds: g.members.map((m) => m.id) })), institutes: institutesOf(deps, members.map((m) => m.affiliation)), label: `Groups: ${audience.groupIds.map((id) => known.get(id)!).join(', ')}` } };
    }
    case 'users': {
      const users = audience.emails.map((email) => ({ email, user: deps.users.findByEmail(email) }));
      const unknown = users.filter((u) => !u.user || u.user.disabled).map((u) => u.email);
      if (unknown.length) return { ok: false, message: `No active account for: ${unknown.join(', ')}.` };
      const n = users.length;
      return { ok: true, value: { userIds: users.map((u) => u.user!.id), groups: [], institutes: institutesOf(deps, users.map((u) => u.user!.affiliation)), label: n === 1 ? users[0]!.user!.email : `${n} people` } };
    }
  }
}

/** The label v1 stored with the audience when it has one; otherwise a label rebuilt from the audience. */
export function describeAudience(deps: AppDeps, row: AnnouncementRow, audience: AnnouncementAudience): string {
  try {
    const stored = row.audience ? (JSON.parse(row.audience) as { label?: unknown }).label : null;
    if (typeof stored === 'string' && stored.trim()) return stored.trim();
  } catch { /* fall through */ }
  switch (audience.type) {
    case 'everyone': return 'Everyone';
    case 'institutes': return audience.institutes.map((code) => deps.config.institutes[code]?.label ?? code.toUpperCase()).join(', ');
    case 'groups': return `${audience.groupIds.length} ${audience.groupIds.length === 1 ? 'group' : 'groups'}`;
    case 'users': return audience.emails.length === 1 ? audience.emails[0]! : `${audience.emails.length} people`;
  }
}

export const authorDisplayName = (row: AnnouncementRow) => row.author_name || row.author_email.split('@')[0] || row.author_email;

/**
 * Whether this account has to share its location to reply: students do, once.
 * Course staff receive their own copy of what they publish and are not the
 * ones whose attendance is taken.
 */
export const locationRequired = (deps: AppDeps, actor: Actor, announcementId: number) =>
  actor.role === 'student' && deps.announcements.checkin(announcementId, actor.id) === null;

export const attachmentUrl = (announcementId: number, attachmentId: string) => `/api/announcements/${announcementId}/attachments/${attachmentId}`;

export function announcementJson(deps: AppDeps, actor: Actor, row: AnnouncementRow, files: AnnouncementAttachmentRow[], chatId: number | null): Announcement {
  const resource = announcementResource(deps, row);
  const staffView = authorize(actor, 'announcement.read', resource) === 'allow';
  const now = nowIso();
  const audience = parseAudience(row.audience);
  const attendance = parseAttendance(row.attendance);
  const mine = attendance ? deps.announcements.checkin(row.id, actor.id) : null;
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    aiEnabled: row.ai_enabled !== 0,
    ...(staffView ? { aiInstructions: row.backend_instruction } : {}),
    audience,
    audienceLabel: describeAudience(deps, row, audience),
    deadline: row.deadline,
    pinUntil: row.pin_until === 'forever' ? 'forever' : row.pin_until,
    pinned: row.pin_until === 'forever' || (row.pin_until !== null && row.pin_until > now),
    autoArchiveAt: row.auto_archive_at,
    archivedBy: row.archived ? 'staff' : row.auto_archive_at !== null && row.auto_archive_at <= now ? 'schedule' : null,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    author: { id: row.user_id, displayName: authorDisplayName(row) },
    attachments: files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, url: attachmentUrl(row.id, f.id) })),
    chatId,
    ...(staffView ? { stats: { recipients: row.recipients, replied: row.replied } } : {}),
    canManage: authorize(actor, 'announcement.manage', resource) === 'allow',
    attendance: attendance === null ? null : {
      locationRequired: actor.role === 'student' && mine === null,
      checkedInAt: mine?.created_at ?? null,
      // Where the class meets is for the people taking attendance, not for the people it is taken of.
      ...(staffView ? { venue: attendance.venue, radiusM: attendance.radiusM, checkedIn: deps.announcements.checkinCount(row.id) } : {}),
    },
  };
}
