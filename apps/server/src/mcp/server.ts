import type { RelayGrant } from '../relay/grants.ts';
import { logger } from '../util/log.ts';

const log = logger('mcp');

/**
 * A minimal Model Context Protocol server over Streamable HTTP, served from the
 * relay so a sandbox can reach it with the grant token it already holds. It
 * exposes tools only (no resources, prompts, or server-initiated streams) and
 * answers every POST with a plain JSON-RPC response, which every harness's MCP
 * client accepts. Sessions are not tracked: each tool call authenticates
 * itself through the grant, so there is nothing to resume.
 */
export type McpTool<Ctx> = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Return any JSON value for the model; throw to report an error (the message is shown to the model). */
  handler: (ctx: Ctx, args: Record<string, unknown>) => Promise<unknown>;
};

export type McpHttpServer = {
  name: string;
  handle: (request: Request, grant: RelayGrant) => Promise<Response>;
};

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

export function createMcpServer<Ctx>(opts: {
  name: string;
  version?: string;
  instructions?: string;
  tools: McpTool<Ctx>[];
  /** Resolve the calling turn's context from its grant; null refuses the call. */
  context: (grant: RelayGrant) => Ctx | null;
}): McpHttpServer {
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const rpcError = (id: JsonRpcRequest['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  const handleOne = async (msg: JsonRpcRequest, grant: RelayGrant): Promise<unknown | null> => {
    const id = msg.id;
    const method = String(msg.method ?? '');
    const isNotification = id === undefined;
    if (msg.jsonrpc !== '2.0' || !method) return isNotification ? null : rpcError(id, -32600, 'Invalid request');
    log.debug('request', { server: opts.name, method, tool: method === 'tools/call' ? msg.params?.name : undefined, attemptId: grant.attemptId });
    switch (method) {
      case 'initialize': {
        const requested = String(msg.params?.protocolVersion ?? '');
        return { jsonrpc: '2.0', id, result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: opts.name, version: opts.version ?? '1.0.0' },
          ...(opts.instructions ? { instructions: opts.instructions } : {}),
        } };
      }
      case 'ping':
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: opts.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } };
      case 'tools/call': {
        const tool = byName.get(String(msg.params?.name ?? ''));
        if (!tool) return rpcError(id, -32602, `Unknown tool ${msg.params?.name}`);
        const ctx = opts.context(grant);
        if (!ctx) return rpcError(id, -32001, 'This turn is no longer running');
        const args = msg.params?.arguments && typeof msg.params.arguments === 'object' && !Array.isArray(msg.params.arguments) ? msg.params.arguments : {};
        try {
          log.info('tool call', { server: opts.name, tool: tool.name, attemptId: grant.attemptId, userId: grant.userId });
          const value = await tool.handler(ctx, args);
          const text = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
          const structured = value && typeof value === 'object' && !Array.isArray(value) ? { structuredContent: value } : {};
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false, ...structured } };
        } catch (err) {
          const message = String((err as Error)?.message ?? err);
          log.warn('tool failed', { server: opts.name, tool: tool.name, attemptId: grant.attemptId, error: message });
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } };
        }
      }
      default:
        if (method.startsWith('notifications/')) return null;
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
    }
  };

  return {
    name: opts.name,
    async handle(request, grant) {
      if (request.method === 'GET' || request.method === 'DELETE') {
        // No server-initiated stream and no sessions to close; clients treat 405 as "not supported".
        return new Response(null, { status: 405, headers: { allow: 'POST' } });
      }
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
      let body: unknown;
      try { body = await request.json(); } catch { return json(rpcError(null, -32700, 'Parse error'), 400); }
      if (Array.isArray(body)) {
        const responses = (await Promise.all(body.map((m) => handleOne(m as JsonRpcRequest, grant)))).filter((r) => r !== null);
        return responses.length ? json(responses) : new Response(null, { status: 202 });
      }
      const response = await handleOne(body as JsonRpcRequest, grant);
      return response === null ? new Response(null, { status: 202 }) : json(response);
    },
  };
}
