import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import type { Actor } from '../auth/actor.ts';
import { authorize } from '../policy/authorize.ts';
import type { LibraryFileRow, LibraryItemRow } from '../db/library.ts';
import { LIBRARY_LIMITS, LibraryDestinationSchema, LibraryPatchSchema, type LibraryItem } from '@coursedock/contracts';
import { logger } from '../util/log.ts';

const log = logger('library');

const { fileBytes: LIBRARY_FILE_MAX_BYTES, filesPerItem: LIBRARY_FILES_MAX, pdfReaderBytes: PDF_READER_MAX_BYTES } = LIBRARY_LIMITS;
const SLIDE_EXTENSIONS = new Set<string>(LIBRARY_LIMITS.slideExtensions);
const REPO_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org']);

const HANDOUTS = new Set(['slides', 'solutions']);

const isPdf = (f: { name: string; mime: string }) => f.mime === 'application/pdf' || path.extname(f.name).toLowerCase() === '.pdf';

export function libraryItemJson(actor: Actor, item: LibraryItemRow, files: LibraryFileRow[]): LibraryItem {
  return {
    id: item.id,
    name: item.name,
    scope: item.scope,
    category: HANDOUTS.has(item.category) ? item.category : 'material',
    kind: item.kind === 'repo' ? 'repo' : 'files',
    sourceUrl: item.source_url,
    size: files.reduce((s, f) => s + f.size, 0),
    files: files.map((f) => ({ name: f.name, size: f.size, mime: f.mime, pdf: isPdf(f) })),
    createdAt: item.created_at,
    active: item.active === undefined ? true : Boolean(item.active),
    manageable: authorize(actor, 'library.manage', { kind: 'library_item', ownerId: item.user_id, scope: item.scope }) === 'allow',
    downloadable: HANDOUTS.has(item.category),
  };
}

/** Accepts a public repository as a URL or owner/repo and rebuilds a safe https clone URL from the validated parts. */
export function normalizeRepo(input: string): { host: string; owner: string; repo: string; slug: string; url: string } | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  let host = 'github.com';
  let owner: string | undefined;
  let repo: string | undefined;
  if (!/[:@]/.test(raw) && !raw.includes('://')) {
    const m = /^([^/]+)\/([^/]+)$/.exec(raw.replace(/\.git$/, '').replace(/\/+$/, ''));
    if (!m) return null;
    [, owner, repo] = m;
  } else {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    host = u.hostname.toLowerCase().replace(/^www\./, '');
    const parts = u.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
    if (parts.length < 2) return null;
    [owner, repo] = parts;
  }
  if (!owner || !repo || !REPO_HOSTS.has(host)) return null;
  const seg = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (!seg.test(owner) || !seg.test(repo) || owner.length > 100 || repo.length > 100) return null;
  return { host, owner, repo, slug: `${owner}/${repo}`, url: `https://${host}/${owner}/${repo}.git` };
}

export function directorySize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += directorySize(p);
    else { try { total += fs.statSync(p).size; } catch { /* vanished */ } }
  }
  return total;
}

function cloneRepo(url: string, dest: string, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('git', ['clone', '--depth', '1', '--single-branch', '--no-tags', '--', url, dest], {
      timeout,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
      maxBuffer: 1024 * 1024,
    }, (err, _stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve()));
  });
}

const fileNameOf = (f: File) => path.basename(String(f.name || 'file')).slice(0, 200) || 'file';

/**
 * The Library API, the same contract v1 serves: everyone lists what they may
 * see and flips their own switches; owners rename and delete their items;
 * admins publish shared references, slides and homework solutions.
 */
export function libraryRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  const libraryDir = path.join(deps.env.dataDir, 'library'); // v1's LIBRARY_DIR: files v1 uploaded live here too
  const reposDir = path.join(libraryDir, 'repos');
  fs.mkdirSync(reposDir, { recursive: true });

  const item = (actor: Actor, id: string) => {
    const n = Number(id);
    return Number.isInteger(n) ? deps.library.visibleOne(actor.id, n) : null;
  };
  const notFound = (c: any) => c.json({ error: 'not_found', message: 'Library item not found.' }, 404);
  const scopeFor = (c: any, actor: Actor, destination: string) => {
    const parsed = LibraryDestinationSchema.safeParse(destination || 'personal');
    if (!parsed.success) return { error: c.json({ error: 'bad_request', message: 'Choose where to add the material.' }, 400) };
    if (parsed.data !== 'personal' && authorize(actor, 'library.publish') !== 'allow') return { error: c.json({ error: 'forbidden', message: 'Only course admins can add shared material.' }, 403) };
    return { scope: parsed.data === 'personal' ? 'personal' as const : 'course' as const, category: parsed.data === 'slides' || parsed.data === 'solutions' ? parsed.data : 'material' as const };
  };

  app.get('/', (c) => {
    const actor = c.get('actor');
    return c.json({ items: deps.library.visibleFor(actor.id).map((i) => libraryItemJson(actor, i, deps.library.filesOf(i.id))) });
  });

  // Upload: multipart with `files` (one or more), optional `name`, and `destination`.
  app.post('/', bodyLimit({ maxSize: LIBRARY_FILE_MAX_BYTES * 4, onError: (c) => c.json({ error: 'too_large', message: 'That upload is too large. Each file may be up to 50 MB; send very large bundles in parts.', code: 'LIMIT_FILE_SIZE' }, 413) }), async (c) => {
    const actor = c.get('actor');
    const body = await c.req.parseBody({ all: true }).catch(() => null);
    if (!body) return c.json({ error: 'bad_request', message: 'Malformed upload.' }, 400);
    const raw = body['files'];
    const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f): f is File => f instanceof File);
    if (!files.length) return c.json({ error: 'bad_request', message: 'Choose at least one file to upload.' }, 400);
    if (files.length > LIBRARY_FILES_MAX) return c.json({ error: 'bad_request', message: `Upload at most ${LIBRARY_FILES_MAX} files per item.`, code: 'LIMIT_FILE_COUNT' }, 400);
    const big = files.find((f) => f.size > LIBRARY_FILE_MAX_BYTES);
    if (big) return c.json({ error: 'too_large', message: `${fileNameOf(big)} is over 50 MB.`, code: 'LIMIT_FILE_SIZE' }, 413);
    const target = scopeFor(c, actor, String(body['destination'] ?? ''));
    if ('error' in target) return target.error;
    if (target.category === 'slides' && files.some((f) => !SLIDE_EXTENSIONS.has(path.extname(fileNameOf(f)).toLowerCase()))) {
      return c.json({ error: 'bad_request', message: 'Slides must be PDF, PPT, PPTX, KEY, or ODP files.' }, 400);
    }
    const name = (String(body['name'] ?? '').trim() || fileNameOf(files[0]!)).slice(0, 200);
    const stored: Array<{ name: string; mime: string; size: number; storedPath: string }> = [];
    try {
      for (const f of files) {
        const fileName = fileNameOf(f);
        const storedPath = path.join(libraryDir, crypto.randomBytes(10).toString('hex') + path.extname(fileName).slice(0, 12));
        fs.writeFileSync(storedPath, Buffer.from(await f.arrayBuffer()), { mode: 0o600 });
        stored.push({ name: fileName, mime: f.type || 'application/octet-stream', size: f.size, storedPath });
      }
      const id = deps.library.create({ userId: actor.id, scope: target.scope, category: target.category, name, kind: 'files', sourceUrl: null, files: stored });
      const row = deps.library.visibleOne(actor.id, id)!;
      return c.json({ item: libraryItemJson(actor, row, deps.library.filesOf(id)) }, 201);
    } catch (err) {
      for (const s of stored) fs.rmSync(s.storedPath, { force: true });
      throw err;
    }
  });

  app.post('/repo', async (c) => {
    const actor = c.get('actor');
    const body = z.object({ url: z.string().min(1), name: z.string().optional(), destination: z.string().optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Enter a repository to clone.' }, 400);
    const target = scopeFor(c, actor, body.data.destination ?? '');
    if ('error' in target) return target.error;
    if (target.category !== 'material') return c.json({ error: 'bad_request', message: 'Slides and solutions are uploaded files, not repositories.' }, 400);
    const info = normalizeRepo(body.data.url);
    if (!info) return c.json({ error: 'bad_request', message: 'Enter a public GitHub repo as a URL or owner/repo (e.g. openai/openai-cookbook).' }, 400);
    const name = (String(body.data.name ?? '').trim() || info.repo).slice(0, 200);
    const dest = path.join(reposDir, crypto.randomBytes(12).toString('hex'));
    try {
      await cloneRepo(info.url, dest, deps.env.REPO_CLONE_TIMEOUT_MS);
    } catch (err) {
      fs.rmSync(dest, { recursive: true, force: true });
      const e = err as Error & { killed?: boolean; stderr?: string };
      const detail = `${e.stderr ?? ''} ${e.message ?? ''}`;
      log.warn('clone failed', { slug: info.slug, error: detail.slice(0, 300) });
      const message = e.killed || /ETIMEDOUT|timed out/i.test(detail)
        ? 'Cloning timed out. The repository may be too large or unreachable.'
        : /not found|could not read|denied|authentication|403|does not exist|remote hung up/i.test(detail)
          ? 'Could not clone that repository. Is it public and spelled correctly?'
          : 'Could not clone that repository.';
      return c.json({ error: 'clone_failed', message }, 400);
    }
    fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true }); // the working tree is all the model needs
    const size = directorySize(dest);
    if (size > deps.env.REPO_MAX_BYTES) {
      fs.rmSync(dest, { recursive: true, force: true });
      const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(0)} MB`;
      return c.json({ error: 'too_large', message: `That repository is too large (${mb(size)}); the limit is ${mb(deps.env.REPO_MAX_BYTES)}.` }, 400);
    }
    try {
      const id = deps.library.create({ userId: actor.id, scope: target.scope, category: 'material', name, kind: 'repo', sourceUrl: info.slug, files: [{ name: info.repo, mime: 'inode/directory', size, storedPath: dest }] });
      return c.json({ item: libraryItemJson(actor, deps.library.visibleOne(actor.id, id)!, deps.library.filesOf(id)) }, 201);
    } catch (err) {
      fs.rmSync(dest, { recursive: true, force: true });
      throw err;
    }
  });

  app.patch('/:id', async (c) => {
    const actor = c.get('actor');
    const row = item(actor, c.req.param('id'));
    if (!row) return notFound(c);
    const body = LibraryPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Nothing to change.' }, 400);
    if (body.data.name !== undefined) {
      if (authorize(actor, 'library.manage', { kind: 'library_item', ownerId: row.user_id, scope: row.scope }) !== 'allow') return c.json({ error: 'forbidden', message: 'You cannot rename this item.' }, 403);
      deps.library.rename(row.id, body.data.name);
    }
    if (body.data.active !== undefined) deps.library.setActive(actor.id, row.id, body.data.active);
    return c.json({ item: libraryItemJson(actor, deps.library.visibleOne(actor.id, row.id)!, deps.library.filesOf(row.id)) });
  });

  app.delete('/:id', (c) => {
    const actor = c.get('actor');
    const row = item(actor, c.req.param('id'));
    if (!row) return notFound(c);
    if (authorize(actor, 'library.manage', { kind: 'library_item', ownerId: row.user_id, scope: row.scope }) !== 'allow') return c.json({ error: 'forbidden', message: 'You cannot delete this item.' }, 403);
    const files = deps.library.filesOf(row.id);
    deps.library.delete(row.id);
    for (const f of files) fs.rm(f.stored_path, { recursive: true, force: true }, () => {}); // repo items store a directory
    return c.json({ ok: true });
  });

  /**
   * One file of a visible item. Slides and solutions are handouts and download as attachments;
   * any visible PDF opens inline in the browser's reader (up to 20 MB). Other
   * files stay AI context only, as in v1.
   */
  app.get('/:id/files/:index', (c) => {
    const actor = c.get('actor');
    const row = item(actor, c.req.param('id'));
    if (!row) return notFound(c);
    const index = Number(c.req.param('index'));
    const file = Number.isInteger(index) && index >= 0 ? deps.library.filesOf(row.id)[index] : undefined;
    if (!file || row.kind === 'repo') return c.json({ error: 'not_found', message: 'File not found.' }, 404);
    const download = c.req.query('download') === '1';
    if (download && !HANDOUTS.has(row.category)) return c.json({ error: 'not_found', message: 'File not found.' }, 404);
    if (!download) {
      if (!isPdf(file)) return c.json({ error: 'unsupported', message: 'Only PDF files can be opened in the reader.' }, 415);
      if (file.size > PDF_READER_MAX_BYTES) return c.json({ error: 'too_large', message: 'This PDF is too large to preview. The reader limit is 20 MB.' }, 413);
    }
    let stat: fs.Stats;
    try { stat = fs.statSync(file.stored_path); } catch { return c.json({ error: 'not_found', message: 'File not found.' }, 404); }
    const safe = encodeURIComponent(file.name).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
    const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    return c.body(Readable.toWeb(fs.createReadStream(file.stored_path)) as ReadableStream, 200, {
      'Content-Type': download ? (file.mime || 'application/octet-stream') : 'application/pdf',
      'Content-Length': String(stat.size),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${safe}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  return app;
}
