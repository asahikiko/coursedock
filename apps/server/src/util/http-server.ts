import type { ServerOptions } from 'node:http';
import { UPLOAD_TIMEOUTS } from '@coursedock/contracts';

/**
 * How long the proxy in front of the web server keeps an idle connection to it
 * before closing it: cloudflared's `originRequest.keepAliveTimeout`, 90 seconds
 * unless the tunnel's config says otherwise.
 */
export const PROXY_IDLE_MS = 90_000;

/**
 * Options for the web server's `http.createServer`.
 *
 * Node answers 408 and closes the socket when a request's body has not fully
 * arrived within `requestTimeout`, five minutes by default. A Library upload or
 * an assignment submission from a slow link takes longer than that, so the web
 * server allows the browser's whole upload budget plus a minute, which keeps
 * the browser's own message (stalled, or over the total) ahead of a bare 408.
 * `headersTimeout` stays at Node's 60 seconds, which still bounds a client that
 * never finishes its headers. The relay keeps every default: its bodies are small.
 *
 * Node also closes a connection that has been idle for `keepAliveTimeout`, five
 * seconds by default, while the proxy pools its connections for far longer. A
 * request the proxy sends on a connection at the moment Node closes it is lost;
 * the proxy repeats one without a body on a fresh connection, but a body it is
 * streaming cannot be replayed, so an upload, a post or a sign-in is answered
 * 502 by the proxy without ever reaching the app. The side that closes idle
 * connections has to be the one that opens them, so the web server waits half a
 * minute longer than the proxy does.
 */
export const webServerOptions: ServerOptions = {
  requestTimeout: UPLOAD_TIMEOUTS.totalMs + 60_000,
  keepAliveTimeout: PROXY_IDLE_MS + 30_000,
};
