import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

/**
 * Profile photos. v1 stored the uploaded file untouched under data/uploads and
 * served it as-is, so a roster of two hundred students fetched two hundred
 * multi-megabyte camera originals. v2 keeps the same column and directory (v1
 * still serves whatever file `users.avatar` names) but:
 *
 * - an upload is normalised once into a square 512px WebP master, tens of KB;
 * - every read goes through a derived size (48–384px) cached under
 *   data/avatars, so v1-era originals are shrunk on first request;
 * - the URL carries a version derived from the file name, which changes on every
 *   upload, so browsers may cache a variant for a month.
 */
export const AVATAR_SIZES = [48, 96, 192, 384] as const;
export const AVATAR_DEFAULT_SIZE = 96;
export const AVATAR_MASTER_PX = 512;
const SHARP_LIMITS = { failOn: 'error' as const, limitInputPixels: 40_000_000 };

/** Snaps a requested size to the nearest rendered variant. */
export function snapAvatarSize(requested: unknown): number {
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return AVATAR_DEFAULT_SIZE;
  return AVATAR_SIZES.find((s) => s >= n) ?? AVATAR_SIZES[AVATAR_SIZES.length - 1]!;
}

export const avatarVersion = (fileName: string) => crypto.createHash('sha1').update(fileName).digest('hex').slice(0, 10);

/** The URL the web app loads (append `&s=<px>`); null means "draw initials". */
export function avatarUrlFor(userId: number, fileName: string | null | undefined): string | null {
  return fileName ? `/api/avatars/${userId}?v=${avatarVersion(fileName)}` : null;
}

const CONTENT_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml' };

export type AvatarVariant = { path: string; contentType: string; derived: boolean };
export type AvatarStore = ReturnType<typeof createAvatarStore>;

export function createAvatarStore(dataDir: string) {
  const uploadsDir = path.join(dataDir, 'uploads'); // v1's UPLOAD_DIR: the master must stay here for v1 to serve it
  const cacheDir = path.join(dataDir, 'avatars'); // derived sizes only; safe to delete at any time
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const inflight = new Map<string, Promise<AvatarVariant | null>>();

  // Only a bare file name from the users table is ever joined to a directory.
  const safeName = (fileName: string) => {
    const base = path.basename(fileName);
    if (!base || base !== fileName || base === '.' || base === '..') throw new Error('invalid avatar file name');
    return base;
  };

  async function render(fileName: string, size: number): Promise<AvatarVariant | null> {
    const source = path.join(uploadsDir, safeName(fileName));
    if (!fs.existsSync(source)) return null;
    const target = path.join(cacheDir, `${fileName}-${size}.webp`);
    if (fs.existsSync(target)) return { path: target, contentType: 'image/webp', derived: true };
    try {
      const bytes = await sharp(source, SHARP_LIMITS).rotate().resize(size, size, { fit: 'cover' }).webp({ quality: 80 }).toBuffer();
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      fs.renameSync(tmp, target);
      return { path: target, contentType: 'image/webp', derived: true };
    } catch {
      // Not an image sharp can decode: hand the browser the original rather than nothing.
      return { path: source, contentType: CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream', derived: false };
    }
  }

  return {
    uploadsDir,
    cacheDir,
    /** Decodes, auto-orients, crops to a 512px square and stores a WebP master. Throws when the bytes are not an image. */
    async storeUpload(bytes: Buffer): Promise<string> {
      const master = await sharp(bytes, SHARP_LIMITS).rotate().resize(AVATAR_MASTER_PX, AVATAR_MASTER_PX, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
      const name = `${crypto.randomBytes(10).toString('hex')}.webp`;
      fs.writeFileSync(path.join(uploadsDir, name), master, { mode: 0o600 });
      return name;
    },
    /** Deletes a master and its cached variants; tolerant of files already gone. */
    remove(fileName: string) {
      let name: string;
      try { name = safeName(fileName); } catch { return; }
      fs.rmSync(path.join(uploadsDir, name), { force: true });
      for (const size of AVATAR_SIZES) fs.rmSync(path.join(cacheDir, `${name}-${size}.webp`), { force: true });
    },
    /** The cached `size` variant of a stored photo, rendered on first use. Concurrent first requests share one render. */
    variant(fileName: string, size: number): Promise<AvatarVariant | null> {
      const key = `${fileName}-${size}`;
      const pending = inflight.get(key);
      if (pending) return pending;
      const p = render(fileName, size).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
