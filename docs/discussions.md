# Discussions: public posts and the human-TA queues

v1's **Public posts** and **Ask a human TA** rebuilt in v2, on the same rows.
Both are *discussions*: threads several people read and write, where the AI TA
is a guest who answers only when someone mentions it. The difference between
them is who can see the thread.

| Board | Route | Who reads it | v1 columns |
| --- | --- | --- | --- |
| Public posts | `/posts`, thread at `/posts/:id` | the whole course | `chats.is_public = 1`, `audience_affiliation NULL` |
| Ask a human TA | `/ask-ta`, thread at `/ask-ta/:id` | one institute's students and TAs, plus course admins | `chats.is_public = 1`, `audience_affiliation = <institute code>` |

Nothing was added to the database: v1 already had every column (`is_public`,
`audience_affiliation`, `pinned_global`, `locked`, `moderated_by_admin` on
`chats`; `user_id`, `endorsed`, `deleted`, `edited_at`, `moderated_by_admin` on
`messages`).

## The one idea: a thread has a visibility

`packages/contracts/src/api.ts` defines `ThreadVisibility = 'private' | 'group'
| 'course' | 'institute'` (`group` is a project group's shared chat,
`docs/groups.md`; `isDiscussion` is true for the last two). `db/threads.ts`
derives it from the v1 columns in SQL and every route, DTO and policy rule keys
on it. There is no separate "post"
resource: a public post is a thread whose visibility is `course`, and the chat
routes, the message table, the SSE stream and the workspace panel all apply.

What differs by visibility:

- **Reading.** `policy/authorize.ts` `thread.read`: the owner for `private`,
  everyone for `course`, the institute's members and admins for `institute`.
  Anything else is `notFound`, so a TA cannot probe another institute's queue.
- **Answering.** `POST /api/threads/:id/messages` starts an AI turn in a
  private chat. In a discussion it stores a human message and returns it as
  JSON, unless the text mentions the AI (`@ai`, `@ta`, `@bot`, `@tabot`;
  `mentionsAi` in contracts, shared with the browser so both sides agree
  before the request is sent); then it streams the turn like any chat.
- **Opening.** A discussion is created with its first post in one transaction
  (`POST /api/threads` with `visibility` and `content`), so a board never
  shows an empty thread; v1's "New question (not posted)" rows do not exist.
  The title is optional and defaults to the first sixty characters of the
  post. The opening post is a message to people; mention the AI in a reply.
- **Listing.** `GET /api/threads` is the viewer's private chats (the sidebar);
  `?visibility=course` or `?visibility=institute[&institute=code]` is a board,
  pinned threads first. Everyone but admins gets their own institute whatever
  they ask for; admins name the queue, and may also open a question in any
  queue since an operator account often has no institute of its own.

## Who may do what

The policy is the only place these rules live; routes load the thread (and
message) and ask. `chat/threads.ts` turns rows into the resources the policy
reads and into DTOs that carry the answers as `permissions`, so the browser
draws exactly the controls the server will accept.

| Action | Student | Institute TA (own queue) | Institute TA (course-wide post) | Admin |
| --- | --- | --- | --- | --- |
| Read, reply | yes | yes | yes | yes |
| Reply in a locked thread | no | yes | no | yes |
| Edit own message | within 15 min | within 15 min | within 15 min | within 15 min |
| Delete own message | within 15 min | any time | within 15 min | any time |
| Delete others' messages, endorse | no | yes | no | yes |
| Pin for everyone, lock, rename | no (author may rename) | yes | no | yes |
| Delete the thread | own posts | yes | no | yes |

The **admin boundary** is v1's: a TA may not undo what a course admin did.
An admin's endorsement, pin, lock or deletion stamps `moderated_by_admin` on
the row, an admin-authored message or thread counts the same, and an admin
reply protects a whole thread from deletion by a TA, because deleting it would
destroy that reply. The policy sees these as `adminTouched` and `adminReplied`
on the resource; the route computes them from `users.adminIds` (the
`ADMIN_EMAILS` accounts plus `platform_admins`).

Message edits and deletions exist only in discussions. Deleted messages stay
as tombstones (`deleted = 1`, empty content) so a thread still reads; the
transcript replayed to the model skips them.

## Live updates

The `/api/events` stream now carries `{ type: 'thread', chatId, visibility,
institute }`. `chat/threads.ts` `notifyThread` sends it to the thread's
audience: the owner of a private chat, everyone connected for a public post,
one institute plus the admins for a TA question. `events/bus.ts` matches the
audience against what each connection registered at subscribe time (institute
and admin flag), so no database lookup happens on the event path. The turn
runner emits it when a summoned AI reply is accepted and again when it ends.

The browser (`chat/store.ts`) refetches the open thread on the event, unless
this tab is itself streaming a reply into it, and attaches to a running attempt
it finds, so a classmate watching the thread sees the AI answer stream in. The
board pages listen to the same event to refetch their list. The `chats` event
remains for the sidebar.

## What the AI sees

When summoned, the turn is the summoner's: their route and budget, their
Library items, their per-chat workspace (`data/workspaces/chat-<id>-user-<id>`,
so a discussion has one workspace per participant who has summoned the AI, all
removed when the thread is deleted). The transcript replays the thread with
each user turn labelled `[User — Name]` (`harness/types.ts` `buildPrompt`),
and the course instructions say the thread is a conversation among people, who
can read it, that the AI was summoned by name, and that files it creates are
visible only to the summoner. A discussion is never retitled by the runner.

Repository bindings (`connectors/routes.ts`) are refused on discussions: a
checkout replaces the chat's workspace and is bound per chat, not per user.

## Web

`discussions/BoardPage.tsx` is both boards: a searchable list with author,
excerpt, reply count and staff pins and locks, a **New post** / **Ask a
question** dialog, and for admins a row of institute chips. The thread view is
the ordinary `ChatPage`, under the board's route so the sidebar keeps the board
highlighted; it gains the visibility badge, a moderation menu (rename, pin,
lock, delete) and a back link. In a discussion every message is a card with
its author's name, avatar, time, a **Course staff** badge and the hover
controls the permissions allow; the AI's replies are cards labelled **AI TA**.
The composer accepts posts from anyone who can read the thread, with or
without AI access, and says how to summon the AI. Repository and branch
controls are hidden there.

## Not ported

Emoji reactions, quote-replies and attachments on discussion messages stay in
v1, as does searching across posts. v1's per-post `question_preview` display
rule is unnecessary since posts cannot be empty.
