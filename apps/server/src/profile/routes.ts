import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import type { AppDeps } from '../deps.ts';
import { COOKIE_NAME, requireAuth, type AuthEnv } from '../auth/middleware.ts';
import { sha256 } from '../db/tokens.ts';
import type { UserRow } from '../db/users.ts';
import { avatarUrlFor, avatarVersion, snapAvatarSize } from './avatars.ts';
import { AVATAR_MAX_UPLOAD_BYTES, AcademicRoleSchema, PasswordChangeSchema, ProfilePatchSchema, type Profile } from '@coursedock/contracts';
import type { Actor } from '../auth/actor.ts';

export function profileFor(user: UserRow, actor: Actor): Profile {
  const staff = actor.role !== 'student';
  const role = AcademicRoleSchema.safeParse(user.role);
  return {
    email: user.email,
    nickname: user.nickname,
    legalName: user.legal_name,
    studentNumber: user.student_number,
    institute: actor.institute,
    instituteLabel: actor.instituteLabel,
    department: user.department,
    entranceYear: user.entrance_year,
    role: staff ? 'staff' : role.success ? role.data : null,
    github: user.github,
    emailNotifications: Boolean(user.email_notifications),
    avatarUrl: avatarUrlFor(user.id, user.avatar),
    roleLocked: staff,
  };
}

/** The signed-in user's own profile: details, photo and password. Nothing here takes a user id. */
export function profileRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  const load = (actor: Actor) => {
    const user = deps.users.findById(actor.id);
    if (!user) throw new Error('signed-in user vanished');
    return profileFor(user, actor);
  };

  app.get('/', (c) => c.json({ profile: load(c.get('actor')) }));

  app.patch('/', async (c) => {
    const actor = c.get('actor');
    const body = ProfilePatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Check the form.' }, 400);
    const p = body.data;
    deps.users.updateProfile(actor.id, {
      ...('nickname' in p ? { nickname: p.nickname ?? null } : {}),
      ...('legalName' in p ? { legal_name: p.legalName ?? null } : {}),
      ...('studentNumber' in p ? { student_number: p.studentNumber ?? null } : {}),
      ...('department' in p ? { department: p.department ?? null } : {}),
      ...('entranceYear' in p ? { entrance_year: p.entranceYear ?? null } : {}),
      // Course staff always carry the staff academic role, as in v1.
      ...('role' in p ? { role: actor.role !== 'student' ? 'staff' : (p.role ?? null) } : {}),
      ...('emailNotifications' in p ? { email_notifications: Boolean(p.emailNotifications) } : {}),
    });
    return c.json({ profile: load(actor) });
  });

  app.post('/avatar', bodyLimit({ maxSize: AVATAR_MAX_UPLOAD_BYTES + 64 * 1024, onError: (c) => c.json({ error: 'too_large', message: 'The photo must be 8 MB or smaller.' }, 413) }), async (c) => {
    const actor = c.get('actor');
    const body = await c.req.parseBody().catch(() => null);
    const file = body?.['avatar'];
    if (!(file instanceof File)) return c.json({ error: 'bad_request', message: 'Choose an image file.' }, 400);
    if (file.size > AVATAR_MAX_UPLOAD_BYTES) return c.json({ error: 'too_large', message: 'The photo must be 8 MB or smaller.' }, 413);
    let name: string;
    try {
      name = await deps.avatars.storeUpload(Buffer.from(await file.arrayBuffer()));
    } catch {
      return c.json({ error: 'bad_request', message: 'That file is not an image the server can read. Try a JPEG or PNG.' }, 400);
    }
    const previous = deps.users.findById(actor.id)?.avatar ?? null;
    deps.users.setAvatar(actor.id, name);
    if (previous && previous !== name) deps.avatars.remove(previous);
    return c.json({ avatarUrl: avatarUrlFor(actor.id, name) });
  });

  app.delete('/avatar', (c) => {
    const actor = c.get('actor');
    const previous = deps.users.findById(actor.id)?.avatar ?? null;
    deps.users.setAvatar(actor.id, null);
    if (previous) deps.avatars.remove(previous);
    return c.json({ avatarUrl: null });
  });

  app.post('/password', async (c) => {
    const actor = c.get('actor');
    const body = PasswordChangeSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Check the form.' }, 400);
    const user = deps.users.findById(actor.id);
    if (!user || !bcrypt.compareSync(body.data.current, user.password_hash)) {
      return c.json({ error: 'wrong_password', message: 'The current password is not right.' }, 403);
    }
    const token = getCookie(c, COOKIE_NAME);
    deps.users.setPasswordHash(actor.id, bcrypt.hashSync(body.data.next, 10), { keepTokenHash: token ? sha256(token) : undefined });
    return c.json({ ok: true });
  });

  return app;
}

/**
 * GET /api/avatars/:userId?v=<version>&s=<px>. Any signed-in user may see any
 * account's photo (the roster shows them); `me` is the caller. The response is
 * a small WebP variant with a long private cache lifetime, safe because the
 * URL's version changes with every upload.
 */
export function avatarRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  app.get('/:userId', async (c) => {
    const actor = c.get('actor');
    const param = c.req.param('userId');
    const id = param === 'me' ? actor.id : Number(param);
    if (!Number.isInteger(id)) return c.json({ error: 'not_found', message: 'No such user' }, 404);
    const user = deps.users.findById(id);
    if (!user?.avatar || user.disabled) return c.json({ error: 'not_found', message: 'No photo' }, 404);
    const size = snapAvatarSize(c.req.query('s'));
    const etag = `"${avatarVersion(user.avatar)}-${size}"`;
    const cacheControl = 'private, max-age=2592000, immutable';
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, { ETag: etag, 'Cache-Control': cacheControl });
    const variant = await deps.avatars.variant(user.avatar, size);
    if (!variant) return c.json({ error: 'not_found', message: 'No photo' }, 404);
    const bytes = fs.readFileSync(variant.path);
    return c.body(bytes, 200, {
      'Content-Type': variant.contentType,
      'Content-Length': String(bytes.length),
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
    });
  });
  return app;
}
