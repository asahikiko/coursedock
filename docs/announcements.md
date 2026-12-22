# Announcements

Course staff publish an announcement to an audience; every recipient gets it
as a chat at the top of their list, opened by the announcement itself, and
replies land where staff can read them. v2 reads and writes the same rows v1
did (`announcements`, `announcement_attachments`, `announcement_deliveries`,
`chats.announcement_id`), so announcements published from either app appear
in both, and the ones already in `tabot.db` show up unchanged.

| Piece | Where |
| --- | --- |
| Rows and delivery | `apps/server/src/db/announcements.ts` |
| Audience resolution, DTOs, policy resources | `apps/server/src/announcements/service.ts` |
| Routes under `/api/announcements` | `apps/server/src/announcements/routes.ts` |
| Files and instructions for an AI turn | `apps/server/src/announcements/staging.ts` |
| Attendance: distance, venue verdict, the visitor's address | `apps/server/src/announcements/attendance.ts`, `util/client-ip.ts` |
| Chat-side behaviour | `apps/server/src/chat/routes.ts`, `db/threads.ts`, `chat/turn-runner.ts` |
| Contracts | `packages/contracts/src/api.ts` (`Announcement*`, `ANNOUNCEMENT_LIMITS`, `GeoPointSchema`) |
| Web | `apps/web/src/announcements/` (list, composer), `chat/AnnouncementCard.tsx`, `chat/Sidebar.tsx`, `chat/geolocation.ts` |

## What staff set when publishing

The composer at `/announcements/new` has the announcement on the left (title,
Markdown body with a preview, up to five attachments of 20 MB) and the
delivery settings on the right:

- **Audience**: everyone, one or more institutes, project groups, or named
  people. Institute TAs may address only their own institute or people in it;
  admins may address anything. Disabled accounts never receive anything, and an
  address that resolves to no active account fails the publish rather than
  being skipped. A group audience is delivered as one shared chat per group
  (`docs/groups.md`), everything else as one private chat per person.
- **Student replies**: *Saved for course staff* (the default; a reply is stored
  and no AI turn runs), *Answered by the AI TA* (each reply is a normal turn
  that also sees the announcement, its files and the staff-only instructions)
  or *Attendance* (replies are saved for staff, and a student has to share
  their location to reply; see *Attendance checks* below).
  The first two are v1's `ai_enabled`, snapshotted on every delivered chat as
  `chats.announcement_ai_enabled`, so a retracted announcement's retained chats
  keep their mode. v1's "harvest instructions" (`metric_instruction`) are not
  offered; the column stays NULL.
- **Deadline**: optional; shown as a badge in the chat header, the list and the
  sidebar, and given to the AI TA as context. There are no reminder emails.
- **Pin to the top**: for a number of days, until the deadline, or always.
  Stored in v1's `pin_until` (`forever` | ISO time | NULL). While it holds, the
  chat is pinned for every recipient, who cannot unpin it.
- **Auto-archive**: after a number of days or the day after the deadline. Stored
  in `announcements.auto_archive_at` (a v2 column). Once the time passes the
  announcement counts as archived for everyone.

Publishing is two clicks: the first arms an inline confirmation that names the
recipient count, the second sends. Nothing about a published announcement can
be edited afterwards; it can be pinned or unpinned, archived or unarchived, or
withdrawn.

## Delivery

`POST /api/announcements` is one transaction: the announcement row, its
attachment templates (files under `data/announcements/`, SHA-256 recorded),
and, per recipient, a chat with `announcement_id` and the reply-mode snapshot,
an opening assistant message holding the body, per-message `attachments` rows
pointing at the same stored file (so v1 also lists the files on that chat), and
an `announcement_deliveries` row. For a group audience the chat is one per
group (`chats.group_id` set, owned by the publisher) with a ledger row per
active member pointing at it. Recipients are notified through the
account event stream and their list refreshes. Delivery is synchronous: a
course-sized roster is a few hundred inserts.

The opening message is the body alone. v1 seeded `**title**` plus a
`⏰ **Deadline:**` line into the message; v2 shows title and deadline in the
chat header and trims those from legacy openings when it serves the chat.

Accounts that appear later inherit active `everyone` and matching-institute
announcements the first time they list their chats or announcements
(`deliverPending`), the way v1 backfills at registration, except that archived
announcements are not delivered. Group and named-people audiences are never
backfilled.

A `groups` audience is one shared chat per group, as v1 delivered it; every
member of the group lists it in the group's sidebar section and
`GET /api/announcements` points them at that chat. v1's old shared group
deliveries are listed the same way.

## Pinned, archived, and the sidebar

`db/threads.ts` computes `pinned` and `archived` for every chat against the
current time: a personal pin or the announcement's `pin_until`; a personal
archive flag, staff's `archived`, or a past `auto_archive_at`. Nothing runs on a
schedule. The sidebar shows an **Announcements** section above the private
chats (staff-pinned first), and archived announcements drop into the shared
**Archived** section at the bottom.

Every section of the chat list (Assignments, Announcements, Chats, Archived,
and whatever the list grows next) is a `SidebarSection` in `chat/Sidebar.tsx`:
its header is a button with a chevron that folds the section, and the count of
hidden items shows while folded. Only Archived starts folded. The choice is
kept per browser in `localStorage` under `d8-fold:<section>`; nothing is
stored on the server. Typing in the search box shows every match regardless of
the fold (the saved choice is not changed), and the search also covers archived
chats.

Students may pin an announcement chat but not rename, archive or delete it
(v1's rule; the message says course staff decide when it archives). Admins keep
full control of their own copy. A student's reply in a *saved for staff*
announcement returns `201 { message }` from `POST /api/threads/:id/messages`
instead of a turn stream; the web store appends it and the composer shows
"Replies go to course staff". In an *AI TA* announcement the turn runner adds
an instruction fragment (title, dates, the staff-only instructions under a
confidentiality notice) and stages the attachments read-only under
`announcement/` in the workspace, exactly as the Library is staged.

## Attendance checks

Publishing with *Attendance* makes replying the act of checking in. The
announcement stores its settings in `announcements.attendance` (a v2 column,
JSON `{ venue, radiusM }`; NULL on every other announcement) and is always
published with `ai_enabled = 0`, so its replies are saved for staff. Asking for
both attendance and AI replies is refused.

What a student meets:

- The chat header says *Attendance check*, and above the composer a panel says
  what will be recorded (their location and IP address, once, shown to course
  staff only) with a **Share location** button. The composer is closed until
  the browser has answered with a position.
- If they refuse the browser's prompt, or the device cannot place itself, the
  panel says why and what to do; they cannot reply. The server enforces the
  same rule: `POST /api/threads/:id/messages` without `checkin` answers
  `403 { error: 'location_required' }` and saves nothing.
- Sending reads the position again (no prompt once allowed) and posts it as
  `checkin: { latitude, longitude, accuracyM }` with the message. A reading
  the student shared less than five minutes earlier stands in when the device
  is slow to answer; a refusal is never papered over. The position lives in
  the tab's memory until then and is dropped once the reply is saved.
- The first reply writes one `announcement_checkins` row (`UNIQUE
  (announcement_id, user_id)`), in the same transaction as the message. Later
  replies need no location and change nothing; the header shows *Checked in*
  with the time.

Course staff (admins and institute TAs) receive their own copy of what is
published and reply without a check-in: attendance is taken of students. In a
group's shared chat every student member checks in for themselves.

What is recorded with the position:

- **The address the reply came from.** In production every request reaches
  the server from cloudflared on loopback, so the socket names only the
  tunnel. `util/client-ip.ts` reads `CF-Connecting-IP` (else the last entry of
  `X-Forwarded-For`), and only when the peer is loopback, that is, a proxy on
  this machine; a request that reached the port directly is taken at its
  socket address whatever headers it carries. `CF-IPCountry` is kept beside it.
  In local development the address is `127.0.0.1`.
- Nothing else: no user agent, no repeated readings, nothing while the chat is
  merely open.

What staff see, under each person in the announcement's replies
(`GET /api/announcements/:id/replies`, each reply's `checkin`) and in the
**Download CSV** sheet:

- the coordinates (a link to the point on OpenStreetMap), the accuracy the
  browser reported, the address and its country;
- when the publisher set a **venue** (the composer's *Use my current
  location*, read from the publisher's own browser, so it is the room when
  they publish from it) the distance from it and a verdict against the chosen
  radius (100 m to 1 km, default 250 m): *At the venue* when the point is
  inside, *Near the venue* when it is outside but its accuracy circle reaches
  in (what a laptop placed by Wi-Fi often reports from the right room), *Away
  from the venue* otherwise. Without a venue the positions are listed
  unjudged.

The verdict is for staff to read; no reply is refused for being far away. The
venue and the count of check-ins are in the staff view of the announcement
only; a student's view says whether they still have to share a location and
when they checked in.

Limits worth knowing before relying on it: a browser's position can be
spoofed with developer tools, an address says which network and not which
room (mobile data in the lecture theatre looks off-campus, a campus VPN from
home looks on-campus), and neither notices a classmate signing in as someone
else. The records are evidence to read next to the reply, not proof.

Withdrawing the announcement deletes its check-ins (`ON DELETE CASCADE`); the
chats kept because someone replied become ordinary saved-for-staff chats and
ask for no location.

## Reading and managing

The list raises a card above its siblings while its action menu is open. The
card entrance animation and archived opacity create stacking contexts, so the
card itself must be raised for Edit, Pin, Archive and Withdraw to remain visible
and clickable over the following announcement. Closing the menu restores the
normal stacking order.

- `GET /api/announcements`: what was delivered to the caller (`chatId` is their
  own chat), plus, for staff, everything in their scope with `stats`
  (recipients, replied) and the confidential `aiInstructions`.
- `GET /api/announcements/audience`: the composer's picker with counts; TAs get
  their institute and its people only.
- `PATCH /api/announcements/:id` `{ archived?, pinUntil? }` and
  `DELETE /api/announcements/:id` need `announcement.manage`: admins for any
  announcement, a TA only for one they published inside their institute.
  Withdrawing deletes delivery chats nobody replied in (and their workspaces)
  and keeps chats with a reply; the stored files are removed once no retained
  chat references them, as in v1.
- `PUT /api/announcements/:id` (multipart: `payload` is `AnnouncementEditSchema`,
  plus any new `files`) edits a published announcement, with the same
  `announcement.manage` rule: the title, text, deadline, AI instructions and
  files (`keepAttachmentIds` lists the ones to keep). Audience, reply mode and
  attendance settings stay as published, since changing them would mean
  re-delivering. One transaction updates the row (and `edited_at`), every
  delivery chat's title and opening message, and v1's per-chat attachment rows;
  replies already sent are untouched. A removed file is deleted from disk once
  nothing references it (a branched chat's copy keeps it). Recipients get a
  `thread` event, so an open chat refetches the new version, and the chat
  header and staff list show "edited". The composer at
  `/announcements/:id/edit` does this, opened from the announcement's menu.
- `GET /api/announcements/:id/replies`: per recipient, their messages, the
  first reply time, whether it came after the deadline, and for an attendance
  check their check-in.
- `GET /api/announcements/:id/attachments/:attachmentId`: the file, for
  recipients and staff in scope; anyone else gets 404.

Scope is decided in `policy/authorize.ts` with an `AnnouncementResource`
(`authorId`, `institutes`): `institutes` is the set the audience is confined
to, or null when it spans the course, and a TA's actions require it to be
exactly their own institute (v1's rule). Cross-institute lookups are 404, not
403.

## Not ported from v1

Email notification and deadline reminders (v2 has no mailer), the harvest of
replies into `records` and the "harvest instructions" field, the Codex
"decorate" compose assistant, idempotency keys on publish (the inline
confirmation replaces them; a retry after a lost response could publish twice
and would show as two announcements to withdraw).

## Tests

`apps/server/test/announcements.test.ts` covers delivery to every active
account, attachments and their authorization, payload and audience validation,
institute/group/people audiences, TA scoping for publishing, listing and
managing, editing (text, deadline and files in every chat, the replaced file removed, scope and validation), pin and archive computation, student restrictions, saved-for-staff
replies and the replies view, attendance checks (the refusal without a
location, the single check-in, the venue verdict, staff and group chats, the
visitor's address behind a proxy), legacy v1 rows, late accounts, withdrawal,
and the AI staging and instruction fragment. `test/policy.test.ts` has the
announcement actions. `apps/web/test/attendance.test.ts` covers reading the
browser's position, the fallback to a recent reading, and the CSV sheet.
