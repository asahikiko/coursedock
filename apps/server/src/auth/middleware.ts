import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Actor } from './actor.ts';
import { deriveActor } from './actor.ts';
import type { AppDeps } from '../deps.ts';
import type { ApiKeyRow } from '../db/api-keys.ts';
import { authorize } from '../policy/authorize.ts';

export const COOKIE_NAME = 'tabot_token';

/** `apiKey` is set only by `requireGradingAccess`, when the request carried a personal API key rather than a session cookie. */
export type AuthEnv = { Variables: { actor: Actor; apiKey: ApiKeyRow | null } };

function actorFor(deps: AppDeps, userId: number): Actor | null {
  const user = deps.users.findById(userId);
  if (!user || user.disabled) return null;
  return deriveActor(user, {
    adminEmails: deps.env.adminEmails,
    isPlatformAdmin: deps.users.isPlatformAdmin(user.id),
    config: deps.config,
  });
}

export function resolveActor(c: Context, deps: AppDeps): Actor | null {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  const userId = deps.tokens.userIdFor(token);
  if (!userId) return null;
  return actorFor(deps, userId);
}

/**
 * The actor behind `Authorization: Bearer <api key>`: null when the header is
 * absent, `invalid` when it names no live key (so the caller answers 401 rather
 * than falling back to a cookie that happens to be there).
 */
export function resolveApiKeyActor(c: Context, deps: AppDeps): { actor: Actor; key: ApiKeyRow } | 'invalid' | null {
  const header = c.req.header('authorization');
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) return 'invalid';
  const key = deps.apiKeys.resolve(m[1]!);
  if (!key) return 'invalid';
  const actor = actorFor(deps, key.user_id);
  if (!actor) return 'invalid';
  deps.apiKeys.touch(key.id);
  return { actor, key };
}

export function requireAuth(deps: AppDeps): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const actor = resolveActor(c, deps);
    if (!actor) return c.json({ error: 'not_signed_in', message: 'Not signed in' }, 401);
    c.set('actor', actor);
    c.set('apiKey', null);
    await next();
  };
}

export function requireRole(deps: AppDeps, roles: Actor['role'][]): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const actor = resolveActor(c, deps);
    if (!actor) return c.json({ error: 'not_signed_in', message: 'Not signed in' }, 401);
    if (!roles.includes(actor.role)) return c.json({ error: 'forbidden', message: 'Not allowed' }, 403);
    c.set('actor', actor);
    c.set('apiKey', null);
    await next();
  };
}

/**
 * The grading API's gate: a personal API key or a session cookie, and the
 * caller must be course staff (`assignment.review`). Which students they then
 * see is decided per row, as everywhere else.
 */
export function requireGradingAccess(deps: AppDeps): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const viaKey = resolveApiKeyActor(c, deps);
    if (viaKey === 'invalid') return c.json({ error: 'invalid_api_key', message: 'The API key is unknown or has been revoked. Make a new one in Settings → Grading API.' }, 401);
    const actor = viaKey?.actor ?? resolveActor(c, deps);
    if (!actor) return c.json({ error: 'not_signed_in', message: 'Sign in, or send a personal API key as "Authorization: Bearer <key>".' }, 401);
    if (authorize(actor, 'assignment.review') !== 'allow') return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    c.set('actor', actor);
    c.set('apiKey', viaKey?.key ?? null);
    await next();
  };
}
