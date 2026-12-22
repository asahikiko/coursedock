import { describe, it, expect } from 'vitest';
import { dockerRunArgs, WORKSPACE, AGENT_HOME } from '../src/sandbox/process.ts';

describe('dockerRunArgs', () => {
  const args = dockerRunArgs(
    { name: 'd8-test', workspaceDir: '/data/workspaces/chat-1-user-1', homeDir: '/data/attempts/a/home', mounts: [{ host: '/lib/x', container: '/workspace/lib', readonly: true }], env: { OPENAI_API_KEY: 'd8k_tok', OPENAI_BASE_URL: 'http://relay/v1' }, argv: ['codex', 'app-server'] },
    { image: 'img:latest', network: 'sandbox-net', memory: '1g', cpus: '1', pidsLimit: '256', tmpfsSize: '256m' },
    ['--add-host', 'host.docker.internal:host-gateway'],
  );
  it('keeps the hardening flags v1 established', () => {
    for (const flag of ['--rm', '--interactive', '--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']) expect(args).toContain(flag);
    expect(args.slice(args.indexOf('--pids-limit'), args.indexOf('--pids-limit') + 2)).toEqual(['--pids-limit', '256']);
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'sandbox-net']);
  });
  it('mounts workspace and HOME read-write, extra mounts as declared, and sets HOME', () => {
    expect(args).toContain(`type=bind,source=/data/workspaces/chat-1-user-1,target=${WORKSPACE}`);
    expect(args).toContain(`type=bind,source=/data/attempts/a/home,target=${AGENT_HOME}`);
    expect(args).toContain('type=bind,source=/lib/x,target=/workspace/lib,readonly');
    expect(args).toContain(`HOME=${AGENT_HOME}`);
    expect(args).toContain('OPENAI_API_KEY=d8k_tok');
  });
  it('ends with the image and the harness argv', () => {
    expect(args.slice(-3)).toEqual(['img:latest', 'codex', 'app-server']);
    expect(args.indexOf('--add-host')).toBeGreaterThan(0);
  });
});
