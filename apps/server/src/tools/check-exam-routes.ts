/**
 * Before an exam: ask each institute's clarification routes one real question
 * and print which answer a direct call, and how fast (docs/exams.md,
 * "Clarifications"; skills/run-exam). A clarification is one streaming call
 * from the server with no agent CLI in between, and a provider that only
 * serves its own CLI refuses such a call: this is how to find out before the
 * students do.
 *
 *   tsx src/tools/check-exam-routes.ts [--institute demo] [--routes primary:gpt-6-sol,...]
 *
 * It makes one small paid call per route, with this machine's provider keys,
 * through a relay of its own; nothing is written to the database. `--routes`
 * are the exam's preferred routes, tried first as the exam would. The course's
 * exam assistant route (`examAssistant` in institutes.yaml) is asked under
 * every institute, at its own effort, since it answers every institute's students.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { loadEnv } from '../env.ts';
import { loadCourseConfig, resolveRoute, routeId } from '../config/load.ts';
import { RelayGrants } from '../relay/grants.ts';
import { createRelayApp } from '../relay/server.ts';
import { CLARIFIER_INSTRUCTIONS, candidateRoutes, clarifierPrompt, probeRoute, type ProbeResult } from '../exams/clarifier.ts';

/** A made-up question, so no real exam content is sent anywhere by a check. */
const SAMPLE = clarifierPrompt({
  question: { qid: 'Q01', kind: 'mcq', prompt: 'Which matrix must be invertible for the normal equations to have a unique solution?', pointsMilli: 2000, choices: ['\\(XX^\\top\\)', '\\(y^\\top y\\)', '\\(X^\\top X\\)', '\\(X\\)'] },
  history: [], text: 'What are the normal equations? And is it C?',
});

export function describeProbe(institute: string, r: ProbeResult): string {
  const head = `${institute.padEnd(6)} ${r.route.padEnd(34)} ${r.wire.padEnd(9)}`;
  if (r.ok) return `${head} OK      ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${JSON.stringify(r.text.replace(/\s+/g, ' ').slice(0, 110))}`;
  return `${head} REFUSED ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${r.status ?? 'no response'} ${r.error.replace(/\s+/g, ' ').slice(0, 160)}`;
}

async function main() {
  for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
  const rest = process.argv.slice(2);
  const flag = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] ?? '' : null);
  const env = loadEnv();
  const config = loadCourseConfig(env.configDir);
  const only = flag('--institute');
  if (only && !config.institutes[only]) { console.error(`unknown institute ${only}; known: ${Object.keys(config.institutes).join(', ')}`); process.exit(2); }
  const preferred = (flag('--routes') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const grants = new RelayGrants();
  const relay = createRelayApp(config, grants);
  const server = await new Promise<{ port: number; close: () => void }>((resolve) => {
    const s = serve({ fetch: relay.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve({ port: info.port, close: () => s.close() }));
  });
  let working = 0;
  let silent = 0;
  for (const institute of only ? [only] : Object.keys(config.institutes)) {
    const routes = candidateRoutes(config, { role: 'student', institute }, preferred);
    if (!routes.length) { console.log(`${institute.padEnd(6)} no route is configured on this machine`); silent++; continue; }
    let answered = false;
    for (const route of routes) {
      const r = resolveRoute(config, route);
      const grant = grants.issue({ attemptId: `check-${routeId(route)}`, userId: 0, providerId: r.provider, canonicalModel: r.model, upstreamModel: r.upstreamModel, wire: r.wire, onUsage: () => {}, checkBudget: () => null });
      const result = await probeRoute(config, route, `http://127.0.0.1:${server.port}`, grant.token, { system: CLARIFIER_INSTRUCTIONS, user: SAMPLE });
      grants.revoke(grant.token);
      console.log(describeProbe(institute, result));
      if (result.ok) { answered = true; working++; }
    }
    if (!answered) { silent++; console.log(`${institute.padEnd(6)} !! no route answered: this institute's students would get no clarifications`); }
  }
  server.close();
  console.log(`${working} route(s) answered; ${silent} institute(s) without a working route.`);
  console.log('An exam tries a student\'s routes in the order printed and uses the first that answers. Put a fast, working one first with the exam\'s "Preferred model routes".');
  process.exit(silent ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
