import { Hono } from 'hono';
import { setCookie, deleteCookie, getCookie } from 'hono/cookie';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { AppDeps } from '../deps.ts';
import { COOKIE_NAME, requireAuth, type AuthEnv } from './middleware.ts';
import { TOKEN_TTL_MS } from '../db/tokens.ts';
import { routesForActor, resolveRoute, routeAvailable } from '../config/load.ts';
import type { Me, RouteOption } from '@coursedock/contracts';
import { avatarUrlFor } from '../profile/avatars.ts';

const LoginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

export function authRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();

  app.post('/login', async (c) => {
    const body = LoginSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Email and password are required.' }, 400);
    const user = deps.users.findByEmail(body.data.email);
    if (!user || !bcrypt.compareSync(body.data.password, user.password_hash)) {
      return c.json({ error: 'invalid_credentials', message: 'Incorrect email or password.' }, 401);
    }
    if (user.disabled) {
      return c.json({ error: 'disabled', message: 'This account is no longer active. Contact the course staff.' }, 403);
    }
    const token = deps.tokens.issue(user.id);
    const secure = new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https';
    setCookie(c, COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      path: '/',
      maxAge: Math.floor(TOKEN_TTL_MS / 1000),
    });
    return c.json({ ok: true });
  });

  app.post('/logout', (c) => {
    const token = getCookie(c, COOKIE_NAME);
    if (token) deps.tokens.revoke(token);
    deleteCookie(c, COOKIE_NAME, { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/me', requireAuth(deps), (c) => {
    const actor = c.get('actor');
    const me: Me = {
      id: actor.id,
      email: actor.email,
      displayName: actor.displayName,
      role: actor.role,
      institute: actor.institute,
      instituteLabel: actor.instituteLabel,
      enrollmentStatus: actor.enrollmentStatus,
      avatarUrl: avatarUrlFor(actor.id, actor.avatar),
    };
    const routes: RouteOption[] = routesForActor(deps.config, actor).map((r) => {
      const res = resolveRoute(deps.config, r);
      return {
        id: res.id,
        label: res.modelLabel,
        provider: res.provider,
        providerLabel: res.providerLabel,
        harness: res.harness,
        efforts: res.efforts,
        defaultEffort: res.defaultEffort,
        available: routeAvailable(deps.config, r),
      };
    });
    // Every institute, so an admin can pick which TA queue to read or ask.
    const institutes = Object.values(deps.config.institutes).map((i) => ({ code: i.id, label: i.label }));
    return c.json({ me, routes, institutes, aiEnabled: actor.enrollmentStatus === 'confirmed' && routes.some((r) => r.available) });
  });

  return app;
}
