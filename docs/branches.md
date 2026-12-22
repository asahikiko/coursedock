# Branch chats

v1's **Branch in new chat** rebuilt in v2 on the same rows. A student forks a
private chat at one of its AI replies into a new chat that inherits the
conversation up to that reply and then goes its own way, while both chats
keep working in one project folder. It is for trying a different question or
approach from a known point without losing the original thread.

| | v1 | v2 |
| --- | --- | --- |
| Rows | `chats.parent_chat_id`, `messages.inherited_from_chat_id` | the same, nothing added |
| Family shape | one level: branching a branch makes a sibling | the same |
| Workspace | `family-<rootId>` shared by every member | the root's `chat-<rootId>-user-<uid>` shared by every member |
| Turns | parallel agents in the shared folder | one member of a family answers at a time |
| Repository | v1 refused repositories on branches | a branch works in its root's checkout |

## What the student sees

- Every AI reply in a private chat has a hover action **Branch in new chat**
  (`chat/Messages.tsx`). It creates the branch and opens it; the sidebar shows
  it nested under the original chat with a branch icon.
- The branch opens with the inherited messages, then a divider, **Branched
  here · N messages carried over from "…"**, after the last of them. Inherited
  replies render exactly as the originals (activity cards and "Worked for"
  included), because the copies keep their parts and attempt id.
- The top bar of any chat in a family shows a chip (**Branch of …** on a
  branch, **N branches** on the root) that lists the whole family and switches
  between them. The workspace panel says the folder is shared.
- The sidebar nests branches under their root wherever the root sits
  (Assignments, Announcements, Chats, Pinned, Archived), and places the family
  by its latest activity. A branch archived, pinned or searched apart from its
  root stands on its own line, still marked as a branch.
- Deleting a root asks about its branches and removes them with the shared
  folder; deleting a branch leaves the original chat and the folder alone.

## How it works

`POST /api/threads/:id/branches` with `{ messageId, title? }`
(`chat/routes.ts`) checks that the chat can be branched (`chat/branches.ts`
`branchRefusal`: a private chat that has an AI conversation, so not a
discussion and not an announcement that takes replies for staff), that the
message is a finished AI reply of this chat, and then, in one transaction,
inserts a `chats` row with `parent_chat_id` set to the family root (the chat
itself, or its own root when it is already a branch) and copies the
conversation through the branch point into it (`db/messages.ts`
`copyThrough`: user and assistant rows, tombstones and running rows left out,
each copy stamped with `inherited_from_chat_id`). The new row also takes the
source chat's last model and effort so the picker reopens where the student
was. The default title is v1's: `Branch: <first 45 characters of the reply>`,
or `Branch N`.

A branch row is otherwise bare: no `assignment_id`, `announcement_id` or
repository binding of its own. Everything that keys on the workspace resolves
to the family root through `familyRoot` (`chat/branches.ts`):

- **Turns** (`chat/turn-runner.ts`) run in the root's workspace, hand
  connectors the root's id (so a repository checkout and the repository tools
  act on the root's binding), and take the root's assignment brief or
  announcement context. The course instructions say the folder is shared by
  the family's branches and, on a branch, that the chat continues from an
  earlier point of the original.
- **Admission** treats the family as one chat: a turn is refused with
  `turn_in_progress` while any member is answering. v1 ran family members in
  parallel with per-turn context directories; v2 stages Library and
  announcement files inside the workspace and cleans them up after the turn,
  which two concurrent turns in one folder would break, so v2 serialises.
- **Files** (`/api/threads/:id/files` and the download) list the root's
  folder. The repository routes (`connectors/routes.ts`) read and change the
  root's binding, and "busy" means anywhere in the family, as does the
  connector's `isChatBusy` and the assignment submission's "wait for the
  reply" check (`familyRunningById`).
- **Deletion** of a root deletes its branches explicitly (a database created
  by v1 added `parent_chat_id` without the cascade) after refusing while any
  branch is answering, then removes the root's workspace.

`ThreadSummary` carries `branch` (`rootId`, `rootTitle`, `inheritedCount`,
`inheritedFromTitle`, all computed in `db/threads.ts` SQL), `branchCount`, and
`permissions.branch`; each `ChatMessage` carries `inherited`. The browser's
`chat/family.ts` builds the sidebar tree (`familyTree`), the switcher
(`familyOf`) and the divider position (`branchPointId`).

The assignment submission snapshot already froze "the root chat and any child
sessions" for v1's families (`docs/assignments.md`); a v2 branch of an
assignment chat is snapshotted the same way. The submit button stays on the
root, which the branch's top-bar chip leads back to.

## What the AI sees

The transcript of a branch is its own rows, inherited ones included, so the
model continues from the branch point as if the conversation had always been
this one. It is told the folder is shared with the other branches and to look
before creating or overwriting files. Sibling transcripts are not exposed
(v1 wrote them into `.tabot-context/sessions/`); each branch sees the shared
files and its own conversation.

## How it fails

- Branching a running reply: 409 `turn_in_progress`; a user message or a
  message of another chat: 400 or 404; a discussion or a replies-only
  announcement chat: 400 `not_branchable`.
- Sending in a chat while a sibling answers: 409 with "This chat or one of
  its branches is already answering".
- Deleting a root while a branch answers: 409.
- A branch whose root is gone (only possible in a v1-created database without
  the cascade) stands on its own: it keeps its own workspace, and its chip and
  divider fall back to "the original chat".

## Not ported

Parallel turns across a family and the sibling transcripts v1 wrote into the
shared folder. v1-era message attachments are not copied into a branch (v2 has
no attachment upload; the text of the message travels). Chat sharing (v1's
share links) is a separate feature and stays in v1.
