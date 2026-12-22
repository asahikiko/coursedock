import path from 'node:path';
import { serve } from '@hono/node-server';
import { loadEnv } from './env.ts';
import { loadCourseConfig } from './config/load.ts';
import { openDatabase } from './db/index.ts';
import { usersRepo } from './db/users.ts';
import { tokensRepo } from './db/tokens.ts';
import { threadsRepo } from './db/threads.ts';
import { messagesRepo } from './db/messages.ts';
import { usageRepo } from './db/usage.ts';
import { courseInfoRepo } from './db/course-info.ts';
import { libraryRepo } from './db/library.ts';
import { announcementsRepo } from './db/announcements.ts';
import { assignmentsRepo } from './assignments/repo.ts';
import { groupsRepo } from './db/groups.ts';
import { apiKeysRepo } from './db/api-keys.ts';
import { scoresRepo } from './grading/repo.ts';
import { deliverDueAssignments } from './assignments/service.ts';
import { deliverDueExams } from './exams/service.ts';
import { createAvatarStore } from './profile/avatars.ts';
import { RelayGrants } from './relay/grants.ts';
import { createRelayApp } from './relay/server.ts';
import { TurnBroker } from './chat/broker.ts';
import { EventBus } from './events/bus.ts';
import { ConnectorRegistry } from './connectors/index.ts';
import { AttemptRegistry } from './chat/attempts.ts';
import { createGithubConnector } from './connectors/github/connector.ts';
import { familyRunningById } from './chat/branches.ts';
import { createApp } from './app.ts';
import { logger, setLogLevel } from './util/log.ts';
import { webServerOptions } from './util/http-server.ts';
import type { AppDeps } from './deps.ts';

// Env files are optional and machine-local; explicit environment variables win, and among
// files the first listed wins.
for (const file of (process.env.ENV_FILES ?? '.env').split(':').map((f) => f.trim()).filter(Boolean)) {
  try { process.loadEnvFile?.(file); } catch { /* absent */ }
}

const env = loadEnv();
setLogLevel(env.LOG_LEVEL);
const log = logger('boot');

const config = loadCourseConfig(env.configDir);
const db = openDatabase(env.dataDir);
const deps: AppDeps = {
  env, config, db,
  users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
  courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(env.dataDir),
  grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
};
const github = createGithubConnector({
  db, dataDir: env.dataDir, adminEmails: env.adminEmails, knownInstitutes: new Set(Object.keys(config.institutes)), attempts: deps.attempts,
  changed: (userId, chatId) => deps.bus.emit(userId, { type: 'repositories', chatId }),
  // A bound chat's branches answer in the same checkout, so any of them counts.
  isChatBusy: (chatId) => familyRunningById(deps, chatId) !== null,
});
deps.connectors.register(github);
for (const k of deps.connectors.list()) log.info(`connector ${k.id}: ${k.status().configured ? 'configured' : 'not configured'}`, { detail: k.status().detail });
// Ranks change through the account tools while the server is not looking; settle the graders' read access at boot (no GitHub call when nothing changed).
void github.staffAccess.reconcile().then((r) => {
  if (r.granted.length || r.revoked.length || r.failed.length) log.info('github staff access reconciled', { granted: r.granted.length, revoked: r.revoked.length, failed: r.failed.length });
}).catch((err) => log.warn('github staff access reconcile failed', { error: String((err as Error).message) }));

for (const p of Object.values(config.providers)) {
  log.info(`provider ${p.id}: ${p.apiKey ? 'configured' : `no key (${p.apiKeyEnv} unset)`}`, { endpoints: Object.keys(p.endpoints).filter((k) => (p.endpoints as any)[k]) });
}
for (const i of Object.values(config.institutes)) log.info(`institute ${i.id}: ${i.routes.length} route(s)`);

// Connector tool servers ride on the relay: the one endpoint a sandbox can reach, keyed by its grant token.
const relay = createRelayApp(config, deps.grants, { mcp: [github.tools].filter((t) => t !== null) });
serve({ fetch: relay.fetch, hostname: env.RELAY_HOST, port: env.RELAY_PORT }, () => log.info(`relay listening on ${env.RELAY_HOST}:${env.RELAY_PORT}`));

const webDist = path.resolve(import.meta.dirname, '../../web/dist');
const { app } = createApp(deps, { webDist });
serve({ fetch: app.fetch, hostname: env.HOST, port: env.PORT, serverOptions: webServerOptions }, () => log.info(`web listening on ${env.HOST}:${env.PORT} (sandbox=${env.SANDBOX_MODE})`));

setInterval(() => deps.tokens.purgeExpired(), 60 * 60 * 1000).unref();
// Published assignments reach their audience when their release time passes, and late joiners on the next sweep.
deliverDueAssignments(deps);
setInterval(() => deliverDueAssignments(deps), 30 * 1000).unref();
// Published exams reach whoever joined their audience since; opening and closing follow the clock and need no sweep.
deliverDueExams(deps);
setInterval(() => deliverDueExams(deps), 30 * 1000).unref();
