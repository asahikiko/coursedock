import { z } from 'zod';
import path from 'node:path';

/**
 * Process environment. Everything machine-local or secret lives here; the
 * course configuration (institutes, providers, models) lives in config/*.yaml.
 */
const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('127.0.0.1'),
  DATA_DIR: z.string().default('data'),
  CONFIG_DIR: z.string().default('config'),
  /** Comma-separated course-wide admin emails; the bootstrap authority. */
  ADMIN_EMAILS: z.string().default(''),
  /** `docker` runs every turn in a disposable container; `none` runs the harness on the host (dev only). */
  SANDBOX_MODE: z.enum(['docker', 'none']).default('docker'),
  SANDBOX_IMAGE: z.string().default('coursedock-sandbox:latest'),
  /** Docker network for turn containers. Use an `--internal` network in production so only the relay is reachable. */
  SANDBOX_NETWORK: z.string().default('bridge'),
  SANDBOX_MEMORY: z.string().default('1g'),
  SANDBOX_CPUS: z.string().default('1'),
  SANDBOX_PIDS_LIMIT: z.string().default('256'),
  SANDBOX_TMPFS_SIZE: z.string().default('256m'),
  SANDBOX_WORKSPACE_MAX_BYTES: z.coerce.number().int().positive().default(512 * 1024 * 1024),
  /** How a container reaches the relay. Docker Desktop: host.docker.internal; Linux: the network's gateway IP. */
  RELAY_URL_FROM_SANDBOX: z.string().default(''),
  RELAY_PORT: z.coerce.number().int().positive().default(3100),
  RELAY_HOST: z.string().default('0.0.0.0'),
  TURN_TIMEOUT_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  MAX_CONCURRENT_TURNS: z.coerce.number().int().positive().default(8),
  MAX_CONCURRENT_TURNS_PER_USER: z.coerce.number().int().positive().default(2),
  /** How many project-group invitations one student may send per day (v1's limit); 0 removes the limit. Staff are exempt. */
  GROUP_INVITATION_LIMIT_PER_DAY: z.coerce.number().int().nonnegative().default(20),
  /** Local dev convenience: the harness binaries when SANDBOX_MODE=none. */
  CODEX_BIN: z.string().default('codex'),
  CLAUDE_BIN: z.string().default('claude'),
  KIMI_BIN: z.string().default('kimi'),
  /** Library repository clones: size cap after dropping .git, and the clone timeout. */
  REPO_MAX_BYTES: z.coerce.number().int().positive().default(250 * 1024 * 1024),
  REPO_CLONE_TIMEOUT_MS: z.coerce.number().int().positive().default(120 * 1000),
  /**
   * Exams (docs/exams.md). What a student writes to the exam assistant is the only exam traffic that reaches a model:
   * this many replies are produced at once (each is one streaming call from this process, no container), the rest wait.
   */
  EXAM_MAX_CONCURRENT_CLARIFICATIONS: z.coerce.number().int().positive().default(96),
  EXAM_CLARIFICATION_TIMEOUT_MS: z.coerce.number().int().positive().default(90 * 1000),
  /** Replies from the exam assistant one student may have streaming at once, across the problems they have open. */
  EXAM_MAX_CLARIFICATIONS_PER_USER: z.coerce.number().int().positive().default(2),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Env = z.infer<typeof EnvSchema> & { dataDir: string; configDir: string; adminEmails: Set<string> };

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.parse(source);
  return {
    ...parsed,
    dataDir: path.resolve(parsed.DATA_DIR),
    configDir: path.resolve(parsed.CONFIG_DIR),
    adminEmails: new Set(
      parsed.ADMIN_EMAILS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}
