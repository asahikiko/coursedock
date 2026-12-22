import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { logger } from '../util/log.ts';

const log = logger('sandbox');

export type Mount = { host: string; container: string; readonly: boolean };

export type SandboxSpec = {
  name: string;
  /** Host directory of the durable per-chat workspace; mounted rw at /workspace. */
  workspaceDir: string;
  /** Host directory of the disposable HOME for this attempt; mounted rw at /home/agent. */
  homeDir: string;
  mounts: Mount[];
  env: Record<string, string>;
  argv: string[];
};

export type SandboxLimits = {
  image: string;
  network: string;
  memory: string;
  cpus: string;
  pidsLimit: string;
  tmpfsSize: string;
};

export type ProcessHandle = {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Resolves with the exit code once the process is gone. */
  exited: Promise<number | null>;
  /** Best-effort graceful stop then force kill. */
  kill(): Promise<void>;
};

export const WORKSPACE = '/workspace';
export const AGENT_HOME = '/home/agent';

function wrap(child: ChildProcessWithoutNullStreams, killer: () => Promise<void>): ProcessHandle {
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.once('error', () => resolve(null));
  });
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill: killer };
}

/** The exact `docker run` argument list, kept pure so tests can pin the hardening flags. */
export function dockerRunArgs(spec: SandboxSpec, limits: SandboxLimits, extraDockerArgs: string[] = []): string[] {
  const args = [
    'run', '--rm', '--interactive', '--init',
    '--name', spec.name,
    '--label', 'com.coursedock.sandbox=true',
    '--read-only',
    '--security-opt', 'no-new-privileges',
    '--cap-drop', 'ALL',
    '--pids-limit', limits.pidsLimit,
    '--memory', limits.memory,
    '--cpus', limits.cpus,
    '--network', limits.network,
    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${limits.tmpfsSize}`,
    '--workdir', WORKSPACE,
    ...extraDockerArgs,
  ];
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  if (Number.isInteger(uid) && Number.isInteger(gid)) args.push('--user', `${uid}:${gid}`);
  args.push('--mount', `type=bind,source=${spec.workspaceDir},target=${WORKSPACE}`);
  args.push('--mount', `type=bind,source=${spec.homeDir},target=${AGENT_HOME}`);
  for (const m of spec.mounts) {
    args.push('--mount', `type=bind,source=${m.host},target=${m.container}${m.readonly ? ',readonly' : ''}`);
  }
  const env = { ...spec.env, HOME: AGENT_HOME };
  for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
  args.push(limits.image, ...spec.argv);
  return args;
}

/** One disposable container per attempt; the workspace bind mount is the only durable state. */
export function runDockerSandbox(spec: SandboxSpec, limits: SandboxLimits, extraDockerArgs: string[] = []): ProcessHandle {
  const args = dockerRunArgs(spec, limits, extraDockerArgs);
  log.debug('docker run', { name: spec.name, argv: spec.argv });
  const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], env: dockerClientEnv() });
  return wrap(child, async () => {
    // Killing the client can orphan the container; remove it by name and only then kill the client.
    await new Promise<void>((resolve) => {
      const rm = spawn('docker', ['rm', '--force', spec.name], { stdio: 'ignore', env: dockerClientEnv() });
      rm.once('exit', () => resolve());
      rm.once('error', () => resolve());
    });
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1000).unref();
    }
  });
}

/** Dev mode without Docker: run the harness on the host with the workspace as cwd. */
export function runHostProcess(spec: SandboxSpec & { hostWorkspaceDir: string; hostHomeDir: string }): ProcessHandle {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: spec.hostHomeDir,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...spec.env,
  };
  const [cmd, ...rest] = spec.argv;
  const child = spawn(cmd!, rest, { cwd: spec.hostWorkspaceDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  return wrap(child, async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1500).unref();
    }
  });
}

/** The docker client sees only what it needs; provider keys never reach it. */
function dockerClientEnv(): Record<string, string> {
  const keep = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'TMPDIR', 'LANG'];
  const out: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}
