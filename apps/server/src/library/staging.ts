import fs from 'node:fs';
import path from 'node:path';
import type { Mount } from '../sandbox/process.ts';
import type { LibraryFileRow, LibraryItemRow } from '../db/library.ts';

/** Folder name inside the workspace where active Library items appear during a turn. */
export const LIBRARY_DIR_NAME = 'library';

export type StagedLibrary = {
  /** Entry names as the model sees them under `library/`. */
  entries: string[];
  /** Extra read-only bind mount for docker mode; null in host mode (symlinks are used instead). */
  mount: Mount | null;
  /** Removes what was placed in the workspace. Stored files are never touched. */
  cleanup: () => void;
};

export const sanitizeName = (name: string) => (path.basename(String(name)).replace(/[\\/:\0]/g, '_').trim() || 'file').slice(0, 120);

export function unique(name: string, taken: Set<string>): string {
  let candidate = name;
  let i = 2;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  while (taken.has(candidate.toLowerCase())) candidate = `${stem}-${i++}${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

/** Hard-links a file (same filesystem, no bytes copied) and falls back to a copy. */
export function linkOrCopy(source: string, target: string) {
  try { fs.linkSync(source, target); } catch { fs.copyFileSync(source, target); }
}

function linkTree(source: string, target: string) {
  fs.mkdirSync(target, { recursive: true });
  for (const e of fs.readdirSync(source, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const s = path.join(source, e.name);
    const t = path.join(target, e.name);
    if (e.isDirectory()) linkTree(s, t);
    else if (e.isFile()) linkOrCopy(s, t);
  }
}

/**
 * Places the student's active Library items under `library/` in the workspace
 * for one turn. A single-file item appears as that file (named after the item),
 * a bundle or repository as a folder. Docker mode hard-links the files into a
 * per-attempt stage directory that is bind-mounted read-only over
 * /workspace/library; host mode symlinks them, which the workspace listing and
 * size accounting already ignore. Either way the persistent workspace keeps
 * nothing after `cleanup`.
 */
export function stageLibrary(opts: {
  dataDir: string;
  attemptId: string;
  hostWorkspace: string;
  docker: boolean;
  items: Array<{ item: LibraryItemRow; files: LibraryFileRow[] }>;
}): StagedLibrary | null {
  const present = opts.items.filter(({ files }) => files.some((f) => fs.existsSync(f.stored_path)));
  if (!present.length) return null;
  const inWorkspace = path.join(opts.hostWorkspace, LIBRARY_DIR_NAME);
  // A folder the student made with the same name is theirs; do not hide it under a mount.
  if (fs.existsSync(inWorkspace) && !fs.lstatSync(inWorkspace).isSymbolicLink() && fs.readdirSync(inWorkspace).length) {
    throw new Error(`the workspace already has a non-empty "${LIBRARY_DIR_NAME}/" folder`);
  }
  const root = opts.docker ? path.join(opts.dataDir, 'attempts', opts.attemptId, LIBRARY_DIR_NAME) : inWorkspace;
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  if (opts.docker) fs.mkdirSync(inWorkspace, { recursive: true });
  const place = opts.docker
    ? (source: string, target: string, dir: boolean) => (dir ? linkTree(source, target) : linkOrCopy(source, target))
    : (source: string, target: string) => fs.symlinkSync(path.resolve(source), target);

  const taken = new Set<string>();
  const entries: string[] = [];
  for (const { item, files } of present) {
    const existing = files.filter((f) => fs.existsSync(f.stored_path));
    const base = sanitizeName(item.name);
    if (item.kind === 'files' && existing.length === 1) {
      const file = existing[0]!;
      const ext = path.extname(file.name);
      const name = unique(ext && !base.toLowerCase().endsWith(ext.toLowerCase()) ? `${base}${ext}` : base, taken);
      place(file.stored_path, path.join(root, name), false);
      entries.push(name);
      continue;
    }
    const folder = unique(base, taken);
    if (item.kind === 'repo') {
      // A repo item stores one directory: expose it as the folder itself.
      place(existing[0]!.stored_path, path.join(root, folder), true);
      entries.push(`${folder}/`);
      continue;
    }
    fs.mkdirSync(path.join(root, folder));
    const inner = new Set<string>();
    for (const f of existing) place(f.stored_path, path.join(root, folder, unique(sanitizeName(f.name), inner)), false);
    entries.push(`${folder}/ (${existing.map((f) => sanitizeName(f.name)).join(', ')})`);
  }
  return {
    entries,
    mount: opts.docker ? { host: root, container: `/workspace/${LIBRARY_DIR_NAME}`, readonly: true } : null,
    cleanup: () => {
      // Host mode: the directory holds symlinks only; docker mode: the mount point is empty again.
      try { if (fs.existsSync(inWorkspace)) fs.rmSync(inWorkspace, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}

export function libraryInstructions(entries: string[]): string {
  return [
    '## Library',
    `- Reference material the student switched on in their Library is available read-only in \`${LIBRARY_DIR_NAME}/\` inside your working directory. Read it when it is relevant; you cannot change it, and it is not part of the student's own files.`,
    `- Contents: ${entries.join('; ')}`,
    '',
  ].join('\n');
}
