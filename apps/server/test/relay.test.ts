import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { startFakeProvider } from './fake-provider.ts';
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { createRelayApp } from '../src/relay/server.ts';
import type { TokenUsage } from '@coursedock/contracts';

let fake: Awaited<ReturnType<typeof startFakeProvider>>;
let relayPort: number;
let relayServer: ReturnType<typeof serve>;
const grants = new RelayGrants();

beforeAll(async () => {
  fake = await startFakeProvider({ port: 0 });
  const config = loadCourseConfig(path.join(import.meta.dirname, 'fixtures/config-fake'), { FAKE_API_KEY: 'real-secret-key' });
  // The fixture points at :3199 for the dev script; the test must not depend on that port being free.
  config.providers.fake!.endpoints = { responses: `http://127.0.0.1:${fake.port}/v1`, chat: `http://127.0.0.1:${fake.port}/v1`, anthropic: `http://127.0.0.1:${fake.port}` };
  const app = createRelayApp(config, grants);
  await new Promise<void>((resolve) => { relayServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => { relayPort = info.port; resolve(); }); });
});
afterAll(async () => { await fake.close(); relayServer.close(); });

function grant(wire: 'responses' | 'chat' | 'anthropic', model: string, over: Partial<Parameters<RelayGrants['issue']>[0]> = {}) {
  const usages: TokenUsage[] = [];
  const g = grants.issue({ attemptId: 'a1', userId: 1, providerId: 'fake', canonicalModel: model, upstreamModel: `${model}-upstream`, wire, onUsage: (u) => usages.push(u), checkBudget: () => null, ...over });
  return { g, usages };
}

describe('relay', () => {
  it('rejects unknown tokens and wrong wires', async () => {
    const r1 = await fetch(`http://127.0.0.1:${relayPort}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{}' });
    expect(r1.status).toBe(401);
    const { g } = grant('chat', 'kimi-fake');
    const r2 = await fetch(`http://127.0.0.1:${relayPort}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: '{}' });
    expect(r2.status).toBe(400);
  });

  it('swaps the grant for the real key, rewrites the model, streams, and meters Responses usage', async () => {
    const { g, usages } = grant('responses', 'gpt-fake');
    const res = await fetch(`http://127.0.0.1:${relayPort}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-fake', stream: true, input: 'hi' }) });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('response.completed');
    const last = fake.requests.at(-1)!;
    expect(last.headers.authorization).toBe('Bearer real-secret-key');
    expect(last.body.model).toBe('gpt-fake-upstream');
    expect(usages).toEqual([{ inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 0, totalTokens: 150 }]);
  });

  it('forwards the client identity headers but never its credential or host', async () => {
    const { g } = grant('responses', 'gpt-fake');
    await fetch(`http://127.0.0.1:${relayPort}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json', 'user-agent': 'codex_cli_rs/0.153.4', originator: 'codex_cli_rs', 'openai-beta': 'responses=experimental', session_id: 'abc', cookie: 'secret=1' }, body: JSON.stringify({ model: 'x', input: 'hi' }) });
    const h = fake.requests.at(-1)!.headers;
    expect(h['user-agent']).toBe('codex_cli_rs/0.153.4');
    expect(h['originator']).toBe('codex_cli_rs');
    expect(h['openai-beta']).toBe('responses=experimental');
    expect(h['session_id']).toBe('abc');
    expect(h['authorization']).toBe('Bearer real-secret-key');
    expect(h['cookie']).toBeUndefined();
    expect(h['host']).toContain('127.0.0.1');
  });

  it('forces include_usage on streamed chat completions and meters them', async () => {
    const { g, usages } = grant('chat', 'kimi-fake');
    const res = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'x', stream: true, messages: [] }) });
    expect(res.status).toBe(200);
    await res.text();
    expect(fake.requests.at(-1)!.body.stream_options).toEqual({ include_usage: true });
    expect(usages[0]).toMatchObject({ inputTokens: 100, cachedInputTokens: 10, outputTokens: 25 });
  });

  it('uses x-api-key for Anthropic and combines start/delta usage', async () => {
    const { g, usages } = grant('anthropic', 'claude-fake');
    const res = await fetch(`http://127.0.0.1:${relayPort}/v1/messages`, { method: 'POST', headers: { 'x-api-key': g.token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'x', stream: true, max_tokens: 10, messages: [] }) });
    expect(res.status).toBe(200);
    await res.text();
    const last = fake.requests.at(-1)!;
    expect(last.headers['x-api-key']).toBe('real-secret-key');
    expect(last.headers['anthropic-version']).toBe('2023-06-01');
    expect(usages[0]).toMatchObject({ inputTokens: 135, cachedInputTokens: 40, cacheWriteInputTokens: 15, outputTokens: 28 });
  });

  it('refuses when the budget check fails', async () => {
    const { g } = grant('responses', 'gpt-fake', { checkBudget: () => 'over budget' });
    const res = await fetch(`http://127.0.0.1:${relayPort}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: '{"model":"x"}' });
    expect(res.status).toBe(429);
    expect(((await res.json()) as any).error.code).toBe('cost_budget_exhausted');
  });
});
