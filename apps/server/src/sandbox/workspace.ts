import fs from 'node:fs';
import path from 'node:path';

export function workspaceDirFor(dataDir: string, chatId: number, userId: number): string {
  const dir = path.join(dataDir, 'workspaces', `chat-${chatId}-user-${userId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Every user's workspace of one chat: a discussion has one per participant who summoned the AI. */
export function removeThreadWorkspaces(dataDir: string, chatId: number) {
  const root = path.join(dataDir, 'workspaces');
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (name === `chat-${chatId}` || name.startsWith(`chat-${chatId}-user-`)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

export function attemptHomeDir(dataDir: string, attemptId: string): string {
  const dir = path.join(dataDir, 'attempts', attemptId, 'home');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeAttemptDir(dataDir: string, attemptId: string) {
  fs.rmSync(path.join(dataDir, 'attempts', attemptId), { recursive: true, force: true });
}

export function writeFiles(baseDir: string, files: Array<{ relPath: string; content: string; mode?: number }>) {
  for (const f of files) {
    const target = path.join(baseDir, f.relPath);
    if (!target.startsWith(baseDir)) throw new Error(`refusing to write outside ${baseDir}: ${f.relPath}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, { mode: f.mode ?? 0o600 });
  }
}

/** Sum of file sizes under a directory, ignoring symlinks so a student cannot inflate the count. */
export function directoryBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(current, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* vanished */ } }
    }
  }
  return total;
}

/** Folders a tool fills on its own (package installs, VCS, harness scratch): listed as one entry each, never walked. */
const TOOL_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.codex', '.claude', '.kimi']);
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];

export type WorkspaceEntry = { path: string; size: number; mtime: string; kind?: 'folder' };

/**
 * What the student sees in the Workspace panel: every file they may download,
 * plus each tool folder as a single entry carrying its total size, so the
 * space a `.venv` or `node_modules` takes is visible and deletable.
 */
export function listWorkspaceFiles(dir: string, limit = 500): WorkspaceEntry[] {
  const out: WorkspaceEntry[] = [];
  const walk = (current: string, rel: string) => {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return;
      if (e.isSymbolicLink()) continue;
      const p = path.join(current, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && TOOL_DIRS.has(e.name)) {
        const st = fs.statSync(p);
        out.push({ path: r, size: directoryBytes(p), mtime: st.mtime.toISOString(), kind: 'folder' });
      } else if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && !INSTRUCTION_FILES.includes(r)) {
        const st = fs.statSync(p);
        out.push({ path: r, size: st.size, mtime: st.mtime.toISOString() });
      }
    }
  };
  walk(dir, '');
  return out;
}

/**
 * Resolve a student-supplied relative path inside the workspace, or null when
 * it escapes the folder or names the course instruction files the next turn
 * rewrites anyway. Tool folders are fair game: they are where a full
 * workspace's bytes usually hide.
 */
export function workspaceTarget(dir: string, rel: string): string | null {
  const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('\0')) return null;
  const parts = clean.split('/').filter((x) => x && x !== '.');
  if (!parts.length || parts.includes('..')) return null;
  if (parts.length === 1 && INSTRUCTION_FILES.includes(parts[0]!)) return null;
  const target = path.resolve(dir, ...parts);
  return target.startsWith(dir + path.sep) ? target : null;
}

/** Delete one file or folder the student can see. Returns false when there was nothing to delete. */
export function deleteWorkspacePath(dir: string, rel: string): boolean {
  const target = workspaceTarget(dir, rel);
  if (!target) return false;
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch { return false; }
  if (st.isSymbolicLink()) { fs.rmSync(target, { force: true }); return true; }
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

/**
 * Empty the workspace of everything but the instruction files, tool folders
 * included. Returns the number of entries
 * removed. A workspace over the size limit cannot be shrunk by the agent — its
 * turns are stopped as they start — so this is the student's way out.
 */
export function clearWorkspace(dir: string): number {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const e of entries) {
    if (INSTRUCTION_FILES.includes(e.name)) continue;
    fs.rmSync(path.join(dir, e.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
