import fs from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import zlib from 'node:zlib';

/**
 * A streaming tar writer, enough for the grading bundle: regular files only,
 * ustar headers, and a pax `path` record for a name over 100 bytes. Written
 * here rather than pulled in as a dependency because the format is small and
 * the bundle must stream: a course's submissions do not fit in memory.
 */
export type TarEntry = { name: string; mtime?: Date; mode?: number } & ({ content: Buffer | string } | { file: string; size: number });

const BLOCK = 512;
const zeros = Buffer.alloc(BLOCK);
const pad = (n: number) => (n % BLOCK === 0 ? Buffer.alloc(0) : zeros.subarray(0, BLOCK - (n % BLOCK)));

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header(name: Buffer, size: number, mtime: Date, mode: number, type: '0' | 'x'): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.subarray(0, 100).copy(h, 0);
  h.write(octal(mode & 0o7777, 8), 100, 'latin1');
  h.write(octal(0, 8), 108, 'latin1');
  h.write(octal(0, 8), 116, 'latin1');
  h.write(octal(size, 12), 124, 'latin1');
  h.write(octal(Math.max(0, Math.floor(mtime.getTime() / 1000)), 12), 136, 'latin1');
  h.write('        ', 148, 'latin1'); // checksum is computed over spaces
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  h.write('coursedock', 265, 'latin1');
  h.write('coursedock', 297, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}

/** The pax extended header record for a long name: "<len> path=<name>\n" where len counts itself. */
function paxRecord(name: string): Buffer {
  const body = ` path=${name}\n`;
  const bodyLength = Buffer.byteLength(body);
  let total = bodyLength + 1;
  for (;;) { const t = bodyLength + String(total).length; if (t === total) break; total = t; }
  return Buffer.from(`${total}${body}`);
}

/** Tar blocks for the entries, in order; the archive ends with two zero blocks. */
export async function* tarBlocks(entries: Iterable<TarEntry> | AsyncIterable<TarEntry>): AsyncGenerator<Buffer> {
  for await (const e of entries) {
    const mtime = e.mtime ?? new Date();
    const mode = e.mode ?? 0o644;
    const nameBytes = Buffer.from(e.name, 'utf8');
    if (nameBytes.length > 100) {
      const record = paxRecord(e.name);
      yield header(Buffer.from(`./PaxHeaders/${e.name}`, 'utf8'), record.length, mtime, 0o644, 'x');
      yield record;
      yield pad(record.length);
    }
    if ('content' in e) {
      const buf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, 'utf8');
      yield header(nameBytes, buf.length, mtime, mode, '0');
      yield buf;
      yield pad(buf.length);
      continue;
    }
    yield header(nameBytes, e.size, mtime, mode, '0');
    // The declared size is what the reader trusts: a file that changed underneath is truncated or zero-filled to it.
    let written = 0;
    for await (const chunk of fs.createReadStream(e.file) as AsyncIterable<Buffer>) {
      const remaining = e.size - written;
      if (remaining <= 0) break;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      written += slice.length;
      yield slice;
    }
    if (written < e.size) yield Buffer.alloc(e.size - written);
    yield pad(e.size);
  }
  yield zeros;
  yield zeros;
}

/** A gzip stream of the archive. */
export function tarball(entries: Iterable<TarEntry> | AsyncIterable<TarEntry>): Readable {
  const gzip = zlib.createGzip();
  // Propagate read failures to the download and stop reading if the client disconnects.
  pipeline(Readable.from(tarBlocks(entries)), gzip, () => {
    // The response consumes errors on the returned stream.
  });
  return gzip;
}
