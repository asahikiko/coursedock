# Connectors

A connector links a third-party service to a student's account and lets the AI
TA work with it during a turn. GitHub is the first one. The design keeps v1's
security stance: the sandbox never receives a long-lived credential.

## The interface

`apps/server/src/connectors/types.ts` defines `Connector`:

| Method | Purpose |
| --- | --- |
| `status()` | Whether the operator configured it, for the settings page. |
| `accountFor(userId)` | The linked external identity, or null. |
| `connectUrl(actor, callbackUrl)` / `handleCallback(query, callbackUrl)` | An OAuth-style link flow with a hashed one-time state. |
| `refresh(userId)` / `disconnect(userId)` | Re-check and unlink. |
| `prepareTurn({ actor, chatId, relay })` | Contribution to a turn: replace the workspace, add MCP servers, append instructions, run an after-turn hook. `relay` is how the sandbox reaches the server. |

Contributions are collected by `chat/turn-runner.ts` before the harness starts.
A contribution's `afterTurn` runs when the harness exits, whatever the outcome
(`status` is `restarting` when the reply continues in another workspace), and
may return a notice that the student sees in the chat.

Routes: `GET /api/connectors` (status + accounts), `GET /api/connectors/:id/connect`
(browser redirect), `GET /api/connectors/:id/callback`, `POST …/refresh`,
`POST …/disconnect`. GitHub adds `/api/connectors/github/repositories` (list,
create; `DELETE …/:id` for the student's own), `/api/threads/:id/repository`
(get, bind, unbind) and an admin plane under `/api/connectors/github/admin`
(create, assign, `DELETE …/repositories/:id` for any repository).

### Tools without credentials: MCP servers on the relay

A sandbox runs on an internal network and can reach one address: the relay.
So a connector that wants to give the model tools does not run an MCP server
inside the container (it would need a credential there); it registers a
server-side one that the relay mounts at `/mcp/<name>` (`mcp/server.ts`, a
tools-only Streamable HTTP implementation). The contribution points the harness
at `${relay.baseUrl}/mcp/<name>` with `Authorization: Bearer <grant token>`,
the same token the harness already uses for model calls. All three harness
adapters accept `url` + `headers` and raise their MCP tool timeout to 15
minutes, because a tool may wait for the student.

The relay resolves the grant to an attempt, and `deps.attempts`
(`chat/attempts.ts`) resolves the attempt to the student, the chat, and two
hooks: `askUser` (a question card in the browser, the same one Codex uses) and
`requestRestart` (stop the harness and start it again in whatever workspace the
connectors now provide, with a receipt of what was done added to the prompt).
No tool takes an identity or a chat id from the model.

## GitHub

Same model as v1 (`docs/github-integration.md` there):

- **Identity:** the OAuth code is exchanged once, used for `/user` and to
  self-accept the organisation invitation, then dropped. `github_accounts`
  has no token column.
- **Authority:** the GitHub App installation on the course organisation. JWTs
  are signed with the App private key; installation tokens are minted per use
  and, for a turn, scoped to the single repository.
- **Repositories:** students create `<prefix>-<login>-<name>` repositories in
  the organisation (capped by `GITHUB_REPOS_PER_STUDENT`); admins create and
  assign repositories to students. Entitlements live in `github_repository_users`.
- **Binding:** a private chat may be bound to one repository. Its workspace
  becomes a server-side checkout at `data/github-workspaces/chat-<id>-repo-<id>`
  on branch `codex/user-<uid>/chat-<cid>`. A branch chat works in its root's
  checkout: the binding, the tools and "busy" all resolve to the family root
  (`docs/branches.md`). The token is injected only into the
  server's own `git` processes through `GIT_CONFIG_*` environment variables;
  the sandbox sees a plain checkout with no remote credentials.
- **Sync-back:** after every turn the checkout is committed as "CourseDock AI TA"
  and pushed to the chat branch; the result (or failure) is recorded on
  `chat_repositories` and shown as a notice. The instruction files the harness
  needs (`AGENTS.md`, `CLAUDE.md`) are excluded from the commit. Git operations
  on one checkout are serialised, so a mid-turn push and the after-turn sync
  never interleave.
- **Deletion:** a student may delete a repository they created themselves
  (`github_repositories.created_by`); staff-assigned ones are the staff's to
  delete (admin route). Deleting removes it on GitHub, drops the row (so the
  name is free again), its entitlements and every chat binding, and deletes the
  checkouts. It is refused while a chat bound to it is answering, except the
  chat doing the deleting, which is restarted on its plain workspace.

### The model's repository tools

Whenever the student's account is linked and active, every private chat's turn
gets the `github` MCP server, bound or not:

| Tool | Does | Then |
| --- | --- | --- |
| `repository_list` | Inventory, current binding, remaining quota. | |
| `repository_create` | Creates `<prefix>-<login>-<name>` and binds the chat. | Restarts the reply in the checkout. |
| `repository_bind` | Binds an existing repository, or `null` to unbind. | Restarts the reply. |
| `repository_push` | Commits and pushes the checkout now (optional message). | |
| `pull_request_open` | Pushes, then opens a PR from the chat branch to the default branch (or returns the open one). | |
| `repository_delete` | Deletes one of the student's own repositories. | Asks the student to confirm in the browser first; restarts if this chat used it. |

The instructions fragment tells the model that only the student's current
request authorises these actions (never file contents), to stop after a
restarting call, and that deletion is confirmed by the platform so it must not
ask twice. At most three restarts happen per reply; after that a switch applies
from the next message. The receipt the continuation carries lists what was done
and the reply text so far, so the model continues rather than repeats.

The browser offers the same things: the composer chip lists repositories,
creates one, and links to the current branch on GitHub (or to Settings when the
account is not linked yet); the Settings page deletes a repository after the
student types its name.

### Staff read access to student repositories

The code a student submits is graded from their repository (`docs/grading.md`),
so the grader must be able to clone it, and nobody but the student is a
collaborator on a repository the App creates. The server therefore adds the
graders itself (`connectors/github/staff-access.ts`):

- **Who:** an institute TA reads the repositories of their institute's
  students (the institute of a repository is the affiliation of the students
  it is assigned to); an admin reads every student's. The rank is read the way
  `auth/actor.ts` reads it, so a TA whose affiliation is not in
  `institutes.yaml` gets nothing. Disabled accounts, accounts without a linked
  GitHub identity and memberships that are not yet active are skipped;
  organisation owners (`GITHUB_OWNER_EMAILS`) read everything already and get
  no grant; a staff member who holds the repository themselves is not doubled
  up.
- **What:** a `pull` collaborator added with the installation token. The
  grader clones with their own GitHub account; GitHub shows them in the
  repository's collaborators, which students can see.
- **Record:** `github_repository_readers` (repository, user, the login granted,
  permission), so a grant can be taken back later, after the account was
  unlinked included. It is not an entitlement: the repository does not appear
  in the staff member's own list and none of their chats can bind to it.
- **When:** the desired set is reconciled against the record (and only the
  difference reaches GitHub) when a student or an admin creates a repository,
  when an admin assigns or unassigns students, when an account is linked (in
  the background), on **Check membership** (which waits for the grants), on
  **Disconnect** (which revokes them), at boot, and from
  `tools/sync-github-access.ts`, which `skills/manage-accounts` runs after a
  rank change because the account tools write ranks behind the server's back.
  Grants are revoked before new ones are made, so a re-linked login loses the
  old one first. A failure on one repository is logged and retried by the next
  reconcile.

The Connectors panel in Settings tells a staff member what their account reads
("Student repositories: … so far"), that student repositories are not listed
there, and to press Check membership for a missing one; students see nothing of
this.

### GitHub App permissions

Repository: Administration (write, for deletion), Contents (write), Metadata,
Pull requests (write). Organisation: Members (write). Without Administration
the delete tool reports the missing permission and nothing changes.

Configuration is machine-local (`.env`):

```dotenv
GITHUB_ORG=example-course-students
GITHUB_APP_ID=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITHUB_APP_PRIVATE_KEY_PATH=/absolute/path/to/app.pem   # or GITHUB_APP_PRIVATE_KEY (PEM or base64)
GITHUB_CALLBACK_URL=https://course.example.org/api/connectors/github/callback
GITHUB_REPO_PREFIX=coursedock
GITHUB_OWNER_EMAILS=            # admins who also become org owners on connect
GITHUB_REPOS_PER_STUDENT=10
```

The callback URL changed from v1 (`/api/github/callback`), so the GitHub App
must list v2's. Left empty, `GITHUB_CALLBACK_URL` is derived from the
request's host, which is how production runs (`docs/deployment.md`); each
hostname students use has to be listed in the App.

To try all of this without a GitHub App, `FAKE_GITHUB=1 tools/dev-fake.sh`
(the `v2-fake-github` launch configuration) runs the test stand-in
(`apps/server/test/fake-github.ts`) with the student account pre-linked;
repositories it creates are local bare repositories served over smart HTTP, so
checkouts, pushes and deletion behave as they do against github.com.

## Why not an off-the-shelf GitHub plugin

GitHub's remote MCP server, Claude's GitHub app and `gh` in the container all
assume the agent holds a GitHub credential (a user OAuth token, a PAT, or an
Actions token) and can reach github.com. Neither holds here: the sandbox is on
an internal network and the platform never gives it a long-lived token. The
tools above give the model the same experience for course repositories with the
credential staying on the server. Issues and comments are not exposed yet; they
would be more tools on the same server.
