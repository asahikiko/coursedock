import assert from 'node:assert/strict';
import { it } from 'vitest';
import { readLines } from '../src/util/async.ts';

async function lines(...chunks: (Buffer | string)[]) {
  async function* input() { yield* chunks; }
  const result: string[] = [];
  for await (const line of readLines(input())) result.push(line);
  return result;
}

it('preserves UTF-8 in CLI events at every byte split, including the final unterminated line', async () => {
  const expected = ['{"delta":"中文🚀"}', 'résumé'];
  const bytes = Buffer.from(expected.join('\r\n\n'));
  for (let i = 1; i < bytes.length; i++) {
    assert.deepEqual(await lines(bytes.subarray(0, i), bytes.subarray(i)), expected, `split at byte ${i}`);
  }
});

it('flushes incomplete bytes before decoded strings and at EOF', async () => {
  const partial = Buffer.from([0xe4, 0xb8]);
  assert.deepEqual(await lines(partial, 'text\n', partial), ['\ufffdtext', '\ufffd']);
});
