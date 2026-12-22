import { describe, it, expect } from 'vitest';
import { codexHarness } from '../src/harness/codex.ts';
import { claudeCodeHarness } from '../src/harness/claude-code.ts';
import { kimiHarness } from '../src/harness/kimi.ts';
import { MCP_TOOL_TIMEOUT_SEC, type TurnContext } from '../src/harness/types.ts';

const ctx: TurnContext = {
  attemptId: 'a', workspacePath: '/workspace', homePath: '/home/agent', relayBaseUrl: 'http://relay:3100', relayToken: 'd8k_tok',
  model: { canonical: 'm', upstream: 'm-up', effort: 'medium', upstreamEffort: 'medium', wire: 'responses' },
  instructions: 'do things', transcript: [], prompt: 'hi', imagePaths: [],
  mcpServers: { github: { url: 'http://relay:3100/mcp/github', headers: { Authorization: 'Bearer d8k_tok' } } },
  signal: new AbortController().signal,
};

describe('remote MCP servers reach every harness with their headers', () => {
  it('Codex: url, http_headers and a long tool timeout in config.toml', () => {
    const toml = codexHarness.prepare(ctx).homeFiles.find((f) => f.relPath === '.codex/config.toml')!.content;
    expect(toml).toContain('[mcp_servers."github"]');
    expect(toml).toContain('url = "http://relay:3100/mcp/github"');
    expect(toml).toContain(`tool_timeout_sec = ${MCP_TOOL_TIMEOUT_SEC}`);
    expect(toml).toContain('[mcp_servers."github".http_headers]\n"Authorization" = "Bearer d8k_tok"');
  });
  it('Claude Code: --mcp-config with an http server and headers, and MCP_TOOL_TIMEOUT', () => {
    const launch = claudeCodeHarness.prepare({ ...ctx, model: { ...ctx.model, wire: 'anthropic' } });
    const json = JSON.parse(launch.argv[launch.argv.indexOf('--mcp-config') + 1]!);
    expect(json.mcpServers.github).toEqual({ type: 'http', url: 'http://relay:3100/mcp/github', headers: { Authorization: 'Bearer d8k_tok' } });
    expect(launch.env.MCP_TOOL_TIMEOUT).toBe(String(MCP_TOOL_TIMEOUT_SEC * 1000));
  });
  it('Kimi Code: url and headers in mcp.json', () => {
    const launch = kimiHarness.prepare({ ...ctx, model: { ...ctx.model, wire: 'chat' } });
    const json = JSON.parse(launch.homeFiles.find((f) => f.relPath === '.kimi-code/mcp.json')!.content);
    expect(json.mcpServers.github).toEqual({ url: 'http://relay:3100/mcp/github', headers: { Authorization: 'Bearer d8k_tok' } });
  });
});

describe('Codex gives up on a broken provider quickly', () => {
  it('caps request and stream retries on the relay provider', () => {
    const toml = codexHarness.prepare(ctx).homeFiles.find((f) => f.relPath === '.codex/config.toml')!.content;
    expect(toml).toContain([
      '[model_providers.relay]',
      'name = "CourseDock relay"',
      'base_url = "http://relay:3100/v1"',
      'env_key = "OPENAI_API_KEY"',
      'wire_api = "responses"',
      'requires_openai_auth = true',
      'request_max_retries = 2',
      'stream_max_retries = 1',
    ].join('\n'));
  });
});
