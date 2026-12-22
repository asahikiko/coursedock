import { Hono } from 'hono';
import type { CourseConfig } from '../config/load.ts';
import type { RelayGrants, RelayGrant } from './grants.ts';
import { createUsageScanner } from './usage-parsers.ts';
import { logger } from '../util/log.ts';
import type { WireApi } from '@coursedock/contracts';
import type { McpHttpServer } from '../mcp/server.ts';

const log = logger('relay');

/** Never forwarded upstream: connection management, sizing, and the sandbox's own credential. */
const STRIP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-connection', 'authorization', 'x-api-key', 'accept-encoding', 'cookie', 'expect']);

/**
 * The provider relay. Sandboxed agents are configured with this server as their
 * "API" and a per-attempt grant token as their "key". The relay authenticates
 * the grant, rewrites the model to the provider's slug, injects the real
 * credential, streams the upstream response back untouched, and meters usage
 * from the response itself, so billing does not depend on what a harness
 * chooses to report.
 */
export function createRelayApp(config: CourseConfig, grants: RelayGrants, opts: { mcp?: McpHttpServer[] } = {}) {
  const app = new Hono();

  const authenticate = (authorization?: string, apiKey?: string): RelayGrant | null => {
    const bearer = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const token = bearer || apiKey;
    return token ? grants.lookup(token) : null;
  };

  const errorBody = (wire: WireApi, status: number, code: string, message: string) => {
    if (wire === 'anthropic') return { type: 'error', error: { type: code, message } };
    return { error: { message, type: code, code, status } };
  };

  const forward = async (c: any, wire: WireApi, suffix: string) => {
    const grant = authenticate(c.req.header('authorization'), c.req.header('x-api-key'));
    if (!grant) return c.json(errorBody(wire, 401, 'invalid_grant', 'Unknown or expired relay grant'), 401);
    if (grant.wire !== wire) {
      return c.json(errorBody(wire, 400, 'wrong_wire', `This grant speaks ${grant.wire}, not ${wire}`), 400);
    }
    const provider = config.providers[grant.providerId];
    const base = provider?.endpoints[wire];
    if (!provider || !base) return c.json(errorBody(wire, 502, 'provider_unavailable', 'Provider not configured'), 502);
    if (!provider.apiKey) return c.json(errorBody(wire, 503, 'provider_key_missing', `${provider.apiKeyEnv} is not set`), 503);
    const refusal = grant.checkBudget();
    if (refusal) return c.json(errorBody(wire, 429, 'cost_budget_exhausted', refusal), 429);

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(errorBody(wire, 400, 'bad_json', 'Request body must be JSON'), 400);
    }
    body.model = grant.upstreamModel;
    if (wire === 'chat' && body.stream) {
      body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
    }

    // Pass the client's headers through so the provider sees the real harness
    // (Primary, for one, refuses anything that is not a Codex client by its
    // User-Agent/originator headers). Only hop-by-hop and credential headers are replaced.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.req.header() as Record<string, string>)) {
      if (!STRIP_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
    }
    headers['content-type'] = 'application/json';
    if (!headers.accept) headers.accept = 'application/json';
    Object.assign(headers, provider.headers ?? {});
    if (wire === 'anthropic') {
      headers['x-api-key'] = provider.apiKey;
      if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['authorization'] = `Bearer ${provider.apiKey}`;
    }
    const url = base.replace(/\/+$/, '') + suffix;
    const started = Date.now();
    let upstream: Response;
    try {
      upstream = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: c.req.raw.signal });
    } catch (err) {
      log.warn('upstream fetch failed', { provider: grant.providerId, error: String(err) });
      return c.json(errorBody(wire, 502, 'upstream_unreachable', 'Provider request failed'), 502);
    }

    const respHeaders = new Headers();
    for (const [k, v] of upstream.headers) {
      if (['content-type', 'cache-control', 'x-request-id', 'request-id'].includes(k.toLowerCase())) respHeaders.set(k, v);
    }
    if (!upstream.ok) {
      const text = await upstream.text();
      grant.onUpstreamError?.(upstream.status, text);
      log.warn('upstream error', { provider: grant.providerId, status: upstream.status, snippet: text.slice(0, 200) });
      return new Response(text, { status: upstream.status, headers: respHeaders });
    }

    const scanner = createUsageScanner(wire);
    const isSse = (upstream.headers.get('content-type') ?? '').includes('text/event-stream');
    const decoder = new TextDecoder();
    const commit = () => {
      const u = scanner.usage();
      if (u) grant.onUsage(u);
      log.debug('upstream call done', { provider: grant.providerId, ms: Date.now() - started, usage: u ?? undefined });
    };
    if (!upstream.body) return new Response(null, { status: upstream.status, headers: respHeaders });
    if (!isSse) {
      const text = await upstream.text();
      scanner.feedJson(text);
      commit();
      return new Response(text, { status: upstream.status, headers: respHeaders });
    }
    const tee = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        scanner.feedSse(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
      flush() {
        commit();
      },
    });
    return new Response(upstream.body.pipeThrough(tee), { status: upstream.status, headers: respHeaders });
  };

  app.post('/v1/responses', (c) => forward(c, 'responses', '/responses'));
  app.post('/v1/chat/completions', (c) => forward(c, 'chat', '/chat/completions'));
  app.post('/v1/messages', (c) => forward(c, 'anthropic', '/v1/messages'));
  app.post('/v1/messages/count_tokens', (c) => forward(c, 'anthropic', '/v1/messages/count_tokens'));
  app.get('/v1/models', (c) => {
    const grant = authenticate(c.req.header('authorization'), c.req.header('x-api-key'));
    if (!grant) return c.json({ error: { message: 'Unknown relay grant' } }, 401);
    return c.json({ object: 'list', data: [{ id: grant.canonicalModel, object: 'model', owned_by: 'coursedock' }] });
  });
  // Server-side MCP tool servers (connectors) that a sandbox reaches with its grant token;
  // the only way for a tool to act on GitHub or the platform without a credential in the container.
  for (const server of opts.mcp ?? []) {
    app.all(`/mcp/${server.name}`, async (c) => {
      const grant = authenticate(c.req.header('authorization'), c.req.header('x-api-key'));
      if (!grant) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or expired relay grant' } }, 401);
      return server.handle(c.req.raw, grant);
    });
  }
  app.get('/healthz', (c) => c.json({ ok: true, grants: grants.size() }));
  app.all('*', (c) => c.json({ error: { message: `Unsupported relay path ${c.req.path}` } }, 404));
  return app;
}
