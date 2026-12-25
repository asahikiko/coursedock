import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { it } from 'vitest';
import { tarball } from '../src/grading/tar.ts';

it('rejects the download when an entry fails after the archive has started', async () => {
  const failure = new Error('could not read report');
  function* entries() {
    yield { name: 'first.txt', content: 'first' };
    throw failure;
  }
  const response = Readable.toWeb(tarball(entries()));
  await assert.rejects(buffer(response), (error: unknown) => error === failure);
});

it('finishes a successful download with a complete gzip trailer and tar end blocks', async () => {
  const archive = gunzipSync(await buffer(tarball([{ name: 'report.txt', content: 'hello' }])));
  assert.equal(archive.toString('utf8', 512, 517), 'hello');
  assert.deepEqual(archive.subarray(-1024), Buffer.alloc(1024));
});
