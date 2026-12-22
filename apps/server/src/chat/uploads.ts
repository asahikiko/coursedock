import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CHAT_UPLOAD_LIMITS, type MessageAttachment } from '@coursedock/contracts';
import type { AttachmentRow } from '../db/attachments.ts';
import { directoryBytes } from '../sandbox/workspace.ts';

/**
 * Files a student sends with a chat message. Each is kept twice: a durable
 * copy under data/uploads (what the download link and a submission bundle
 * read, since v1's attachments table points there) and a hard link or copy
 * under uploads/ in the chat workspace, where the AI TA reads it and the
 * student may delete it like any other file. The workspace copy counts toward
 * the size limit, so a batch that would push the folder over it is refused
 * before anything is written.
 */
export class UploadError extends Error {
  constructor(public code: string, message: string, public status: number) { super(message); }
}

export type StoredUpload = { id: string; name: string; mime: string; size: number; storedPath: string; relPath: string };

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
const IMAGE = /^image\/(png|jpe?g|gif|webp)$/i;

/** A file name safe to place in the workspace: its base name only, control characters out, 120 characters at most. */
export function safeUploadName(raw: string): string {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const name = base && base !== '.' && base !== '..' ? base : 'file';
  if (name.length <= 120) return name;
  const ext = path.extname(name).slice(0, 12);
  return name.slice(0, 120 - ext.length) + ext;
}

/** `uploads/<name>`, numbered when the folder or this batch already has that name. */
function freeName(dir: string, name: string, taken: Set<string>): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; taken.has(candidate) || fs.existsSync(path.join(dir, candidate)); n += 1) candidate = `${stem}-${n}${ext}`;
  taken.add(candidate);
  return candidate;
}

function linkOrCopy(source: string, destination: string) {
  try { fs.linkSync(source, destination); } catch { fs.copyFileSync(source, destination); }
}

/**
 * Validates and stores one message's files. Throws `UploadError` with nothing
 * written when the batch is too big, a file is too big, or the workspace
 * would pass its limit; otherwise returns what was stored, which the caller
 * records against the message or discards if the message is refused.
 */
export async function receiveUploads(o: { dataDir: string; workspaceDir: string; limitBytes: number; files: File[] }): Promise<StoredUpload[]> {
  const { files } = o;
  if (!files.length) return [];
  if (files.length > CHAT_UPLOAD_LIMITS.files) throw new UploadError('too_many_files', `Attach at most ${CHAT_UPLOAD_LIMITS.files} files to a message.`, 400);
  const big = files.find((f) => f.size > CHAT_UPLOAD_LIMITS.fileBytes);
  if (big) throw new UploadError('file_too_large', `${safeUploadName(big.name)} is over ${mb(CHAT_UPLOAD_LIMITS.fileBytes)}.`, 413);
  const empty = files.find((f) => f.size === 0);
  if (empty) throw new UploadError('file_empty', `${safeUploadName(empty.name)} is empty.`, 400);
  const incoming = files.reduce((n, f) => n + f.size, 0);
  const have = directoryBytes(o.workspaceDir);
  if (have + incoming > o.limitBytes) {
    throw new UploadError('workspace_full', `These files would put the workspace over its ${mb(o.limitBytes)} limit (${mb(have)} used). Delete files from the Workspace panel first.`, 413);
  }
  const uploadsDir = path.join(o.dataDir, 'uploads');
  const wsUploads = path.join(o.workspaceDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(wsUploads, { recursive: true });
  const stored: StoredUpload[] = [];
  const taken = new Set<string>();
  try {
    for (const f of files) {
      const name = safeUploadName(f.name);
      const bytes = Buffer.from(await f.arrayBuffer());
      const id = crypto.randomBytes(10).toString('hex');
      const storedPath = path.join(uploadsDir, id + path.extname(name).slice(0, 12));
      fs.writeFileSync(storedPath, bytes, { mode: 0o644, flag: 'wx' });
      const placed = freeName(wsUploads, name, taken);
      linkOrCopy(storedPath, path.join(wsUploads, placed));
      stored.push({ id, name, mime: f.type || 'application/octet-stream', size: bytes.length, storedPath, relPath: `uploads/${placed}` });
    }
  } catch (err) {
    discardUploads(o.workspaceDir, stored);
    throw err;
  }
  return stored;
}

/** Removes both copies of files whose message was never saved. */
export function discardUploads(workspaceDir: string, stored: StoredUpload[]) {
  for (const s of stored) {
    fs.rmSync(s.storedPath, { force: true });
    fs.rmSync(path.join(workspaceDir, s.relPath), { force: true });
  }
}

export function attachmentRows(stored: StoredUpload[], messageId: number, userId: number): AttachmentRow[] {
  return stored.map((s) => ({ id: s.id, message_id: messageId, user_id: userId, name: s.name, mime: s.mime, size: s.size, stored_path: s.storedPath, workspace_path: s.relPath }));
}

/** Where the file sits in the workspace; a v1-era row was never placed there and is named by its file name. */
export function attachmentPath(row: AttachmentRow): string {
  return row.workspace_path ?? `uploads/${safeUploadName(row.name)}`;
}

export function attachmentDto(chatId: number, row: AttachmentRow): MessageAttachment {
  return { id: row.id, name: row.name, mime: row.mime, size: row.size, path: attachmentPath(row), url: `/api/threads/${chatId}/attachments/${row.id}` };
}

/** What the prompt says about the files sent with it, and which of them the harness should look at as images. */
export function uploadsForPrompt(stored: Array<{ name: string; mime: string; size: number; relPath: string }>, workspacePath: string): { note: string; imagePaths: string[] } {
  if (!stored.length) return { note: '', imagePaths: [] };
  const lines = stored.map((s) => `- ${s.relPath} (${s.mime}, ${s.size} bytes)`);
  return {
    note: `\n\n[The student attached ${stored.length === 1 ? 'a file' : `${stored.length} files`} with this message, in the workspace:\n${lines.join('\n')}\nRead or run them from there.]`,
    imagePaths: stored.filter((s) => IMAGE.test(s.mime)).map((s) => path.posix.join(workspacePath, s.relPath)),
  };
}
