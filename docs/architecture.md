# Architecture

## The shape

```
browser (React + assistant-ui)
   │  /api/*  (cookie session, SSE)
   ▼
apps/server  ─────────────────────────────────────────────────────────────┐
  auth · policy · chat/turn-runner · usage ledger (SQLite tabot.db)        │
  relay (:3100)  ◄──────── per-attempt grant token ────────┐               │
   │ real provider key                                     │               │
   ▼                                                       │               │
provider API (Primary / Kimi / Anthropic / …)     docker run --rm sandbox │
                                                     harness CLI (codex | claude | kimi)
                                                     /workspace  = data/workspaces/chat-<id>-user-<id>
                                                     /home/agent = data/attempts/<attempt>/home (disposable)
```

## One turn, end to end

1. `POST /api/threads/:id/messages` validates the body, picks the route
   (provider + model + harness) from `config/institutes.yaml` for the actor, and
   calls `TurnRunner.start`. Admission checks: enrolment confirmed, no turn
   already running in this chat, per-user and global concurrency, every budget
   that applies to the actor (institute monthly, student monthly, and the
   student's allowance on the route's provider; `docs/usage.md`) not exhausted,
   provider key present. The route is resolved before the budget check, because which
   allowance binds depends on the provider it resolves to.
2. The user message and an empty assistant message (`status = running`) are
   inserted; a `usage_log` row is created with an immutable pricing snapshot.
   The HTTP response becomes an SSE stream fed by the `TurnBroker`.
3. The runner issues a **relay grant**: a random token bound to the attempt,
   provider, upstream model and wire API. The sandbox only ever sees this token.
4. The student's active Library items are staged read-only under `library/`
   in the workspace for this turn (`docs/course-pages.md`); in an announcement
   chat the announcement's files are staged under `announcement/` the same way
   and its staff-only instructions join the course instructions
   (`docs/announcements.md`). Connectors contribute too (`docs/connectors.md`):
   a repository checkout as the workspace, MCP servers the relay hosts at
   `/mcp/<name>` (reached with the same grant token), and instruction fragments.
5. The harness adapter's `prepare()` returns argv, env and files: its CLI config
   pointing at the relay (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, or
   `~/.kimi/config.toml`) and the course instructions as `AGENTS.md`/`CLAUDE.md`
   in the workspace. Files land in the attempt HOME and the chat workspace.
6. `docker run --rm -i` starts the sandbox: read-only rootfs, no capabilities,
   1 CPU / 1 GB / 256 pids, `/workspace` and `/home/agent` bind-mounted, `/tmp`
   tmpfs. The harness CLI is driven over stdio.
7. The adapter's `run()` normalises the CLI's protocol into `AgentEvent`s
   (`packages/contracts/src/agent-events.ts`). The runner folds workspace roots
   out of every string, redacts the grant token, accumulates the message parts,
   publishes each event to the broker, and enforces the time and workspace-size
   limits. The size limit (`SANDBOX_WORKSPACE_MAX_BYTES`, 512 MB) is checked
   before the sandbox starts and every two seconds while it runs; a folder over
   it fails the turn with the size and the way out, rather than the bare exit
   code of the killed container. Since the agent's turns are stopped as they
   start once the folder is over the limit, the agent can never shrink it: the
   Workspace panel shows the folder's size against the limit and lets the
   student delete a file or empty the folder (`DELETE /api/threads/:id/files`,
   with or without `?path=`), refused while any chat of the family is
   answering. Tool folders (`.venv`, `node_modules`, `.git`, harness scratch)
   are listed as one entry each with their total size, since that is where a
   full workspace's bytes usually hide, and can be deleted like any file; only
   the instruction files are kept. When a connector swaps in a repository
   checkout (`Connector.workspaceDir`), the panel lists, sizes and deletes in
   that checkout, since that is the folder the turn is measured in. Files a
   student sends with a message are placed in the same folder under `uploads/`
   and named to the model (`docs/chat-uploads.md`).
8. Every model call goes through the relay, which rewrites `model` to the
   provider slug, injects the key, streams the response back, and parses the
   usage object out of the SSE. Usage accumulates on the attempt; the same
   budgets are re-checked before every upstream call and a 429 stops the harness
   mid-turn.
9. On `turn_completed` (or abort/timeout) the assistant message gets its final
   text and `parts_json`, the ledger row is finalised with cost, the attempt HOME
   is deleted, and `done` reaches the browser. The workspace persists for the
   next turn of that chat, and for the turns of its branches: a chat forked at
   an AI reply works in its root's workspace (`docs/branches.md`).

A message in a chat of an exam is the exception to all of the above
(`docs/exams.md`). Each problem of a student's paper has a session of its own;
an answer sent there is recorded by the server itself, in the request, with no
model and no container. Only what the student writes to the exam assistant
reaches a model, as one streaming call from the server through the relay with
a grant (`exams/clarifier.ts`), so it is metered like any reply but never
touches a sandbox, a harness or `turn-runner.ts`. It is also the only call
that may use a route outside the student's institute's list: the course's
exam assistant route (`examAssistant` in `config/institutes.yaml`) answers
every institute's students.

A connector tool may ask for a restart mid-reply (the student's repository
changed): the harness is stopped, the connectors prepare the turn again, and a
new process continues the same reply, same attempt and grant, in the new
workspace with a receipt of what was already done (at most three times).

## Why a relay

v1 put the provider key into the container environment; under
`danger-full-access` a student could ask the model to `echo $OPENAI_API_KEY`.
With the relay the container holds a token that only works for its own attempt,
for a few minutes, against one model. The relay is also the one place usage is
measured, so billing is identical whether the harness is Codex, Claude Code or
Kimi, and whether or not the harness reports usage itself.

The relay speaks three wire APIs (`responses`, `chat`, `anthropic`) and does no
translation between them. A route is valid only when the provider exposes the
harness's wire; `config/load.ts` rejects anything else at boot.

## Why harness adapters, not one protocol

Each CLI has a native driving protocol: Codex app-server JSON-RPC, Claude Code
stream-json, Kimi print-mode JSONL. The shared `readLines` reader decodes UTF-8
across stdout and stderr chunks so a split character survives JSON parsing.
Adapters keep each CLI's best features
(Codex question cards, Claude thinking deltas) and hide the differences behind
`AgentEvent`. The UI and the persistence format know nothing about harnesses,
so adding one is a server-only change (`skills/configure-harness`).

Turns are stateless on the harness side: the transcript is replayed into each
prompt. That costs input tokens but needs no persisted CLI sessions, survives
image upgrades, and makes every harness behave the same on a reloaded chat.

## Paths students see

The model works in `/workspace`. Activity cards, diffs and the reply text are
folded so `/workspace/out/plot.png` shows as `out/plot.png`; a streaming folder
buffers the tail of each delta so a root split across two deltas still folds.
The course instructions tell the model to use relative paths and never present
a path as a link. The only path a student can still see is one they ask for
explicitly (`pwd`).

## Roles and institutes

`Actor.role` is derived per request: `admin` from `ADMIN_EMAILS` or the
`platform_admins` table, `institute_ta` from `users.staff_role` plus a known
`users.affiliation`, otherwise `student`. Institutes are entities in
`config/institutes.yaml`, keyed by the same code stored in `users.affiliation`.
`policy/authorize.ts` answers every access question with the loaded resource,
returning `notFound` for cross-institute rows so a TA cannot probe another
institute. A thread carries a visibility (`private`, `group`, `course`,
`institute`) derived from v1's `group_id`, `is_public` and
`audience_affiliation`; a group chat is shared by a project group's members
(`docs/groups.md`), and public posts and the human-TA queues are threads of the
last two kinds, moderated by admins and by the institute's own TA, with the AI
joining only when mentioned (`docs/discussions.md`). Who has an account, and which rank it holds,
are procedures in `skills/manage-accounts`, carried out with the tools in
`apps/server/src/tools/`; v2 has no sign-up page. Course staff may also hold
personal API keys (`api_keys`) that open the grading API as them, with the
rank they hold at the time of the request (`docs/grading.md`).

## Database

The SQLite file (`data/tabot.db`) keeps the legacy schema. CourseDock adds nullable columns
(`messages.parts_json`, `usage_log.harness`, ...) and the `platform_admins`
table. `apps/server/src/db/schema.ts` documents every column v2 relies on so a
fresh database is also a valid v1 database. The course pages (Course info,
Library, Classmates, Profile) read and write the v1 tables and files in place;
`docs/course-pages.md` covers them and the photo pipeline. Announcements do the
same with v1's announcement tables (`docs/announcements.md`); the only new
columns are `announcements.auto_archive_at` and `announcements.attendance`,
and attendance check-ins are a table of their own (`announcement_checkins`).
Assignments use v1's assignment
tables unchanged (`docs/assignments.md`): an assignment chat is a private chat
with `assignment_id` set, and the turn runner appends the assignment brief and
the staff's confidential guidance to the instructions. Scores staff upload
through the grading API are v2's own `assignment_scores` table
(`docs/grading.md`). Exams are v2's own too: a chat of an exam is a private
chat with `exam_id` set (and `exam_item` on the session of one problem), and
the bank, the papers, the answers and the page's reports live in the `exam_*`
tables; the problem set files an exam is made from are kept in
`DATA_DIR/exam-banks/`, not in the repository (`docs/exams.md`). Public posts and the TA
queues are v1's `chats` rows with `is_public = 1`, unchanged in shape. Branch
chats are v1's `parent_chat_id` rows with `messages.inherited_from_chat_id`
on the copied messages (`docs/branches.md`).

## Not in v2

Registration and password reset by email, v1's in-app grading (rubrics and
the grading assistant; release, submission, the grading bundle, the score
upload and grade release to students are in v2, `docs/assignments.md` and
`docs/grading.md`), v1's Admin pages (Analytics with
Kick and Staff role, AI spending limits), harvested records,
announcement email and reminders, chat sharing, emoji reactions,
quote-replies and attachments on posts, search across posts, and the PDF.js
paper reader.

These legacy features are unavailable in this release.
