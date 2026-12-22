import { Hono } from 'hono';
import { z } from 'zod';
import { AddGroupMembersRequestSchema, CreateGroupRequestSchema, InviteToGroupRequestSchema, RespondToInvitationSchema } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import { authorize } from '../policy/authorize.ts';
import { logger } from '../util/log.ts';
import { deleteGroup, groupJson, groupResource, invitationJson, joinRefusal, notifyGroups } from './service.ts';

const log = logger('groups');
const IdParam = z.coerce.number().int().positive();

/**
 * Project groups: students start them, invite classmates from the roster and
 * leave; creators (or admins) delete them; admins manage membership directly.
 * Chats shared with a group are ordinary threads with `visibility: 'group'`
 * (chat/routes.ts). See docs/groups.md.
 */
export function groupRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));

  const notFound = (c: any) => c.json({ error: 'not_found', message: 'Group not found.' }, 404);
  const forbidden = (c: any, message: string) => c.json({ error: 'forbidden', message }, 403);
  const load = (c: any) => {
    const id = IdParam.safeParse(c.req.param('id'));
    return id.success ? deps.groups.get(id.data) : null;
  };
  const busy = (groupId: number) => deps.groups.chatIds(groupId).some((id) => deps.broker.runningForChat(id));

  // Mine, plus the invitations waiting for my answer.
  app.get('/', (c) => {
    const actor = c.get('actor');
    return c.json({
      groups: deps.groups.listForUser(actor.id).map((g) => groupJson(deps, g, actor)),
      invitations: deps.groups.pendingFor(actor.id).map(invitationJson),
    });
  });

  // Every group, for the admin page.
  app.get('/all', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'group.manage') !== 'allow') return forbidden(c, 'Course admins only.');
    return c.json({ groups: deps.groups.listAll().map((g) => groupJson(deps, g, actor)) });
  });

  app.post('/', async (c) => {
    const actor = c.get('actor');
    const body = CreateGroupRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Check the group name.' }, 400);
    if (authorize(actor, 'group.create') !== 'allow') return c.json({ error: 'no_institute', message: 'Choose your institute before starting a project group.' }, 409);
    // Only admins keep a group they do not join (v1's admin-managed groups); a student always becomes its first member.
    const join = actor.role === 'admin' ? body.data.join : true;
    if (deps.groups.byName(body.data.name)) return c.json({ error: 'conflict', message: 'A group with this name already exists.' }, 409);
    const id = deps.groups.create(body.data.name, actor.id);
    if (join) deps.groups.addMember(id, actor.id);
    log.info('created', { id, by: actor.id, joined: join });
    return c.json({ group: groupJson(deps, deps.groups.get(id)!, actor) }, 201);
  });

  app.get('/:id', (c) => {
    const actor = c.get('actor');
    const g = load(c);
    // Members and admins see a group; anyone else gets 404, matching how their chats are hidden.
    if (!g || (!deps.groups.isMember(g.id, actor.id) && authorize(actor, 'group.manage') !== 'allow')) return notFound(c);
    return c.json({ group: groupJson(deps, g, actor) });
  });

  // Delete: its creator or an admin; the shared chats go with it.
  app.delete('/:id', (c) => {
    const actor = c.get('actor');
    const g = load(c);
    if (!g) return notFound(c);
    if (authorize(actor, 'group.delete', groupResource(deps, g, actor)) !== 'allow') return forbidden(c, 'Only the group creator or a course admin can delete a group.');
    if (busy(g.id)) return c.json({ error: 'turn_in_progress', message: 'One of the group’s chats is still answering. Stop it first.' }, 409);
    const { chatIds, memberIds } = deleteGroup(deps, g.id);
    notifyGroups(deps, [...memberIds, actor.id], g.id);
    log.info('deleted', { id: g.id, by: actor.id, chats: chatIds.length });
    return c.json({ ok: true, deletedChats: chatIds.length });
  });

  // Leave: the shared chats stay for everyone else. A creator who leaves hands the group to a remaining
  // member (the lowest id, so the outcome is predictable); an emptied group becomes staff-managed.
  app.delete('/:id/membership', (c) => {
    const actor = c.get('actor');
    const g = load(c);
    if (!g) return notFound(c);
    if (authorize(actor, 'group.leave', groupResource(deps, g, actor)) !== 'allow') return c.json({ error: 'not_member', message: 'You are not in this group.' }, 404);
    const remaining = deps.groups.memberIds(g.id).filter((id) => id !== actor.id);
    deps.db.exec('BEGIN');
    try {
      deps.groups.removeMember(g.id, actor.id);
      if (g.created_by === actor.id) deps.groups.setCreatedBy(g.id, remaining[0] ?? null);
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
    notifyGroups(deps, [...remaining, actor.id], g.id);
    return c.json({ ok: true, ownershipTransferred: g.created_by === actor.id && remaining.length > 0 });
  });

  // Invite a classmate by email: members only, same institute, no duplicates, a daily limit for students.
  app.post('/:id/invitations', async (c) => {
    const actor = c.get('actor');
    const g = load(c);
    if (!g) return notFound(c);
    const body = InviteToGroupRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Enter an email address.' }, 400);
    if (authorize(actor, 'group.invite', groupResource(deps, g, actor)) !== 'allow') return forbidden(c, 'Only group members can invite classmates.');
    const target = deps.users.findByEmail(body.data.email);
    if (!target || target.disabled) return c.json({ error: 'not_found', message: 'No account with that email.' }, 404);
    if (target.id === actor.id) return c.json({ error: 'bad_request', message: 'That is you.' }, 400);
    if (deps.groups.isMember(g.id, target.id)) return c.json({ error: 'conflict', message: 'They are already in this group.' }, 409);
    const refusal = joinRefusal(deps, g.id, target);
    if (refusal) return c.json({ error: 'cross_institute', message: refusal }, 409);
    if (deps.groups.hasPending(g.id, target.id)) return c.json({ error: 'conflict', message: 'They already have a pending invitation to this group.' }, 409);
    if (actor.role === 'student') {
      const limit = deps.env.GROUP_INVITATION_LIMIT_PER_DAY;
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      if (limit > 0 && deps.groups.sentSince(actor.id, since) >= limit) return c.json({ error: 'rate_limited', message: `You can send at most ${limit} group invitations per day.` }, 429);
    }
    const id = deps.groups.invite(g.id, actor.id, target.id);
    deps.bus.emit(target.id, { type: 'invitations' });
    log.info('invited', { group: g.id, by: actor.id, to: target.id });
    return c.json({ ok: true, invitationId: id }, 201);
  });

  // Accept or decline. Acceptance re-checks the institute rule: the group (or the invitee) can change while the invitation waits.
  app.post('/invitations/:id', async (c) => {
    const actor = c.get('actor');
    const id = IdParam.safeParse(c.req.param('id'));
    const inv = id.success ? deps.groups.pending(id.data) : null;
    if (!inv || inv.to_user !== actor.id) return c.json({ error: 'not_found', message: 'Invitation not found.' }, 404);
    const body = RespondToInvitationSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Say whether you accept.' }, 400);
    if (body.data.accept) {
      const user = deps.users.findById(actor.id);
      const refusal = joinRefusal(deps, inv.group_id, { affiliation: user?.affiliation ?? null });
      if (refusal) return c.json({ error: 'cross_institute', message: refusal }, 409);
    }
    deps.groups.setStatus(inv.id, body.data.accept ? 'accepted' : 'declined');
    if (body.data.accept) {
      deps.groups.addMember(inv.group_id, actor.id);
      notifyGroups(deps, deps.groups.memberIds(inv.group_id), inv.group_id);
    }
    return c.json({ ok: true, accepted: body.data.accept, group: body.data.accept ? groupJson(deps, deps.groups.get(inv.group_id)!, actor) : null });
  });

  // Admin: add accounts by email. Each address is checked on its own, so the second in one paste cannot slip past a boundary the first just set.
  app.post('/:id/members', async (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'group.manage') !== 'allow') return forbidden(c, 'Course admins only.');
    const g = load(c);
    if (!g) return notFound(c);
    const body = AddGroupMembersRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Enter at least one email address.' }, 400);
    const added: string[] = [];
    const unknown: string[] = [];
    const rejected: Array<{ email: string; message: string }> = [];
    for (const email of new Set(body.data.emails)) {
      const u = deps.users.findByEmail(email);
      if (!u) { unknown.push(email); continue; }
      const refusal = joinRefusal(deps, g.id, u);
      if (refusal) { rejected.push({ email, message: refusal }); continue; }
      deps.groups.addMember(g.id, u.id);
      added.push(email);
    }
    if (added.length) notifyGroups(deps, deps.groups.memberIds(g.id), g.id);
    return c.json({ added, unknown, rejected, group: groupJson(deps, g, actor) });
  });

  app.delete('/:id/members/:userId', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'group.manage') !== 'allow') return forbidden(c, 'Course admins only.');
    const g = load(c);
    if (!g) return notFound(c);
    const userId = IdParam.safeParse(c.req.param('userId'));
    if (!userId.success) return c.json({ error: 'not_found', message: 'No such member.' }, 404);
    const others = deps.groups.memberIds(g.id);
    const removed = deps.groups.removeMember(g.id, userId.data);
    if (removed) notifyGroups(deps, others, g.id);
    return c.json({ ok: true, removed, group: groupJson(deps, g, actor) });
  });

  return app;
}
