import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRoute, loadCourseConfig, pricingFor, resolveRoute, routesForActor, ConfigError } from '../src/config/load.ts';
import { candidateRoutes, clarifierEffort } from '../src/exams/clarifier.ts';

const MODELS = `
defaultModel: gpt-x
harnesses: { kimi: { wire: chat } }
models:
  gpt-x: { label: GPT X, family: gpt, harness: codex, efforts: [low, high], defaultEffort: low }
  kimi-y: { label: Kimi Y, family: kimi, harness: kimi }
`;
const PROVIDERS = `
providers:
  relay:
    label: Relay
    apiKeyEnv: RELAY_KEY
    endpoints: { responses: https://relay.example/v1 }
    models: { gpt-x: gpt-x-upstream, kimi-y: null }
    pricing: { default: { input: 1, cachedInput: 0.1, output: 2 } }
  kimi:
    label: Kimi
    apiKeyEnv: KIMI_KEY
    endpoints: { chat: https://kimi.example/v1, responses: https://kimi.example/coding/v1 }
    models: { kimi-y: kimi-y }
    pricing: { default: { input: 1, cachedInput: 0.1, output: 2 } }
`;
function write(institutes: string, models = MODELS, providers = PROVIDERS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8cfg-'));
  fs.writeFileSync(path.join(dir, 'models.yaml'), models);
  fs.writeFileSync(path.join(dir, 'providers.yaml'), providers);
  fs.writeFileSync(path.join(dir, 'institutes.yaml'), institutes);
  return dir;
}

describe('loadCourseConfig', () => {
  it('resolves routes, harness overrides and key presence', () => {
    const dir = write(`
institutes:
  demo:
    label: DEMO
    routes:
      - { provider: relay, model: gpt-x }
      - { provider: kimi, model: kimi-y, harness: codex }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    const cfg = loadCourseConfig(dir, { RELAY_KEY: 'abc' });
    expect(cfg.providers.relay!.apiKey).toBe('abc');
    expect(cfg.providers.kimi!.apiKey).toBeNull();
    const routes = routesForActor(cfg, { role: 'student', institute: 'demo' });
    expect(routes).toHaveLength(2);
    const second = resolveRoute(cfg, routes[1]!);
    expect(second).toMatchObject({ id: 'kimi:kimi-y@codex', harness: 'codex', wire: 'responses', upstreamModel: 'kimi-y' });
    expect(routesForActor(cfg, { role: 'student', institute: null })).toEqual([]);
    expect(routesForActor(cfg, { role: 'admin', institute: null })).toHaveLength(1);
  });
  it('rejects a harness whose wire the provider lacks', () => {
    const dir = write(`
institutes:
  demo: { label: DEMO, routes: [{ provider: relay, model: gpt-x, harness: kimi }] }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    expect(() => loadCourseConfig(dir, {})).toThrow(/needs a "chat" endpoint/);
  });
  it('rejects a provider that disables the model', () => {
    const dir = write(`
institutes:
  demo: { label: DEMO, routes: [{ provider: relay, model: kimi-y }] }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    expect(() => loadCourseConfig(dir, {})).toThrow(ConfigError);
  });
  it('rejects a per-student allowance on a provider that does not exist', () => {
    const dir = write(`
institutes:
  demo:
    label: DEMO
    routes: [{ provider: relay, model: gpt-x }]
    budgets: { perStudentProvider: { nosuchrelay: { usd: 100 } } }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    expect(() => loadCourseConfig(dir, {})).toThrow(/perStudentProvider names unknown provider "nosuchrelay"/);
  });
  it('defaults an allowance to renewing monthly', () => {
    const dir = write(`
institutes:
  demo:
    label: DEMO
    routes: [{ provider: relay, model: gpt-x }]
    budgets: { perStudentProvider: { relay: { usd: 100 }, kimi: { usd: 50, renews: never } } }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    const q = loadCourseConfig(dir, {}).institutes.demo!.budgets.perStudentProvider;
    expect(q).toEqual({ relay: { usd: 100, renews: 'monthly' }, kimi: { usd: 50, renews: 'never' } });
  });
  it('accepts the checked-in course configuration', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, '../../../config'), {});
    expect(Object.keys(cfg.institutes)).toContain('demo');
  });
  it('gives DEMO students exactly the sample catalogue and allowances', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    const routes = routesForActor(cfg, { role: 'student', institute: 'demo' }).map((r) => resolveRoute(cfg, r));
    expect(routes.map((r) => `${r.provider} ${r.model} ${r.harness}/${r.wire}`).sort()).toEqual([
      'primary gpt-6-astra codex/responses',
      'primary gpt-6-sol codex/responses',
      'secondary claude-opus-5-5 claude-code/anthropic',
      'secondary claude-sonnet-5-5 claude-code/anthropic',
      'secondary gpt-6-astra codex/responses',
      'secondary gpt-6-luna codex/responses',
      'secondary gpt-6-sol codex/responses',
      'secondary gpt-6.2-astra codex/responses',
      'kimi kimi-k3 claude-code/anthropic',
      'kimi kimi-k3 codex/responses',
      'kimi kimi-k3 kimi/chat',
    ].sort());
    expect(routes[0]).toMatchObject({ provider: 'primary', model: 'gpt-6-sol' }); // the first route is the picker's default
    expect(cfg.institutes.demo!.budgets).toEqual({
      monthlyUsd: null,
      perStudentMonthlyUsd: null,
      perStudentProvider: {
        primary: { usd: 20, renews: 'monthly' },
        secondary: { usd: 20, renews: 'monthly' },
        kimi: { usd: 20, renews: 'never' },
      },
    });
  });
  it('bills GPT-6.2 Astra on Secondary at its own rate, and offers it on no other relay', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    expect(pricingFor(cfg, 'secondary', 'gpt-6.2-astra')).toEqual({ input: 3, cachedInput: 1, output: 12, multiplier: 1 });
    expect(resolveRoute(cfg, { provider: 'secondary', model: 'gpt-6.2-astra' })).toMatchObject({
      id: 'secondary:gpt-6.2-astra', upstreamModel: 'gpt-6.2-astra', harness: 'codex', wire: 'responses', defaultEffort: 'medium',
    });
    // Primary's group lists it but has sent no rate for it: no route may reach it there.
    expect(cfg.providers.primary!.models['gpt-6.2-astra']).toBeNull();
  });
  it('offers course admins exactly the routes DEMO students are offered, in the same order', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    const ids = (actor: Parameters<typeof routesForActor>[1]) => routesForActor(cfg, actor).map((r) => resolveRoute(cfg, r).id);
    expect(ids({ role: 'admin', institute: null })).toEqual(ids({ role: 'student', institute: 'demo' }));
    expect(ids({ role: 'admin', institute: 'north' })).toEqual(ids({ role: 'student', institute: 'demo' }));
  });
  it('prices every model the two DEMO relays serve by name, under a default that is no cheaper', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    for (const id of ['primary', 'secondary']) {
      const p = cfg.providers[id]!;
      const fallback = p.pricing.default!;
      for (const [model, slug] of Object.entries(p.models)) {
        if (slug === null) continue;
        const price = p.pricing[model];
        expect(price, `${id} has no price for ${model}`).toBeDefined();
        expect(fallback.input).toBeGreaterThanOrEqual(price!.input);
        expect(fallback.output).toBeGreaterThanOrEqual(price!.output);
      }
    }
  });
  it('defers NORTH students to the limit v1 holds, and leaves WEST unlimited', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    expect(cfg.institutes.north!.budgets).toEqual({ monthlyUsd: null, perStudentMonthlyUsd: 'v1', perStudentProvider: {} });
    expect(cfg.institutes.west!.budgets).toEqual({ monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: {} });
  });
  it('offers EAST students and TAs only their own Kimi route, with a one-off student allowance', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    expect(cfg.institutes.east).toMatchObject({ label: 'EAST', emailDomains: ['east.example.edu'] });
    for (const role of ['student', 'institute_ta'] as const) {
      const routes = routesForActor(cfg, { role, institute: 'east' });
      expect(routes).toEqual([{ provider: 'east-kimi', model: 'kimi-k3.1-pro' }]);
      expect(resolveRoute(cfg, findRoute(cfg, routes, undefined)!)).toMatchObject({
        id: 'east-kimi:kimi-k3.1-pro', providerLabel: 'east-kimi',
        upstreamModel: 'kimi-k3.1-pro', harness: 'kimi', wire: 'chat',
      });
      expect(findRoute(cfg, routes, 'primary:gpt-5.6-sol')).toBeNull(); // the route their chats last used
      expect(findRoute(cfg, routes, 'kimi:kimi-k3')).toBeNull(); // DEMO's separate credential
    }
    expect(cfg.institutes.east!.budgets).toEqual({
      monthlyUsd: null, perStudentMonthlyUsd: null,
      perStudentProvider: { 'east-kimi': { usd: 12, renews: 'never' } },
    });
    expect(cfg.institutes.east!.failover).toEqual([]);
    for (const institute of ['demo', 'north', 'west']) {
      expect(routesForActor(cfg, { role: 'student', institute }).some((r) => r.provider === 'east-kimi')).toBe(false);
    }
    expect(cfg.adminRoutes.some((r) => r.provider === 'east-kimi')).toBe(false);
  });
  it('serves on the two DEMO relays only the models a route offers', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {});
    const offered = new Set(Object.values(cfg.institutes).flatMap((i) => [...i.routes, ...(i.staffRoutes ?? [])]).concat(cfg.adminRoutes).map((r) => `${r.provider} ${r.model}`));
    for (const id of ['primary', 'secondary']) {
      for (const [model, slug] of Object.entries(cfg.providers[id]!.models)) {
        if (slug !== null) expect(offered, `${id} serves ${model}, which no route offers`).toContain(`${id} ${model}`);
      }
    }
  });
  it('answers the exam assistant on Secondary GPT-6.2 Astra at medium for every institute, and leaves each chat catalogue alone', () => {
    const cfg = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), { SECONDARY_API_KEY: 'k', SECONDARY_BASE_URL: 'https://relay.example/v1' });
    expect(cfg.examAssistant).toEqual({ route: { provider: 'secondary', model: 'gpt-6.2-astra' }, effort: 'medium' });
    for (const institute of Object.keys(cfg.institutes)) {
      const first = candidateRoutes(cfg, { role: 'student', institute }, [])[0]!;
      expect(resolveRoute(cfg, first), institute).toMatchObject({ id: 'secondary:gpt-6.2-astra', wire: 'responses' });
      expect(clarifierEffort(cfg, first), institute).toEqual({ effort: 'medium', upstream: 'medium' });
    }
    for (const institute of ['north', 'east', 'west']) {
      expect(routesForActor(cfg, { role: 'student', institute }).some((r) => r.provider === 'secondary'), institute).toBe(false);
    }
  });
  it('checks the exam assistant route and its effort like any route', () => {
    const base = `
institutes:
  demo: { label: DEMO, routes: [{ provider: relay, model: gpt-x }] }
  guest: { label: Guest, routes: [] }
adminRoutes: [{ provider: relay, model: gpt-x }]
`;
    expect(loadCourseConfig(write(base), {}).examAssistant).toBeNull();
    expect(loadCourseConfig(write(`${base}examAssistant: { route: { provider: relay, model: gpt-x }, effort: high }\n`), {}).examAssistant)
      .toEqual({ route: { provider: 'relay', model: 'gpt-x' }, effort: 'high' });
    // Without an effort, the assistant keeps asking for the lowest the model offers.
    expect(loadCourseConfig(write(`${base}examAssistant: { route: { provider: relay, model: gpt-x } }\n`), {}).examAssistant)
      .toEqual({ route: { provider: 'relay', model: 'gpt-x' }, effort: null });
    expect(() => loadCourseConfig(write(`${base}examAssistant: { route: { provider: relay, model: gpt-x }, effort: medium }\n`), {})).toThrow(/examAssistant\.effort "medium" is not an effort of model "gpt-x"/);
    expect(() => loadCourseConfig(write(`${base}examAssistant: { route: { provider: relay, model: kimi-y } }\n`), {})).toThrow(/examAssistant\.route: provider "relay" does not serve model "kimi-y"/);
    expect(() => loadCourseConfig(write(`${base}examAssistant: { route: { provider: nobody, model: gpt-x } }\n`), {})).toThrow(ConfigError);
  });
  it('accepts an institute without routes', () => {
    const dir = write(`
institutes:
  demo: { label: DEMO, routes: [{ provider: relay, model: gpt-x }] }
  off: { label: Off, routes: [] }
adminRoutes: [{ provider: relay, model: gpt-x }]
`);
    const cfg = loadCourseConfig(dir, {});
    expect(routesForActor(cfg, { role: 'student', institute: 'off' })).toEqual([]);
    expect(routesForActor(cfg, { role: 'student', institute: 'demo' })).toHaveLength(1);
  });
});
