# Assignments: release and submission

v1's assignment subsystem, rebuilt for v2 on the same `tabot.db` rows. Course
admins write and release assignments; every recipient gets an **assignment
chat**; students hand in from a card above that chat (the commit to grade in
their course repository, one report file, and the chat's transcript) and get
an immutable, receipted version. Grading happens outside the platform: staff download the
submissions as a bundle and upload scores, by hand or through an agent holding
a personal API key, release grades to students per institute, and answer regrade requests
(`docs/grading.md`). v1's rubric criteria and grading assistant were v1's and
are unavailable.

| Piece | Where |
| --- | --- |
| Deadline arithmetic (ported from v1 `assignment-utils.js`) | `apps/server/src/assignments/timing.ts` |
| Rows: assignments, questions, extensions, submissions, snapshots, artifacts | `apps/server/src/assignments/repo.ts` |
| Release sweep, student standing, the submission snapshot, staff scoping | `apps/server/src/assignments/service.ts` |
| Opening message and the model's instructions block | `apps/server/src/assignments/instructions.ts` |
| Routes under `/api/assignments` | `apps/server/src/assignments/routes.ts` |
| Student card and submit dialog | `apps/web/src/assignments/AssignmentCard.tsx` |
| Staff page (`/staff/assignments`) | `apps/web/src/assignments/StaffAssignmentsPage.tsx` |
| DTOs and the input schema | `packages/contracts/src/api.ts` (`AssignmentInputSchema`, `StudentAssignment`, `Submission`, `StaffAssignment`, …) |

## Lifecycle

`assignments.state` is v1's column with v1's values. v2 moves an assignment
through **draft → published → closed → archived**; `grading` and `released` are
v1's grading states and are shown as such (still open for submission, as v1
left them).

- **Draft**: editable in full, invisible to students and institute TAs, can be
  deleted.
- **Release** (`POST /manage/:id/publish`) sets `published`. If the release
  time has passed, delivery runs immediately; otherwise the sweep delivers it
  when the time comes. Publishing refuses an audience nobody matches yet.
- **Close** stops submissions for everyone; extensions no longer help.
- **Archive** hides the assignment from every student's Assignments section
  (the chat moves to their archived list) and freezes editing.

Editing after release: the release time is frozen (it is history); title,
instructions, guidance, questions, deadlines, policy and audience may still
change and bump `definition_version`. Enlarging the audience delivers to the
new members on the next sweep.

## Delivery: the chat is the record

v1 delivered an assignment through an announcement and recorded each recipient
in `announcement_deliveries`. v2's announcements (`docs/announcements.md`) are
a separate feature and leave assignment-linked announcements alone: they are
excluded from the Announcements page and from the backfill of late accounts.
The record of delivery in v2 is the chat itself: a row in `chats` with `assignment_id` set,
owned by the recipient, no parent, opened with one assistant-role message that
carries the title, instructions and questions (the shape v1 seeded). The
student's chat for an assignment is the lowest-id such root chat, which is also
what v1's delivered chat looks like, so both kinds are found by the same query
(`threads.assignmentChatFor`).

`deliverDueAssignments` runs at boot and every 30 s over every `published`
assignment whose `release_at` has passed, and creates a chat for each recipient
without one. Because the audience is resolved on every sweep, a student who
registers after release (or an institute added to the audience later) is
picked up automatically; nothing is ever re-delivered.

Audiences (`audience_json`): `everyone` (every active account, staff included,
as v1 did), `users` (a list of emails; unknown ones are simply not there yet),
and v2's `institutes` (codes from `config/institutes.yaml`, matched against
`users.affiliation`). v1's admin page will not know how to edit an
`institutes` audience.

Chats delivered this way are private one-owner chats and appear in the
ordinary thread list (`threads.ts` now includes chats with an assignment id).
A chat v1 released carries both an assignment id and the announcement it came
through; wherever the two meet (the thread summary, the chat page's header,
the turn runner's instructions, the announcement-only reply mode and the
student restrictions on announcement chats) the assignment wins, and v1's
`**title**` / deadline line in the opening message is trimmed as for any
legacy announcement. An assignment chat can be renamed, pinned and archived
but not deleted (`409 assignment_chat`), since submissions reference it.

## The student's view

`GET /api/assignments/:id` answers only through the caller's own chat for it:
anyone else, and any draft, gets 404. The response is the assignment plus the
student's **standing** (`service.ts` `standingFor`):

- `effectiveDueAt` / `effectiveLateDueAt`: the deadlines plus this student's
  extension (`assignment_extensions`).
- `submissionStatus`: `not_submitted`, `submitted_on_time`, `submitted_late`,
  from the active (non-superseded) submission.
- `closed` and `closedReason`: no further submission is possible, because the
  deadline passed with no late work, the late cutoff passed, staff closed it,
  or it was archived.
- `canSubmit`: not closed, resubmission allowed or nothing submitted yet, and
  the chat is not answering.
- `autoArchived`: archived by staff, or closed **and** submitted.

Every thread summary carries a subset of this as `assignment`, and the
summary's `archived` flag is the student's own flag OR `autoArchived`. The
sidebar puts assignment chats in an **Assignments** section above everything
else, soonest deadline first, with a badge (due date, "Done", "Late",
"Closed"). The section folds from its header like the others (see
[announcements.md](announcements.md), "Pinned, archived, and the sidebar"); once an assignment is closed and handed in the chat drops into the
archived list by itself, and comes back if an extension reopens it. A student
who never submitted keeps seeing it, marked closed.

The chat page shows the **assignment card** at the top of the chat: title,
badge, the student's deadlines and policy, the instructions and questions, the
latest receipt, a submission history, and **Submit current work**. It is the
thread's header, like the announcement card, so it scrolls with the messages
while the sidebar, top bar and composer stay put; a long brief never pushes the
composer off screen. The card reloads when the thread summary changes (chats
event) or an `assignment` event arrives.

The model sees the assignment too: `turn-runner.ts` appends
`assignmentInstructions` (the student-facing brief, the questions, and the
confidential `ai_instructions` with an instruction never to reveal them, plus
what a submission consists of and that files in the working directory are not
handed in unless committed and pushed) to the course instructions for every
turn in an assignment chat.

## Submission

A submission includes a transcript and report, with an optional code reference:
the **transcript** of the assignment chat (database rows), the optional **commit** the
student names in their course repository (a reference, no bytes), and one
**report** file. The working tree is not captured: before October 2026 every
version copied the chat's workspace or repository checkout (up to 200 MB a
version), which made the submissions directory and the grading bundles far
larger than the work itself. The commit is the code now, and the grader fetches
it from GitHub (`docs/grading.md`). Versions made before that still carry their
`repository_file` artifacts and are read, listed, downloaded and bundled as
before.

`POST /api/assignments/:id/submissions` is multipart: `repositoryName` (as
`name` or `owner/name`) and `commitSha` (the full 40 characters), optional as a pair (omit both for report-only submissions); one `report` file, required, of any format, at most 20 MiB (or v1's
`submission_preprocessing_settings` ceiling when that table exists); and an
optional `note` (≤ 2,000 characters). Missing or malformed fields are refused
before anything is staged (`invalid_repository`,
`invalid_commit`, `report_required`, `one_report`, `report_empty`,
`file_too_large` as 413). It refuses while the chat is answering.

One call creates one immutable version, as v1 did, staged first and committed
in one transaction (`service.ts` `submit`):

1. **Transcript**: the root chat and its branches (v1 child sessions or v2
   branch chats, `docs/branches.md`), every undeleted
   complete message, into `submission_snapshot_chats` and
   `submission_snapshot_messages` with v1's `author_type` rules (the opening
   message counts as staff). v1-era message attachments travel along as
   `attachment` artifacts with their `source_attachment_id`.
2. **Report**: an `attachment` artifact without a source id, stored as it came
   under `attachments/`; the content type comes from the extension for the
   usual kinds and is `application/octet-stream` otherwise, and downloads are
   always served as an attachment, so an HTML report is never rendered in the
   browser.
3. **Commit (optional)**: the submission row records the repository and commit
   (`repository_capture_mode = 'reference'`) and a `repository_commit`
   artifact names it, exactly as v1 did. The name is resolved only through the
   repositories assigned to the student's account, never through a URL
   (`403 repository_not_assigned`), and the commit is checked on GitHub through
   the connector's `verifyCommit`: a commit GitHub does not know is refused
   (`400 commit_not_found`); if GitHub cannot be asked the reference is
   recorded with a warning in the manifest, as v1 did. A chat bound to a
   repository pre-fills the dialog with its last pushed commit and, when that
   repository is the one named, the row also records the chat's branch; the
   binding is never a fallback. Omitting both fields records no repository or commit artifact.
4. **Timing** is decided at commit time with `submissionTiming` (on time, late,
   or refused), the version number follows the previous active one, which is
   marked superseded, and a fingerprint check refuses if the chat changed while
   the version was being prepared (`409 submission_source_changed`).

Files live under `data/assignment-submissions/assignment-<id>/student-<uid>/
version-<n>-<uuid>/` (v1's layout): `attachments/` and a `v2-manifest.json`
for operators. `submission_manifest_path` and `preprocessing_status` are left
null: v1's preprocessing (derived previews, ZIP inspection) did not run, and v1
shows such rows as `legacy_unprocessed`, which is the truth.

Receipts are v1's `A<assignment>-S<submission>-V<version>`. `GET
/:id/submissions` lists the caller's versions with their artifacts and download
URLs; `GET /:id/submissions/:sid` adds the frozen transcript. Artifact
downloads (`/:id/submissions/:sid/artifacts/:aid`) are served to the owner and
to staff who may review that student; a file no longer on disk (v1's, or
removed) is a 404 while the row keeps its name, size and hash.

## Staff

`GET /api/assignments/manage` and `GET /manage/:id` need `assignment.review`
(admins and institute TAs). Recipients are the delivered **students** (staff
who received the chat are not listed), filtered per row with `student.read`:
an institute TA sees their institute's students only, gets no audience or
confidential guidance, and an assignment with none of their students is a 404.
Everything that changes an assignment (`POST /manage`, `PUT`, `DELETE`,
`publish`, `close`, `archive`, extensions) needs `assignment.manage`, admins
only.

Extensions: `PUT /manage/:id/extensions/:userId { extensionMillis }` (0
removes); they shift both deadlines for that student and immediately reopen an
auto-archived chat. The staff page edits them in hours.

Each recipient row also carries the student's recorded `score` (points, who
recorded it, when, and against which submission), and the counts include
`scored`. The staff page's Recipients section downloads the grading bundle
(everyone in scope, one institute for admins, or one student's row) and links
to Settings for the grading API; all of that is `docs/grading.md`.

The staff page lists assignments with state and counts, has the editor
(Markdown brief, confidential guidance, optional questions with points, each
markable as bonus (`docs/grading.md`), timing
and policy, audience; the brief and question prompts render through the chat
renderer, whose maths rules are in `course-pages.md`), the detail view with the recipients table (status,
version, extension, files), and a submission viewer with the artifacts and the
frozen transcript. The editor's **Preview** button renders the unsaved form as
the student's assignment card — title, deadline and policy line, then the
brief — so staff can check the Markdown and maths before releasing. Card,
detail view and preview all draw the brief from one component
(`web/src/assignments/AssignmentBrief.tsx`); the confidential guidance and the
audience are not part of it, so a preview cannot leak them. Native `confirm()` guards release, close, archive and
delete, as elsewhere in the app.

## What v1 sees

Both apps read the same tables. v1 shows v2's submissions in its
grading queue (transcript, artifacts, `legacy_unprocessed`); scores v2 records
live in its own `assignment_scores` table, which v1 does not read. v1 does not list an assignment that v2 released,
because its student list joins `announcement_deliveries`; it does list v2's
chats as ordinary chats. v1 cannot re-publish a v2 assignment (no rubric
criteria) or edit an `institutes` audience.

Schema: `db/schema.ts` creates every assignment table verbatim plus v1's added
columns on `assignment_submissions`; `assignments.announcement_id` references
the `announcements` table the announcements port already creates (SQLite
refuses a row in `assignments` while that parent table is missing and foreign
keys are on). The grading tables are not created; v1 creates them on its first
start.

## Failure modes

- Delivery fails for one recipient: that chat is rolled back, the others are
  kept, the error is logged, and the next sweep retries. **Retry delivery** on
  the staff page does the same on demand.
- A staged submission that fails validation, loses the race with a deadline,
  or hits a database error is removed from `data/assignment-submission-staging`;
  nothing half-written reaches `assignment-submissions`.
- A student without a course repository cannot submit: the dialog says so and
  points to Settings, where they create one (`docs/connectors.md`).
- GitHub cannot be asked about the commit: the version is recorded with a
  warning in its manifest, so a mistyped SHA surfaces at grading rather than
  blocking the student at the deadline.
- Deleting a question that already has grades in v1 fails the edit with
  `409 question_in_use`.

## Tests

`apps/server/test/assignments.test.ts`: deadline arithmetic; create and
validate; release to institutes, everyone and named students; the opening
message; the sidebar summary; the sweep and late joiners; lifecycle and edit
rules; the version (transcript, named commit and report, nothing from the
working tree, the binding's pre-fill and branch, the connector check, other
people's repositories and half-filled fields); the report's rules (required,
exactly one, any format, the size cap); resubmission, deadline, late,
extension and auto-archive rules; refusing while a turn runs; TA scoping of
recipients and downloads; and v1 rows (announcement-delivered chat, legacy
submission) read, listed and superseded by v2. `test/policy.test.ts` covers
the two new actions.
