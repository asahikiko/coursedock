import { isIP } from 'node:net';
import type { Context } from 'hono';

const isLoopback = (address: string) => address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
const firstValid = (...candidates: Array<string | undefined>) => candidates.map((v) => v?.trim()).find((v): v is string => Boolean(v) && isIP(v!) !== 0) ?? null;

/**
 * The address a request came from. In production every request arrives from
 * cloudflared on loopback, so the socket only ever names the tunnel; the
 * visitor is in `CF-Connecting-IP`, which Cloudflare sets itself and a browser
 * cannot forge. Forwarding headers are believed only when the peer is
 * loopback, that is, a proxy on this machine: a request that reached the port
 * directly is taken at its socket address whatever its headers say.
 * `country` is Cloudflare's two-letter guess for that address.
 */
export function resolveClientIp(peer: string | null, header: (name: string) => string | undefined): { ip: string | null; country: string | null } {
  const direct = peer ? peer.replace(/^::ffff:/, '') : null;
  if (!peer || !isLoopback(peer)) return { ip: direct, country: null };
  // A proxy appends the address it saw to X-Forwarded-For, so the last entry is the one this machine's proxy vouches for.
  const forwarded = firstValid(header('cf-connecting-ip'), header('x-forwarded-for')?.split(',').pop());
  const country = header('cf-ipcountry')?.trim().toUpperCase() ?? '';
  return { ip: forwarded ?? direct, country: forwarded && /^[A-Z0-9]{2}$/.test(country) && country !== 'XX' ? country : null };
}

export function clientAddress(c: Context) {
  // `incoming` is the Node request under @hono/node-server; it is absent when a test calls the app directly.
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? null;
  return resolveClientIp(peer, (name) => c.req.header(name));
}
