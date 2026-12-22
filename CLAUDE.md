# CourseDock

## Layout

| Path | What |
| --- | --- |
| `apps/server` | Node 22+ TypeScript, Hono. Auth, policy, chat turns, relay, sandbox, harness adapters. |
| `apps/web` | Vite + React + TypeScript, assistant-ui primitives, Tailwind. |
| `packages/contracts` | zod schemas shared by both: agent events, config files, API DTOs. |
| `config/*.yaml` | Course configuration: models, providers, institutes. No secrets. |
| `skills/` | Maintainer procedures (Claude Code skills). Follow them; update them when the procedure changes. |
| `apps/server/src/exams` | Closed-book exams: bank, papers, one session per problem, answers, the exam assistant (`docs/exams.md`). |
| `docker/sandbox.Dockerfile` | The per-turn sandbox image: Python stack + all harness CLIs. |
| `docs/` | One markdown file per subsystem, indexed in `docs/README.md`. |

## Rules that are not obvious from the code

- **The database is v1's `tabot.db`, unchanged.** v2 adds nullable columns and new
  tables only (`apps/server/src/db/schema.ts`). Never rename, drop, or change the
  type of an existing column: legacy clients must
  still be able to open the file if the course goes back to it.
- **Provider keys never enter a sandbox.** A turn gets a relay grant token; the relay
  (`apps/server/src/relay`) swaps it for the key. If you find yourself passing a
  provider key into a container env, stop.
- **Everything the model says passes through `chat/turn-runner.ts`** which folds
  workspace roots to relative paths and redacts tokens. Harness adapters must emit
  `AgentEvent`s from `@coursedock/contracts` and nothing harness-specific. The one
  exception is the exam assistant (`exams/clarifier.ts`): a direct call through
  the relay with no sandbox, no workspace and no token in the model's reach.
- **An exam's answers never depend on a model.** `exams/service.ts` records and
  marks them in the request; the bank's keys, rubrics and explanations are never
  sent to a student or put in a prompt.
- **Nothing of one course's exam is in the repository.** Problem sets live on the
  server in `DATA_DIR/exam-banks/`; code, tests and docs use made-up questions, and
  the assistant's instructions name no course (`docs/exams.md`, `skills/run-exam`).
  The one exception, kept by the maintainer's decision, is the launch video
  `docs/assets/intro.mp4`: it shows one question of DATA8014's Fall 2026 final quiz
  (closed 2026-12-02) and its answer. Add nothing more.
  The one exception, kept by the maintainer's decision, is the launch video
  `docs/assets/intro.mp4`: it shows one question of DATA8014's Fall 2026 final quiz
  (closed 2026-12-02) and its answer. Add nothing more.
- **Institute scoping is decided in `policy/authorize.ts`.** Routes call it with the
  loaded resource; do not add a rank-only middleware and hope every route checks scope.
- **Configuration changes are procedures, not UI.** Adding a provider, institute,
  model, or harness binding follows `skills/configure-institute-provider` or
  `skills/configure-harness`. Keep the skills correct when you change the loader.
- **Accounts are changed by procedure too.** There is no registration: accounts are
  created, and ranks written, only by `apps/server/src/tools/`, following
  `skills/manage-accounts`; update it when the account columns or tools change.

## Commands

```bash
pnpm install
pnpm dev                 # server on :3000 (+ relay :3100) and web on :5173
pnpm test                # vitest across packages
pnpm typecheck
docker build -f docker/sandbox.Dockerfile -t coursedock-sandbox:latest .
pnpm --filter @coursedock/server exec tsx src/tools/create-user.ts you@example.com pass123 --institute demo --admin
```

`SANDBOX_MODE=none` runs the harness CLI on the host (dev only); `docker` is the default.

## Committing

- Conventional-commit subjects; the body says why.
- Run `pnpm typecheck && pnpm test` before committing anything under `apps/` or `packages/`.
- Never commit `.env`, `data/`, or built output.
- Update the relevant `docs/*.md` and skill in the same change as the behaviour.
