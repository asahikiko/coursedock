# Grading: bundles, scores and the grading API

Course staff grade outside the platform: they download a student's, an
institute's or everyone's submissions for an assignment as one `tar.gz`,
grade it by hand or with an AI agent, and upload the scores. The upload comes
through the same API, which a **personal API key** opens so an agent can do
the whole round trip. Grades stay with staff until a staff member presses
**Release grades** for an institute or for everyone (see "Releasing grades");
then each student sees their own score and feedback in their assignment card
and on the **Grades** page, where they can download it as JSON and, until a
deadline staff set, send one **regrade request** (see "Regrade requests").
Questions may be marked **bonus**: their points count toward a score but not
toward the assignment's maximum.

| Piece | Where |
| --- | --- |
| Personal keys (`api_keys`) | `apps/server/src/db/api-keys.ts` |
| Scores (`assignment_scores`) | `apps/server/src/grading/repo.ts` |
| The gate: session or key, staff only | `apps/server/src/auth/middleware.ts` (`requireGradingAccess`) |
| Routes under `/api/grading` | `apps/server/src/grading/routes.ts` |
| The bundle's contents | `apps/server/src/grading/bundle.ts` |
| The tar writer | `apps/server/src/grading/tar.ts` |
| The agent's instructions (served, and in every bundle) | `apps/server/src/grading/instructions.ts` |
| Settings → Grading API (keys, instructions) | `apps/web/src/settings/GradingApiSection.tsx` |
| Download buttons and the Score column | `apps/web/src/assignments/StaffAssignmentsPage.tsx` |
| DTOs (`ApiKey`, `ScoreUploadSchema`, `AssignmentScore`, the recipient's `score`) | `packages/contracts/src/api.ts` |
| Releases (`assignment_grade_releases`) and the student's view of a grade | `apps/server/src/grading/repo.ts`, `releasedGrade` in `apps/server/src/assignments/service.ts` |
| Release and withdraw routes | `apps/server/src/assignments/routes.ts` (`/manage/:id/grades/release`, `/withdraw`) |
| The Grades panel (staff) and the grade in the assignment card (student) | `apps/web/src/assignments/StaffAssignmentsPage.tsx`, `AssignmentCard.tsx` |
| The student's Grades page: grade, JSON download, regrade request | `apps/web/src/assignments/GradesPage.tsx`, `GradeView.tsx` |
| Regrade windows and requests | `apps/server/src/grading/repo.ts`, `regradeState`/`regradeRows` in `apps/server/src/assignments/service.ts`, routes in `assignments/routes.ts` |
| The procedure for a grader | `skills/grade-assignments` |

## Who may do what

`policy/authorize.ts` gains two actions, both for admins and institute TAs:
`assignment.grade` (upload scores) and `api_key.manage` (hold keys). Scope is
the same per-row rule as reviewing: every list of students goes through
`recipientRows`, so a course admin sees every institute and an institute TA
sees only their institute's students. A student outside a TA's scope does not
exist for the API (404, never 403), an assignment with none of their students
is a 404, and drafts are invisible to everyone.

## Personal API keys

A key is made in **Settings → Grading API** by a signed-in staff member, with
a label, and shown once; the table keeps a sha256 (as `auth_tokens` does) and
the first twelve characters for telling keys apart. Keys start with `d8014_`.
A person may hold ten live keys; revoking one is immediate.

A request carries `Authorization: Bearer <key>`. The key acts as its owner
with the rank the owner holds at that moment: demoting the owner to student
makes every key answer 403, disabling the account makes them answer 401. Keys
open only `/api/grading/*` (everything but the key management), which needs a
session: a key cannot mint, list or revoke keys. A bad or revoked key is
refused even when a valid cookie rides along, so a script never silently falls
back to somebody's browser session.

## The API

Every route below accepts a session cookie or a key.

| Route | Answers |
| --- | --- |
| `GET /api/grading/me` | Who the key acts as, and `via: api_key` or `session`. |
| `GET /api/grading/instructions` | The agent's procedure as Markdown, with this server's origin filled in. |
| `GET /api/grading/assignments` | Non-draft assignments the caller may grade, with questions (id, title, points) and counts (`recipients`, `submitted`, `onTime`, `late`, `missing`, `scored`). |
| `GET /api/grading/assignments/:id` | The same, plus the students in scope with their latest submission and score. |
| `GET /api/grading/assignments/:id/download` | The bundle (`application/gzip`, streamed). Query: `institute=<code>` (admins; a TA may name only their own), `user=<id>` or `email=<address>` (one student). |
| `GET /api/grading/assignments/:id/scores` | The recorded scores for the students in scope (same filters). |
| `PUT` or `POST /api/grading/assignments/:id/scores` | Records scores. All or nothing. |
| `GET/POST /api/grading/keys`, `DELETE /api/grading/keys/:id` | Key management, session only. |

## The bundle

One folder, `assignment-<id>-<title>/`:

```
README.md              the instructions (the same text the API serves)
assignment.json        brief, questions with points, deadlines, policy; the audience for admins
assignment.md          the brief as students read it
manifest.json          every student in scope, submitted or not, and every file skipped
scores.template.json   one entry per student in scope, to fill in and upload
students/<email>/
  submission.json      receipt, version, on time or late, note, the repository commit to grade (with htmlUrl and cloneUrl), the artifacts and where they landed, any recorded score
  transcript.md        the assignment chat frozen at submission (root chat, then branches); also transcript.json
  uploads/             the report attached in the submit dialog, and v1-era chat attachments
  workspace/           only on a version made before October 2026: the working tree captured then
```

The code is not in the bundle. Each `submission.json` names the commit to grade
under `repository` (`fullName`, `commitSha`, `branch`, `htmlUrl`, `cloneUrl`;
the URLs are null once the repository row is gone), and the grader clones that
commit with their own GitHub account. The server makes that account a read-only
collaborator on the repositories in the grader's scope, an institute's students'
for its TAs and everyone's for admins, once the account is linked and its
organisation membership is active in Settings → Connectors (`docs/connectors.md`,
"Staff read access"). Versions made before October 2026 carry the working tree
captured at the time under `workspace/` instead (`docs/assignments.md`,
"Submission").

Only students with an active submission get a `students/` folder; the others
are in the manifest with `submitted: false`, and in the template with
`submissionId: null`, so a grader may still record a zero. A file whose bytes
are no longer on the server (v1's, or removed) is listed in `manifest.skipped`
and the artifact's `path` in `submission.json` is null; the bundle is never
refused for it.

Names are made safe segment by segment (letters, digits, `.`, `_`, `-`, `@`;
never `.` or `..`), so nothing in a student's working tree can write outside
the folder when unpacked. Two artifacts landing on the same name get `-2`,
`-3`. Names over 100 bytes carry a pax `path` record; GNU tar and bsdtar read
them.

The archive is generated lazily and streamed through gzip, so a course-wide
bundle never sits in memory. Cancelling a download stops the tar reader. If
reading an entry fails mid-stream, the download aborts. Discard the partial
archive and retry after checking that the report is readable.
There is no `Content-Length`; browsers and curl
handle that. The file name is `assignment-<id>-<title>.tar.gz`, with
`-<institute>` or `-<email>` when narrowed.

## Scores

```json
{ "scores": [
  { "email": "s@example.edu", "submissionId": 12, "score": "8.5", "feedback": "…",
    "questions": [ { "questionId": "question_…", "score": "6", "feedback": "" }, { "questionId": "question_…", "score": "2.5" } ] }
] }
```

- A student is named by `email` or `userId` and must be a recipient the
  caller may see.
- `score` is the total; with per-question scores it may be omitted (the sum
  is used) or given (it must equal the sum). Points take up to three decimals
  (v1's milli-points); each question's score is capped at its points and the
  total at the assignment's maximum plus its bonus points, except that an
  assignment with no points (no questions) accepts any non-negative total.
- `submissionId`, when given, must still be the student's active submission;
  a stale one answers `409 submission_superseded` naming the new receipt. The
  template fills it in for exactly this reason. When absent, the active
  submission (or null) is recorded with the score anyway.
- `feedback` (per student and per question) is free text, at most 20,000
  characters. Staff see it at once; the student sees it once their grades
  are released, so write it to them.

Every problem in the upload is reported at once, as `problems: [{ index,
student, code, message }]` with `400 invalid_scores` (or the 409 above), and
nothing is saved. A clean upload writes every entry in one transaction and
answers `{ saved, scores }`. Uploading again for a student replaces the row and
increments `revision`; `graded_by` and `api_key_id` say who and through which
key. The staff page's recipients table shows the score and, in its tooltip,
who recorded it and when; a score recorded against an earlier version than the
student's current one is shown in the warning colour.

## Bonus questions

A question saved with `bonus: true` (the editor's **Bonus** checkbox) is extra
credit. `assignments.max_points_milli` keeps v1's meaning, the regular
maximum, and is the sum of the non-bonus questions; `bonusPoints` (on the
staff, student and grading-API views, in `assignment.json` and in
`scores.template.json`) is the sum of the bonus ones. A question's score is
capped at its own points as usual; a total may exceed the maximum by at most
the bonus points. Students see "110 points + 10 bonus" in the brief and a
bonus badge on the question. Marking a question bonus on a published
assignment changes the maximum for uploads from then on; scores already
recorded are not rechecked.

## Releasing grades

Uploading never shows a student anything. On the assignment's staff page the
**Grades** panel releases them: an admin chooses **Everyone** or one
institute, an institute TA releases for their own institute only
(`assignment.release_grades`, `policy/authorize.ts`). Each release is a row of
`assignment_grade_releases` keyed by assignment and institute code, `*` for the
whole course; a student is covered by `*` or by their institute's row, so a
student without an institute needs `*`. Several institutes can follow their
own timelines: releasing DEMO leaves NORTH's students seeing nothing.

- **Only once closed.** Release is refused (`409 still_open`) while the
  assignment is published, so nobody resubmits after seeing their grade.
  Closing is an admin action; a TA asks an admin to close first.
- **Live.** A release is a switch, not a snapshot: a score uploaded or
  corrected afterwards is what the student sees, and their card is told to
  refresh (an `assignment` event). The staff recipients table marks each
  score a student can see with an eye; the grading API's scores carry
  `released`.
- **Withdraw** deletes the row; the students stop seeing their grades. A TA
  withdraws their own institute's release only, never the course-wide one, and
  does not see other institutes' releases (only their own and `*`).
- **What the student sees** (`grade` on `GET /api/assignments/:id`): the total,
  the maximum and bonus, the overall feedback, and per question its score,
  maximum, bonus flag and feedback; nothing about who graded or through which
  key. A student with no score sees nothing even when released.

There is no notification email; the card shows the grade the next time the
student opens the chat (or at once, when it is open). A closed assignment's
chat moves to the sidebar's collapsed **Archived** list, so the sidebar also
links a **Grades** page that lists every released grade with a **Download
(JSON)** button: the title, total, maximum, bonus, overall feedback and, per
question, title, id, score, maximum and feedback, built in the browser from
the same `grade`.

## Regrade requests

Each release can carry a deadline for regrade requests
(`assignment_regrade_windows`, keyed like the release: institute code or `*`).
Whoever may release for that institute sets, moves or closes it from the
Grades panel (`PUT /api/assignments/manage/:id/grades/regrade-window`
`{ institute, dueAt | null }`; `409 not_released` without the release).
A student's deadline is the one on the release that covers them.

- **The student** (`regrade` on `GET /api/assignments/:id`: `dueAt`, `open`,
  `request`) writes one paragraph per assignment saying which part should be
  regraded and why (`PUT /api/assignments/:id/regrade { body }`, at most 5,000
  characters). Until the deadline they may rewrite it or withdraw it
  (`DELETE`). Only with a released score; `409 regrade_closed` once the
  deadline passed or staff handled it.
- **Staff** see the requests from their own students in a **Regrade requests**
  section on the assignment page (and an open count in the list and the
  Submissions box); the grading API lists them at
  `GET /api/grading/assignments/:id/regrades`, narrowed like the scores. A
  score is changed by uploading it again (the release is live); the request is
  then answered and marked handled
  (`PUT /api/assignments/manage/:id/regrades/:rid { response, resolved }`,
  `assignment.grade` and the student in scope). Handled locks it for the
  student, who sees the reply under their grade; **Reopen** unlocks it.
- One row per student and assignment in `assignment_regrade_requests`; the
  student's card refreshes when staff answer or the deadline changes.

## Schema

Five v2 tables, all additive (`db/schema.ts`): `api_keys`,
`assignment_scores` (one row per assignment and student; `submission_id` is
`ON DELETE SET NULL`), `assignment_grade_releases` (one row per assignment
and institute code or `*`), `assignment_regrade_windows` (the regrade deadline
per release) and `assignment_regrade_requests` (one per student and
assignment), plus the defaulted column
`assignment_questions.is_bonus`. v1's `grades` tables are not used: their rows
are built from rubric criteria v2 never had, and v1 no longer runs; v1 ignores
the new column and keeps reading `max_points_milli` as the regular maximum.

## What stays out

Rubric criteria and the grading assistant stay out; the agent a TA runs on
their own machine is the assistant. There is no release or regrade email,
and a regrade request is one paragraph per assignment, not a thread.

## Failure modes

| Symptom | Cause |
| --- | --- |
| `401 invalid_api_key` | Wrong or revoked key; make a new one in Settings. Checked before any cookie. |
| `403 forbidden` on `/api/grading/*` | The key's owner is not staff any more. |
| `404` for a student or institute the caller knows exists | Outside the caller's scope (another institute), as everywhere in v2. |
| `409 submission_superseded` | The student resubmitted since the bundle was made; download their entry again (`email=`) and grade that. |
| A file missing from `students/<email>/` | Listed in `manifest.skipped`; the bytes are not on this server. |
| No code in a student's folder | Expected: clone the commit named in `submission.json`. Only versions made before October 2026 have a `workspace/`. |
| `git clone` of a student's repository is refused | The grader's GitHub account is not linked in Settings → Connectors, its organisation membership is not active, or the grant has not reached that repository yet: press **Check membership** there. A student outside the grader's institute is outside their scope. An admin can run `tools/sync-github-access.ts --user <email>` to see and settle the grants. |
| `409 still_open` on release | The assignment still takes submissions; an admin closes it first. |
| `403` releasing for an institute | An institute TA releases for their own institute only; `*` is admins'. |
| `409 not_released` setting a regrade deadline | Release the grades to that institute (or `*`) first. |
| A student cannot send a regrade request | No deadline on the release covering them, the deadline passed, or staff already handled it (Reopen). |
| A student sees no grade after release | They have no score, or the release covers another institute (check the eye in the recipients table). |
| A truncated download | The stream is chunked; a proxy that buffers whole bodies (the tunnel does) may time out on a very large course bundle. Narrow by institute. |

## Tests

`apps/server/test/grading.test.ts`: key lifecycle and the gate (session, key,
bad key beside a cookie, demotion, disabling); the tar writer against the
system `tar` (long names included); the bundle's files, manifest and template
for an admin; narrowing by institute, id and email; TA scoping through a key;
a missing file; the score upload's problems, a clean upload, revisions, a
session upload, scope of the listing, and the stale-submission refusal;
bonus questions (the ceiling, the bundle and template); grade release (refused
while open, TA scoping, per-institute visibility, live corrections and the
refresh event, withdrawal, the course-wide release for students without an
institute); regrade requests (deadline per release and its scope, one editable
request, staff scope through the page and the API, handling, reopening,
withdrawal, the deadline passing). `test/policy.test.ts` covers the three actions.
