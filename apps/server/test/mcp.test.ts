import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { createMcpServer } from '../src/mcp/server.ts';
import { RelayGrants, type RelayGrant } from '../src/relay/grants.ts';
import { createRelayApp } from '../src/relay/server.ts';
import { loadCourseConfig } from '../src/config/load.ts';

const grants = new RelayGrants();
const grant = grants.issue({ attemptId: 'att-1', userId: 1, providerId: 'fake', canonicalModel: 'm', upstreamModel: 'm', wire: 'chat', onUsage: () => {}, checkBudget: () => null });
const server = createMcpServer<{ who: string }>({
  name: 'echo',
  tools: [
    { name: 'say', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, handler: async (ctx, args) => ({ said: `${ctx.who}: ${args.text}` }) },
    { name: 'boom', description: 'fails', inputSchema: { type: 'object', properties: {} }, handler: async () => { throw new Error('no such luck'); } },
  ],
  context: (g: RelayGrant) => (g.attemptId === 'att-1' ? { who: 'u1' } : null),
});
const rpc = (body: unknown, g: RelayGrant = grant) => server.handle(new Request('http://relay/mcp/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), g);
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

describe('MCP over HTTP', () => {
  it('initialises, lists tools and calls them with the grant-derived context', async () => {
    const init = await json(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }));
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo.name).toBe('echo');
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    const list = await json(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    expect(list.result.tools.map((t: any) => t.name)).toEqual(['say', 'boom']);
    const call = await json(rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'say', arguments: { text: 'hi' } } }));
    expect(call.result.isError).toBe(false);
    expect(call.result.structuredContent).toEqual({ said: 'u1: hi' });
    expect(JSON.parse(call.result.content[0].text)).toEqual({ said: 'u1: hi' });
  });

  it('reports tool failures as tool errors, unknown methods as JSON-RPC errors, and refuses unknown attempts', async () => {
    const boom = await json(rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom', arguments: {} } }));
    expect(boom.result.isError).toBe(true);
    expect(boom.result.content[0].text).toBe('no such luck');
    const unknown = await json(rpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' }));
    expect(unknown.error.code).toBe(-32601);
    const other = grants.issue({ attemptId: 'att-2', userId: 2, providerId: 'fake', canonicalModel: 'm', upstreamModel: 'm', wire: 'chat', onUsage: () => {}, checkBudget: () => null });
    const refused = await json(rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'say', arguments: { text: 'x' } } }, other));
    expect(refused.error.code).toBe(-32001);
    expect((await server.handle(new Request('http://relay/mcp/echo', { method: 'GET' }), grant)).status).toBe(405);
  });

  it('is reachable on the relay only with a valid grant', async () => {
    const config = loadCourseConfig(path.join(import.meta.dirname, 'fixtures/config-fake'), { FAKE_API_KEY: 'k' });
    const app = createRelayApp(config, grants, { mcp: [server] });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const anon = await app.request('/mcp/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(anon.status).toBe(401);
    const ok = await app.request('/mcp/echo', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${grant.token}` }, body });
    expect(ok.status).toBe(200);
    expect((await json(ok)).result.tools).toHaveLength(2);
    expect((await app.request('/mcp/nope', { method: 'POST', headers: { authorization: `Bearer ${grant.token}` }, body })).status).toBe(404);
  });
});
