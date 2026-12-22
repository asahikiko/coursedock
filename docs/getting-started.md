# Getting started

## Try the local demo

Install Node.js 22.13 or newer and pnpm 10.14.0. Use a fresh checkout without
production settings. To try a chat, install the corresponding agent CLI on PATH.

```sh
pnpm install --frozen-lockfile
bash tools/dev-fake.sh
```

Open [localhost:5173](http://localhost:5173). Sign in as `student@example.edu`
or `admin@example.com` with the demo password `pass1234`. The local provider
returns canned responses. Agent CLIs run on your machine in this mode.
Use it only for trusted local testing. Keep the demo server and its accounts
off public networks.

## Run a course

[Self-hosting](deployment.md) covers Docker, the web server and the relay.
The [configuration](../config/) uses a fictional university and sample prices.
Copy it outside the checkout, set `CONFIG_DIR` and configure your provider
endpoints, models and budgets. Store credentials in private environment files.
Follow the [account guide](../skills/manage-accounts/SKILL.md) to provision staff
and students. Keep rosters, student work, exam banks and backups private.

## Development

```sh
pnpm typecheck
pnpm test
pnpm --filter @coursedock/web build
```

The [architecture guide](architecture.md) follows a chat turn through
the server, sandbox and relay. The [documentation index](README.md)
covers individual features. References to v1 describe legacy database
compatibility. A new installation starts with an empty SQLite database.
