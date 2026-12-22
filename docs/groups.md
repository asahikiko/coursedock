# Project groups and group chats

v1's project groups rebuilt in v2 on the same rows: a group is a named set of
students who share chats with the AI TA. Students start groups and invite
classmates from the roster; course admins manage membership directly. A chat
shared with a group is an ordinary thread whose `chats.group_id` names the
group, so v1's existing group chats appear in v2 unchanged.

| Piece | Where |
| --- | --- |
| Rows | `groups`, `group_members`, `group_invitations` (v1 tables, verbatim), `chats.group_id`, `messages.user_id` |
| Storage | `apps/server/src/db/groups.ts`; group-aware thread queries in `db/threads.ts` |
| Rules and DTOs | `apps/server/src/groups/service.ts`, `policy/authorize.ts` (`group.*` actions, the `group` visibility) |
| Routes | `/api/groups` (`apps/server/src/groups/routes.ts`); chat routes unchanged except `visibility: 'group'` on create and `POST /api/threads/:id/copy` |
| AI turns | `chat/turn-runner.ts` (speaker labels, per-member workspace), `chat/instructions.ts` (the group setting) |
| Contracts | `packages/contracts/src/api.ts` (`Group`, `GroupInvitation`, `ThreadSummary.group`, `permissions.copyToGroup`, the request schemas) |
| Web | `apps/web/src/groups/` (Classmates section, staff page), `chat/Sidebar.tsx` (one section per group, copy-to-group), `chat/Messages.tsx` (sender labels) |

## What a student sees

- **Classmates** opens with a *Project groups* card: the groups they are in
  with their members, invitations waiting for an answer (accept or decline),
  and a form to start a group. Each classmate of the same institute carries an
  **Invite to <group>** button for every group the viewer is in that the
  classmate is not.
- **The sidebar** shows one foldable section per group under the ordinary
  chats, with a **+** to start a shared chat in it and a menu to leave the
  group or, for its creator and admins, delete it with its chats. Group chats
  are placed there whatever else they are (a group-targeted announcement
  included), pinned first, then by latest activity; archiving is per member,
  and archived group chats drop to the Archived section like any other.
- **A group chat** behaves like a private chat: every message is answered by
  the AI, the model picker and spending are the sender's, and files the AI
  creates go to the sender's own folder. What differs: every message is
  labelled with its sender (groupmates' bubbles sit left with their photo,
  the viewer's right), the top bar names the group, and a chat opened by one
  member is read and continued by all of them, live: the `thread` event
  reaches every member, so a reply one member asked for streams into the
  others' open tabs and their sidebars refresh.
- **Copy to <group>** in a private chat's menu makes a shared copy of the
  conversation in the group (v1's copy-to-group); the original stays private.
- Group chats have no branches (a branch family shares one folder, which in a
  group chat is one member's), no repository binding, no moderation, and no
  message editing or deletion; a member may rename one.

## Rules

The policy (`policy/authorize.ts`) decides everything from the loaded thread
or group:

| Action | Who |
| --- | --- |
| Read, write, rename a group chat | current members. Anyone else gets 404, so leaving a group closes its chats at once and opening one keeps no back door (v1's rule). |
| Delete a group chat | an admin who is a member. Members remove shared history by deleting the group instead. |
| Start a group | anyone who has chosen an institute; admins always. The creator is its first member; an admin may create an empty, staff-managed group. |
| Invite a classmate | any member. The invitee must exist, not be in the group, not have a pending invitation, and pass the institute rule. Students may send `GROUP_INVITATION_LIMIT_PER_DAY` (20) invitations a day; staff are exempt. |
| Accept or decline | the invitee. Acceptance re-checks the institute rule, since the group or the invitee can change while the invitation waits. |
| Leave | any member. The shared chats stay for the others. If the creator leaves, the remaining member with the lowest id becomes creator; an emptied group becomes staff-managed (`created_by` NULL) rather than losing its history. |
| Delete a group | its creator or an admin; the shared chats go with it (and their workspaces). Refused while one of them is answering. |
| List every group, add or remove members | admins, at `/api/groups/all`, `POST /api/groups/:id/members` and `DELETE /api/groups/:id/members/:userId`. |

**Groups stay inside one institute.** A shared chat is the one place a student
can talk to a classmate the institute boundary otherwise separates, so an
invitation, an acceptance and an admin's paste of addresses are each refused
when the account's institute differs from the group's (`groups/service.ts`
`joinRefusal`, v1's messages). Groups formed before this rule can already span
institutes; they keep working but cannot grow, and the admin page marks them
*Spans institutes* so staff can split them.

## Announcements to groups

A `groups` audience is delivered as v1 delivered it: one shared chat per group
with `announcement_id` set, owned by the publisher, with an
`announcement_deliveries` row for each active member pointing at that chat.
Every member lists it in the group's section, `GET /api/announcements` points
them at the same chat, replies are attributed to their writer, the replies view
groups them by student, and retracting the announcement removes the chat unless
someone replied. Group audiences are never backfilled to late joiners. v1's old
group deliveries in `tabot.db` now show for their members (they were hidden
while v2 had no group chats).

## What the AI sees

A turn in a group chat is the sender's: their route, budget and Library items.
The transcript replays every user turn as `[User — Name]` and the prompt as the
sender's (`harness/types.ts` `buildPrompt`, as in a discussion), and the course
instructions say the chat is shared by the group, how many members it has, who
wrote the newest message, and that files it creates are visible to that member
only. Workspaces are `data/workspaces/chat-<id>-user-<uid>`, one per member who
has used the AI there; deleting the chat or the group removes all of them.

## Not ported

v1 emailed invitations (v2 has no mailer; the invitation shows on Classmates
and the recipient's page refetches through the `invitations` event), forked a
shared link into a group (chat sharing is not in v2), and copied message
attachments with a chat (posts have no attachments in v2).

## Tests

`apps/server/test/groups.test.ts` covers starting a group, invitations and
their answers, the institute rule at every entry point, the daily limit, group
chat visibility and permissions, leaving, copy-to-group and its refusals,
deleting a group with its chats and workspaces, ownership hand-over, the group
announcement delivery, and an AI turn's speaker labels, instructions and
member notifications. `test/policy.test.ts` has the `group` visibility and
`group.*` rules.
