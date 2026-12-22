import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDeps } from './deps.ts';
import { authRoutes } from './auth/routes.ts';
import { chatRoutes } from './chat/routes.ts';
import { usageRoutes } from './usage/routes.ts';
import { requireAuth, type AuthEnv } from './auth/middleware.ts';
import { TurnRunner } from './chat/turn-runner.ts';
import { connectorRoutes, threadRepositoryRoutes } from './connectors/routes.ts';
import { avatarRoutes, profileRoutes } from './profile/routes.ts';
import { classmatesRoutes, courseInfoRoutes, legacySiteRoutes } from './course/routes.ts';
import { libraryRoutes } from './library/routes.ts';
import { announcementRoutes } from './announcements/routes.ts';
import { assignmentRoutes } from './assignments/routes.ts';
import { groupRoutes } from './groups/routes.ts';
import { gradingRoutes } from './grading/routes.ts';
import { examRoutes } from './exams/routes.ts';
import { ExamClarifier } from './exams/clarifier.ts';

export function createApp(deps: AppDeps, opts: { webDist?: string } = {}) {
  const app = new Hono<AuthEnv>();
  const runner = new TurnRunner(deps);
  const clarifier = new ExamClarifier(deps);

  app.get('/healthz', (c) => c.json({ ok: true, running: deps.broker.runningTotal(), examClarifications: clarifier.load() }));
  // The web bundle's identity, so an open tab can notice a deploy and offer a reload.
  const buildId = (() => {
    try {
      const html = opts.webDist ? fs.readFileSync(path.join(opts.webDist, 'index.html'), 'utf8') : '';
      return /\/assets\/index-([A-Za-z0-9_-]+)\.js/.exec(html)?.[1] ?? 'dev';
    } catch { return 'dev'; }
  })();
  app.get('/api/version', (c) => c.json({ build: buildId }));
  app.route('/api/auth', authRoutes(deps));
  app.route('/api/threads', threadRepositoryRoutes(deps));
  app.route('/api/threads', chatRoutes(deps, runner, clarifier));
  app.route('/api/connectors', connectorRoutes(deps));
  app.route('/api/usage', usageRoutes(deps));
  app.route('/api/profile', profileRoutes(deps));
  app.route('/api/avatars', avatarRoutes(deps));
  app.route('/api/course-info', courseInfoRoutes(deps));
  app.route('/api/classmates', classmatesRoutes(deps));
  app.route('/api/library', libraryRoutes(deps));
  app.route('/api/announcements', announcementRoutes(deps));
  app.route('/api/assignments', assignmentRoutes(deps));
  app.route('/api/groups', groupRoutes(deps));
  app.route('/api/grading', gradingRoutes(deps));
  app.route('/api/exams', examRoutes(deps));
  app.route('/course', legacySiteRoutes(deps));

  app.get('/api/events', requireAuth(deps), (c) => {
    const actor = c.get('actor');
    return streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => { closed = true; });
      const unsubscribe = deps.bus.subscribe(actor.id, (event) => { if (!closed) void stream.writeSSE({ data: JSON.stringify(event) }); }, { institute: actor.institute, admin: actor.role === 'admin' });
      const ping = setInterval(() => { if (!closed) void stream.writeSSE({ data: '', event: 'ping' }); }, 20_000);
      await new Promise<void>((resolve) => { const t = setInterval(() => { if (closed) { clearInterval(t); resolve(); } }, 1000); });
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not_found', message: 'No such endpoint' }, 404) : c.text('Not found', 404)));

  // Production: serve the built web app; unknown paths fall back to index.html for client routing.
  if (opts.webDist && fs.existsSync(opts.webDist)) {
    const dist = opts.webDist;
    app.use('/assets/*', serveStatic({ root: path.relative(process.cwd(), dist) }));
    app.use('/*', serveStatic({ root: path.relative(process.cwd(), dist) }));
    app.get('*', (c) => c.html(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')));
  }
  return { app, runner, clarifier };
}
