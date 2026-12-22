# Self-hosting CourseDock

Run commands from the repository root with Node.js 22.13 or later, pnpm
and Docker. Copy `.env.example` to `.env` (mode 600). Use absolute paths for
DATA_DIR and CONFIG_DIR if running from another working directory. Keep
the database, exam banks, uploads and backups outside the public web root.
Set your own endpoints, credentials, prices and allowances before enabling
real accounts. See [provider setup](../skills/configure-institute-provider/SKILL.md).

## Processes

One Node process serves everything: the web API on `PORT` (default 3000), the
provider relay on `RELAY_PORT` (default 3100), and the built web app from
`apps/web/dist` when `NODE_ENV=production`. Turns run in Docker containers
started by that process. State is `DATA_DIR` (SQLite database, workspaces).

```bash
pnpm install --frozen-lockfile
pnpm build
docker build -f docker/sandbox.Dockerfile -t coursedock-sandbox:latest .
NODE_ENV=production node --import tsx apps/server/src/index.ts
```

Put the process behind the Cloudflare Tunnel (or any reverse proxy) pointing
at the web port on `127.0.0.1` (3000 by default). Never
expose the relay port publicly.

Attendance checks record the address a reply came from
(`docs/announcements.md`). Behind the tunnel that is Cloudflare's
`CF-Connecting-IP`, which the server believes only from a peer on loopback, so
keep the proxy on the same machine and the web port bound to `127.0.0.1`. A
proxy on another host would make every check-in carry the proxy's address.
Browsers share a location only with a page served over HTTPS (or from
`localhost`), and not at all if a proxy adds a `Permissions-Policy` header
that turns `geolocation` off.

## Relay headers

The relay forwards the harness's own request headers (User-Agent,
`originator`, `OpenAI-Beta`, session ids) and replaces only the credential.
Primary rejects anything that does not present the Codex CLI's headers, so a
relay that rewrote them would break every GPT route.

## Sandbox network

Local development uses the default `bridge` network and the container reaches
the relay at `host.docker.internal:3100`. In production, isolate egress so a
sandbox can talk to the relay and nothing else:

```bash
docker network create --internal --subnet 10.88.0.0/24 coursedock-sandbox
# The host side of that bridge is 10.88.0.1. The relay binds 0.0.0.0 by default.
```

```dotenv
SANDBOX_NETWORK=coursedock-sandbox
RELAY_URL_FROM_SANDBOX=http://10.88.0.1:3100
```

Because the relay listens on all interfaces, restrict it with the host firewall
to the docker bridge and loopback (e.g. `ufw allow from 10.88.0.0/24 to any port 3100`
and deny elsewhere). A grant token is still required for every request.


## Optional Linux service

The systemd user units assume a checkout at `~/coursedock`, Node at
`~/.local/bin/node` and settings in `.env.local`. Copy `deploy/env.local.example`
and restrict its permissions to the service account. Only use the installer
with a trusted, protected origin. It enables an automatic update timer for
`origin/main` every two minutes. Run `deploy/install-systemd-user.sh` and
`deploy/deploy-v2.sh` for the first deployment. Check `/healthz` on the web port.
