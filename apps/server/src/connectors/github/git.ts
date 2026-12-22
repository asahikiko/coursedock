import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../util/log.ts';

const log = logger('github:git');
const CLONE_TIMEOUT_MS = 120_000;

export class GitError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

/**
 * Runs git with a brokered installation token that lives only in this child
 * process's environment: never on argv, never in the clone's config, never in
 * the sandbox. Ported from v1.
 */
export function execGit(args: string[], opts: { cwd: string; token?: string; timeout?: number }): Promise<{ stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  if (opts.token) {
    env.GIT_CONFIG_COUNT = '3';
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString('base64')}`;
    env.GIT_CONFIG_KEY_1 = 'protocol.ext.allow';
    env.GIT_CONFIG_VALUE_1 = 'never';
    env.GIT_CONFIG_KEY_2 = 'protocol.file.allow';
    env.GIT_CONFIG_VALUE_2 = 'never';
  }
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: opts.cwd, env, timeout: opts.timeout ?? CLONE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) });
      const detail = String(stderr || err.message).trim().split('\n').slice(-3).join(' | ');
      reject(new GitError(`git ${args[0]} failed: ${detail}`.slice(0, 600)));
    });
  });
}

const transient = (e: unknown) => /(gnutls recv error|tls connection|connection (reset|timed out|closed)|early eof|unexpected disconnect|http\/2 stream|could not resolve host|failed to connect)/i.test(String((e as Error)?.message ?? ''));

export async function execGitRetry(args: string[], opts: { cwd: string; token?: string }, attempts = 3) {
  let failure: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await execGit(args, opts); } catch (err) {
      failure = err;
      if (attempt === attempts || !transient(err)) throw err;
      log.warn(`transient git ${args[0]} failure, retrying`, { attempt });
      await new Promise((r) => setTimeout(r, attempt * 200));
    }
  }
  throw failure;
}

export type RepoCheckout = { id: number; githubRepoId: number; cloneUrl: string; defaultBranch: string; branchName: string };

/** Clone or refresh the per-chat checkout and put it on the chat's branch. */
export async function prepareCheckout(rootDir: string, chatId: number, repo: RepoCheckout, tokenFor: () => Promise<string | undefined>): Promise<string> {
  fs.mkdirSync(rootDir, { recursive: true });
  const dir = path.join(rootDir, `chat-${chatId}-repo-${repo.id}`);
  const token = await tokenFor();
  if (!fs.existsSync(path.join(dir, '.git'))) {
    const temp = `${dir}.new-${crypto.randomBytes(6).toString('hex')}`;
    fs.rmSync(temp, { recursive: true, force: true });
    try {
      await execGitRetry(['-c', 'core.symlinks=false', 'clone', '--no-tags', '--origin', 'origin', '--', repo.cloneUrl, temp], { cwd: rootDir, token });
      fs.renameSync(temp, dir);
    } catch (err) {
      fs.rmSync(temp, { recursive: true, force: true });
      throw err;
    }
  } else {
    await execGit(['remote', 'set-url', 'origin', repo.cloneUrl], { cwd: dir });
    await execGitRetry(['fetch', '--no-tags', 'origin'], { cwd: dir, token });
  }
  await execGit(['config', 'core.symlinks', 'false'], { cwd: dir });
  await execGit(['config', 'user.name', 'CourseDock AI TA'], { cwd: dir });
  await execGit(['config', 'user.email', 'coursedock-ai-ta@users.noreply.github.com'], { cwd: dir });
  const excludePath = path.join(dir, '.git', 'info', 'exclude');
  let exclude = '';
  try { exclude = fs.readFileSync(excludePath, 'utf8'); } catch { /* fresh clone */ }
  // The instruction files are rewritten each turn; uploads/ holds files the student sent to the chat, not to the repository.
  for (const line of ['AGENTS.md', 'CLAUDE.md', 'uploads/']) if (!exclude.split('\n').includes(line)) fs.appendFileSync(excludePath, `\n${line}\n`);

  const local = await execGit(['branch', '--list', repo.branchName], { cwd: dir });
  if (local.stdout.trim()) {
    await execGit(['checkout', repo.branchName], { cwd: dir });
  } else {
    let remoteBranch = false;
    try { await execGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${repo.branchName}`], { cwd: dir }); remoteBranch = true; } catch { /* new branch */ }
    await execGit(remoteBranch ? ['checkout', '-b', repo.branchName, `origin/${repo.branchName}`] : ['checkout', '-b', repo.branchName, `origin/${repo.defaultBranch}`], { cwd: dir });
  }
  try { await execGit(['merge', '--ff-only', `origin/${repo.branchName}`], { cwd: dir }); } catch { /* no remote ref or locally ahead */ }
  return dir;
}

/** Commit whatever the turn changed and push the chat branch. Returns the new HEAD or null when nothing changed. */
export async function syncCheckout(dir: string, chatId: number, branchName: string, tokenFor: () => Promise<string | undefined>, message?: string): Promise<string | null> {
  const status = await execGit(['status', '--porcelain', '--untracked-files=all'], { cwd: dir });
  if (!status.stdout.trim()) return null;
  await execGit(['add', '-A', '--', '.'], { cwd: dir });
  try { await execGit(['diff', '--cached', '--quiet'], { cwd: dir }); return null; } catch { /* staged changes exist */ }
  await execGit(['commit', '-m', message?.trim() || `AI TA: update from chat ${chatId}`], { cwd: dir });
  await execGitRetry(['push', 'origin', `HEAD:refs/heads/${branchName}`], { cwd: dir, token: await tokenFor() });
  return (await execGit(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
}
