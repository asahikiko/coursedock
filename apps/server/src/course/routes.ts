import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDeps } from '../deps.ts';
import { requireAuth, resolveActor, type AuthEnv } from '../auth/middleware.ts';
import { deriveActor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import { avatarUrlFor } from '../profile/avatars.ts';
import { CourseSectionInputSchema, type Classmate, type CourseInfo } from '@coursedock/contracts';

/** Course info: ordered Markdown tabs everyone reads and course admins edit. */
export function courseInfoRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));

  app.get('/', (c) => {
    const info: CourseInfo = {
      sections: deps.courseInfo.list().map((s) => ({ id: s.id, title: s.title, content: s.content, updatedAt: s.updated_at })),
      legacySite: deps.courseInfo.legacySiteItemId() !== null,
    };
    return c.json(info);
  });

  const forbidden = (c: any) => c.json({ error: 'forbidden', message: 'Only course admins can edit Course info.' }, 403);
  const parse = async (c: any) => {
    const body = CourseSectionInputSchema.safeParse(await c.req.json().catch(() => null));
    return body.success ? { data: body.data } : { error: body.error.issues[0]?.message ?? 'Check the tab.' };
  };

  app.post('/', async (c) => {
    if (authorize(c.get('actor'), 'course_info.write') !== 'allow') return forbidden(c);
    const body = await parse(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    const id = deps.courseInfo.create(body.data.title, body.data.content);
    return c.json({ id }, 201);
  });

  app.put('/:id', async (c) => {
    if (authorize(c.get('actor'), 'course_info.write') !== 'allow') return forbidden(c);
    const id = Number(c.req.param('id'));
    if (!deps.courseInfo.get(id)) return c.json({ error: 'not_found', message: 'Section not found.' }, 404);
    const body = await parse(c);
    if (!body.data) return c.json({ error: 'bad_request', message: body.error }, 400);
    deps.courseInfo.update(id, body.data.title, body.data.content);
    return c.json({ ok: true });
  });

  app.delete('/:id', (c) => {
    if (authorize(c.get('actor'), 'course_info.write') !== 'allow') return forbidden(c);
    const id = Number(c.req.param('id'));
    if (!deps.courseInfo.delete(id)) return c.json({ error: 'not_found', message: 'Section not found.' }, 404);
    return c.json({ ok: true });
  });

  return app;
}

/**
 * The course-wide roster, ordered as v1 orders it: institute (config order,
 * unaffiliated last), then course staff, confirmed students, audit students,
 * then name. Only fields v1 already showed classmates are returned.
 */
export function rosterFor(deps: AppDeps, viewerId: number): Classmate[] {
  const adminIds = deps.users.platformAdminIds();
  const groups = deps.users.groupNamesByUser();
  const instituteRank = new Map(Object.keys(deps.config.institutes).map((code, i) => [code, i]));
  const rows = deps.users.listActive().map((u) => {
    const actor = deriveActor(u, { adminEmails: deps.env.adminEmails, isPlatformAdmin: adminIds.has(u.id), config: deps.config });
    const isStaff = actor.role !== 'student';
    const isAudit = !isStaff && u.enrollment_status === 'audit';
    return { u, actor, isStaff, isAudit, name: actor.displayName };
  });
  rows.sort((a, b) => {
    const inst = (instituteRank.get(a.actor.institute ?? '') ?? instituteRank.size) - (instituteRank.get(b.actor.institute ?? '') ?? instituteRank.size);
    if (inst) return inst;
    const staff = Number(b.isStaff) - Number(a.isStaff);
    if (staff) return staff;
    const audit = Number(a.isAudit) - Number(b.isAudit);
    if (audit) return audit;
    return a.name.localeCompare(b.name) || a.u.email.localeCompare(b.u.email);
  });
  return rows.map(({ u, actor, isStaff, isAudit, name }) => ({
    userId: u.id,
    email: u.email,
    displayName: name,
    institute: actor.institute,
    instituteLabel: actor.instituteLabel,
    department: u.department,
    role: isStaff ? 'staff' : u.role,
    entranceYear: isStaff ? null : u.entrance_year,
    github: u.github,
    avatarUrl: avatarUrlFor(u.id, u.avatar),
    groups: groups.get(u.id) ?? [],
    isStaff,
    isAudit,
    me: u.id === viewerId,
  }));
}

export function classmatesRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  app.get('/', (c) => c.json({ classmates: rosterFor(deps, c.get('actor').id) }));
  return app;
}

const SITE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

/**
 * The legacy course site: a shared Library bundle containing index.html, served
 * at /course/ exactly as v1 does. Browser navigation, so an unauthenticated
 * request goes to the login page rather than a JSON 401.
 */
export function legacySiteRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.get('/', (c) => (c.req.path.endsWith('/') ? serve(c, 'index.html') : c.redirect('/course/')));
  app.get('/*', (c) => serve(c, decodeURIComponent(c.req.path.replace(/^\/course\//, ''))));
  const serve = (c: any, name: string) => {
    if (!resolveActor(c, deps)) return c.redirect('/login');
    const itemId = deps.courseInfo.legacySiteItemId();
    if (itemId === null) return c.text('No course site yet. Course staff publish one by uploading a shared Library bundle containing index.html.', 404);
    const wanted = name || 'index.html';
    const files = deps.library.filesOf(itemId);
    const file = files.find((f) => f.name === wanted) ?? files.find((f) => f.name.toLowerCase() === wanted.toLowerCase());
    if (!file || !fs.existsSync(file.stored_path)) return c.text('Not found in the course site bundle.', 404);
    return c.body(fs.readFileSync(file.stored_path), 200, { 'Content-Type': SITE_TYPES[path.extname(file.name).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'private, no-cache' });
  };
  return app;
}
