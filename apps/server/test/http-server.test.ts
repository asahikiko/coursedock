import net from 'node:net';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createAdaptorServer } from '@hono/node-server';
import { UPLOAD_TIMEOUTS } from '@coursedock/contracts';
import { PROXY_IDLE_MS, webServerOptions } from '../src/util/http-server.ts';

const echo = (serverOptions: object) => createAdaptorServer({ fetch: async (req) => new Response(await req.text()), serverOptions }) as Server;

/** Sends a 10-byte body one byte every `gapMs` and returns the raw response. */
async function trickle(server: Server, gapMs: number): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    return await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1');
      let out = '';
      socket.on('data', (d) => { out += d.toString(); });
      socket.on('error', (e) => (out ? resolve(out) : reject(e)));
      socket.on('close', () => resolve(out));
      socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nConnection: close\r\n\r\n');
      let sent = 0;
      const tick = setInterval(() => {
        if (socket.destroyed) return clearInterval(tick);
        socket.write('x');
        if (++sent === 10) clearInterval(tick);
      }, gapMs);
    });
  } finally {
    server.close();
  }
}

/** Sends a request, leaves the connection idle for `idleMs`, sends another on it, and returns the raw answer to each. */
async function reuse(server: Server, idleMs: number): Promise<[string, string]> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const request = 'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi';
  try {
    return await new Promise<[string, string]>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      const out: [string, string] = ['', ''];
      let second = false;
      const next = setTimeout(() => { second = true; socket.write(request); }, idleMs);
      socket.on('data', (d) => {
        out[second ? 1 : 0] += d.toString();
        if (second && out[1].endsWith('hi')) socket.destroy();
      });
      socket.on('error', () => { /* the close below reports it */ });
      socket.on('close', () => { clearTimeout(next); resolve(out); });
      socket.write(request);
    });
  } finally {
    server.close();
  }
}

describe('web server keep-alive', () => {
  it('keeps an idle connection for longer than the proxy in front pools it', () => {
    const server = echo(webServerOptions);
    expect(server.keepAliveTimeout).toBeGreaterThan(PROXY_IDLE_MS);
    server.close();
  });

  it('an idle connection is closed after keepAliveTimeout, which is what lost the upload the proxy sent on it', async () => {
    const [first, second] = await reuse(echo({ keepAliveTimeout: 200, keepAliveTimeoutBuffer: 0 }), 600);
    expect(first).toMatch(/^HTTP\/1\.1 200/);
    expect(second).toBe('');
  });

  it('the same reuse is answered under the web server options, even once idle for longer than headersTimeout', async () => {
    const [first, second] = await reuse(echo({ ...webServerOptions, headersTimeout: 300, connectionsCheckingInterval: 50 }), 600);
    expect(first).toMatch(/^HTTP\/1\.1 200/);
    expect(second).toMatch(/^HTTP\/1\.1 200/);
  });
});

describe('web server request timeout', () => {
  it('gives a request body longer to arrive than the browser gives the whole upload', () => {
    const server = echo(webServerOptions);
    expect(server.requestTimeout).toBeGreaterThan(UPLOAD_TIMEOUTS.totalMs);
    expect(server.headersTimeout).toBe(60_000);
    server.close();
  });

  it('a body slower than requestTimeout is answered 408 part-way, which is what the default did to slow uploads', async () => {
    const out = await trickle(echo({ requestTimeout: 300, connectionsCheckingInterval: 50 }), 100);
    expect(out).toMatch(/^HTTP\/1\.1 408/);
  });

  it('the same trickle completes under the web server options', async () => {
    const out = await trickle(echo({ ...webServerOptions, connectionsCheckingInterval: 50 }), 100);
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(out.endsWith('xxxxxxxxxx')).toBe(true);
  });
});
