---
name: add-connector
description: Add a new third-party connector (plugin) such as GitLab, Google Drive or an MCP-backed service that students link to their account, or extend the GitHub connector. Use when a course wants the AI TA to reach a new external service.
---

# Add a connector

Read `docs/connectors.md` first. A connector is a server-side object
implementing `Connector` in `apps/server/src/connectors/types.ts`; the GitHub
connector in `apps/server/src/connectors/github/` is the reference.

1. **Credentials stay on the server.** Link flows keep a hashed one-time state
   (`github_oauth_states` is the pattern). Store only what the UI needs about
   the identity; never a long-lived user token unless the service cannot work
   without one, and then encrypt it and say so in the doc.
2. **Implement the interface.** `status()` reads its own env vars;
   `connectUrl`/`handleCallback` do the link; `prepareTurn({ actor, chatId, relay })`
   returns a `TurnContribution`: a `workspaceDir` to mount instead of the chat
   workspace, `mcpServers` the harness should load (all three harness adapters
   accept the same `McpServerSpec`, including `url` + `headers`), an
   `instructions` fragment, and `afterTurn` for sync-back (its `status` is
   `restarting` when the reply continues elsewhere). Anything the sandbox needs
   must be reachable without the real secret: keep the work on the server.
3. **Model-facing tools go on the relay, not in the container.** Build them
   with `createMcpServer` (`apps/server/src/mcp/server.ts`): each tool gets a
   context resolved from the grant through `deps.attempts` (student, chat,
   `askUser` for a browser confirmation, `requestRestart` when the workspace
   must change). Point the contribution at `${relay.baseUrl}/mcp/<name>` with
   `Authorization: Bearer ${relay.token}`. `connectors/github/tools.ts` is the
   reference; note how deletion asks the student before acting and how the tool
   descriptions tell the model what authorises each action.
4. **Register it** in `apps/server/src/index.ts` with
   `deps.connectors.register(...)`, pass its tool server in
   `createRelayApp(config, grants, { mcp: [...] })`, and emit
   `bus.emit(userId, { type: 'repositories' | ... })` on changes so open tabs refresh.
5. **Routes.** The generic connector routes handle status, connect, callback,
   refresh and disconnect for any registered connector. Service-specific
   inventory routes go in `apps/server/src/connectors/routes.ts` under
   `/api/connectors/<id>/...`. Anything destructive (deletion) checks ownership
   in the service, refuses while a bound chat is answering, and gets an admin
   variant.
6. **UI.** Add a card to `apps/web/src/settings/ConnectorsSection.tsx`; if the
   connector affects a chat, add a composer chip like `RepositoryChip.tsx`.
7. **Tests.** Stand up a fake of the service (see `test/fake-github.ts`) and
   cover the link flow, entitlement rules, the turn contribution, and each tool
   through `tools.handle(request, grant)` (see `test/github-tools.test.ts`).
8. **Docs.** Extend `docs/connectors.md` (including the third-party permissions
   the tools need) and `.env.example`.
