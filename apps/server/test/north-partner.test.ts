import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { findRoute, loadCourseConfig, pricingFor, resolveRoute, routeAvailable, routesForActor } from '../src/config/load.ts';
import { openMemoryDatabase } from '../src/db/index.ts';
import { threadsRepo } from '../src/db/threads.ts';
import { costMicroUsd, snapshotPricing, usageRepo } from '../src/db/usage.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { createRelayApp } from '../src/relay/server.ts';
import { startFakeProvider } from './fake-provider.ts';
import type { TokenUsage } from '@coursedock/contracts';

const configDir = path.resolve(import.meta.dirname, 'fixtures/catalog');
const rates = { input: 6, cachedInput: 1, output: 20, multiplier: 0.5 };
const oldRates = { input: 2, cachedInput: 1, output: 10, multiplier: 0.5 };
const usage = { inputTokens: 1_000_000, cachedInputTokens: 200_000, outputTokens: 100_000, reasoningOutputTokens: 40_000 };

describe('NORTH Partner GPT-6 Astra agreement', () => {
  it('offers only Astra over Codex/Responses to NORTH students and institute TAs, without failover', () => {
    const config = loadCourseConfig(configDir, {});
    for (const role of ['student', 'institute_ta'] as const) {
      const routes = routesForActor(config, { role, institute: 'north' });
      expect(routes).toEqual([{ provider: 'partner', model: 'gpt-6-astra' }]);
      expect(resolveRoute(config, routes[0]!)).toMatchObject({
        id: 'partner:gpt-6-astra', provider: 'partner', model: 'gpt-6-astra',
        upstreamModel: 'gpt-6-astra', harness: 'codex', wire: 'responses', defaultEffort: 'medium',
      });
      expect(findRoute(config, routes, 'partner:gpt-5.6-sol')).toBeNull();
      expect(findRoute(config, routes, 'primary:gpt-6-astra')).toBeNull();
    }
    expect(config.institutes.north!.failover).toEqual([]);
    expect(config.institutes.north!.budgets).toEqual({ monthlyUsd: null, perStudentMonthlyUsd: 'v1', perStudentProvider: {} });
    for (const institute of ['demo', 'west', 'east']) {
      expect(routesForActor(config, { role: 'student', institute }).some((r) => r.provider === 'partner')).toBe(false);
    }
    expect(routesForActor(config, { role: 'admin', institute: 'north' }))
      .toEqual(routesForActor(config, { role: 'student', institute: 'demo' }));
  });

  it('requires the existing Partner key and endpoint, not another provider credential', () => {
    const route = { provider: 'partner', model: 'gpt-6-astra' };
    for (const env of [{}, { PARTNER_API_KEY: 'fake' }, { PARTNER_BASE_URL: 'https://partner.invalid/v1' },
      { PRIMARY_API_KEY: 'fake', PRIMARY_BASE_URL: 'https://primary.invalid/v1' }]) {
      expect(routeAvailable(loadCourseConfig(configDir, env), route)).toBe(false);
    }
    expect(routeAvailable(loadCourseConfig(configDir, {
      PARTNER_API_KEY: 'fake', PARTNER_BASE_URL: 'https://partner.invalid/v1',
    }), route)).toBe(true);
  });

  it('pins the sample Astra rates and preserves the old model price', () => {
    const config = loadCourseConfig(configDir, {});
    expect(pricingFor(config, 'partner', 'gpt-6-astra')).toEqual(rates);
    expect(pricingFor(config, 'partner', 'gpt-5.6-sol')).toEqual(oldRates);
    expect(config.providers.partner!.pricing.default).toEqual(rates);
    expect(snapshotPricing(rates, 'partner:gpt-6-astra:v2')).toEqual({
      uncachedInputMicroPerM: 6_000_000, cachedInputMicroPerM: 1_000_000,
      outputMicroPerM: 20_000_000, multiplierPpm: 500_000, profileId: 'partner:gpt-6-astra:v2',
    });
  });

  it.each([
    [{ inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000_000 }, 13_000_000],
    [usage, 3_500_000],
    [{ inputTokens: 49, cachedInputTokens: 49, outputTokens: 0 }, 25], // 24.5 micro-USD rounds half up
  ])('prices the sample rate card exactly: %j', (tokens, expected) => {
    const config = loadCourseConfig(configDir, {});
    expect(costMicroUsd(tokens, snapshotPricing(pricingFor(config, 'partner', 'gpt-6-astra'), 'test'))).toBe(expected);
  });

  it('does not reprice old attempts or change an already captured price', () => {
    const db = openMemoryDatabase();
    try {
      db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('student@example.test', 'unused', 'north')").run();
      const chatId = threadsRepo(db).create(1);
      const ledger = usageRepo(db);
      const config = loadCourseConfig(configDir, {});
      const oldSnapshot = snapshotPricing(oldRates, 'partner:gpt-5.6-sol:v2');
      const start = (attemptId: string, model: string, pricing: ReturnType<typeof snapshotPricing>) => ledger.start({
        attemptId, userId: 1, chatId, canonicalModel: model, providerModel: model, provider: 'partner',
        harness: 'codex', routeId: `partner:${model}`, effort: 'medium', institute: 'north', pricing,
      });
      start('old', 'gpt-5.6-sol', oldSnapshot);
      ledger.updateUsage('old', usage, costMicroUsd(usage, oldSnapshot));
      const read = db.prepare('SELECT * FROM usage_log WHERE attempt_id = ?');
      const oldRow = read.get('old');
      expect(oldRow).toMatchObject({ cost_microusd: 1_400_000 });

      const astraSnapshot = snapshotPricing(pricingFor(config, 'partner', 'gpt-6-astra'), 'partner:gpt-6-astra:v2');
      start('astra', 'gpt-6-astra', astraSnapshot);
      config.providers.partner!.pricing['gpt-6-astra'] = { input: 99, cachedInput: 99, output: 99, multiplier: 1 };
      ledger.updateUsage('astra', usage, costMicroUsd(usage, astraSnapshot));
      expect(read.get('astra')).toMatchObject({
        affiliation: 'north', provider: 'partner', canonical_model: 'gpt-6-astra', provider_model: 'gpt-6-astra',
        cost_microusd: 3_500_000, total_tokens: 1_100_000, reasoning_output_tokens: 40_000,
        pricing_uncached_input_microusd_per_million: 6_000_000, pricing_cached_input_microusd_per_million: 1_000_000,
        pricing_output_microusd_per_million: 20_000_000, pricing_multiplier_ppm: 500_000,
      });
      expect(read.get('old')).toEqual(oldRow);
      expect(ledger.userMonthMicro(1)).toBe(4_900_000); // changing model does not reset earlier spending
    } finally { db.close(); }
  });

  it('routes the checked-in Astra selection through the relay and meters a fake provider response', async () => {
    const fake = await startFakeProvider({ port: 0 });
    try {
      const config = loadCourseConfig(configDir, {
        PARTNER_API_KEY: 'fake-partner-key', PARTNER_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
      });
      const route = resolveRoute(config, routesForActor(config, { role: 'student', institute: 'north' })[0]!);
      const grants = new RelayGrants();
      const usages: TokenUsage[] = [];
      const grant = grants.issue({
        attemptId: 'astra', userId: 1, providerId: route.provider, canonicalModel: route.model,
        upstreamModel: route.upstreamModel, wire: route.wire, onUsage: (u) => usages.push(u), checkBudget: () => null,
      });
      const app = createRelayApp(config, grants);
      const response = await app.request('/v1/responses', {
        method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'untrusted-client-model', input: 'hello', stream: true }),
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('response.completed');
      expect(body).not.toContain('fake-partner-key');
      expect(body).not.toContain(grant.token);
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.body.model).toBe('gpt-6-astra');
      expect(fake.requests[0]!.headers.authorization).toBe('Bearer fake-partner-key');
      expect(usages).toEqual([{ inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 0, totalTokens: 150 }]);
      expect(costMicroUsd(usages[0]!, snapshotPricing(pricingFor(config, route.provider, route.model), 'test'))).toBe(610);
      grants.revoke(grant.token);
    } finally { await fake.close(); }
  });
});
