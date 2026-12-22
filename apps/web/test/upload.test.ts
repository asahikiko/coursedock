import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_TIMEOUTS } from '@coursedock/contracts';
import { ApiError, uploadFailureMessage, uploadWithProgress } from '../src/api/client.ts';

/** Just enough XMLHttpRequest for the upload helper: progress, a reply, and abort. */
class FakeXhr {
  static last: FakeXhr;
  status = 0;
  responseText = '';
  aborted = false;
  upload: { onprogress?: (e: { loaded: number; total: number; lengthComputable: boolean }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  constructor() { FakeXhr.last = this; }
  open() {}
  send() {}
  abort() { this.aborted = true; this.onabort?.(); }
  progress(loaded: number, total = 100) { this.upload.onprogress?.({ loaded, total, lengthComputable: true }); }
  reply(status: number, body: unknown) { this.status = status; this.responseText = typeof body === 'string' ? body : JSON.stringify(body); this.onload?.(); }
}

const start = () => {
  const sent: number[] = [];
  const p = uploadWithProgress<{ ok: true }>('/api/library', {} as FormData, (n) => sent.push(n));
  p.catch(() => {});
  return { p, xhr: FakeXhr.last, sent };
};
const minute = 60_000;

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('XMLHttpRequest', FakeXhr); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('uploadWithProgress on a slow link', () => {
  it('lets an upload that keeps moving run far past the old ten-minute cap', async () => {
    const { p, xhr, sent } = start();
    for (let i = 1; i <= 25; i++) { vi.advanceTimersByTime(minute); xhr.progress(i * 4); }
    expect(xhr.aborted).toBe(false);
    xhr.reply(201, { ok: true });
    await expect(p).resolves.toEqual({ ok: true });
    expect(sent.at(-1)).toBe(100);
  });

  it('stops after stallMs without a byte accepted and says so', async () => {
    const { p, xhr } = start();
    xhr.progress(10);
    vi.advanceTimersByTime(UPLOAD_TIMEOUTS.stallMs - 1);
    expect(xhr.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(xhr.aborted).toBe(true);
    await expect(p).rejects.toMatchObject({ code: 'stalled', message: expect.stringContaining('2 minutes') });
  });

  it('a progress event that reports the same byte count does not count as movement', async () => {
    const { p, xhr } = start();
    xhr.progress(10);
    vi.advanceTimersByTime(UPLOAD_TIMEOUTS.stallMs / 2);
    xhr.progress(10);
    vi.advanceTimersByTime(UPLOAD_TIMEOUTS.stallMs / 2);
    await expect(p).rejects.toMatchObject({ code: 'stalled' });
  });

  it('bounds the wait for the reply after the last byte the same way', async () => {
    const { p, xhr } = start();
    xhr.progress(100);
    vi.advanceTimersByTime(UPLOAD_TIMEOUTS.stallMs);
    await expect(p).rejects.toMatchObject({ code: 'stalled' });
  });

  it('still gives up at totalMs when the upload never finishes', async () => {
    const { p, xhr } = start();
    let loaded = 0;
    while (!xhr.aborted) { vi.advanceTimersByTime(minute); xhr.progress(++loaded, 10_000); }
    expect(loaded).toBe(UPLOAD_TIMEOUTS.totalMs / minute);
    await expect(p).rejects.toMatchObject({ code: 'timeout', message: expect.stringContaining('30 minutes') });
  });

  it('a cancelled request is not reported as a timeout', async () => {
    const { p, xhr } = start();
    xhr.abort();
    await expect(p).rejects.toMatchObject({ code: 'aborted' });
  });

  it('turns a 408 or a proxy error page into a plain message', async () => {
    const a = start();
    a.xhr.reply(408, '<html>Request Timeout</html>');
    await expect(a.p).rejects.toMatchObject({ status: 408, message: expect.stringContaining('too slow') });
    const b = start();
    b.xhr.reply(502, '<html>bad gateway</html>');
    await expect(b.p).rejects.toMatchObject({ status: 502, message: 'The server did not answer properly (HTTP 502). Retry in a moment.' });
    const c = start();
    c.xhr.reply(400, { error: 'bad_request', message: 'Slides must be PDF.' });
    await expect(c.p).rejects.toBeInstanceOf(ApiError);
    await expect(c.p).rejects.toMatchObject({ message: 'Slides must be PDF.' });
    expect(uploadFailureMessage(413)).toMatch(/too large/);
  });
});
