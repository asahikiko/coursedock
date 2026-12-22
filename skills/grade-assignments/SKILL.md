---
name: grade-assignments
description: Grade a CourseDock assignment with an AI agent: make a personal API key, download the submissions of one assignment (per student, per institute, or everyone in your scope) as a tar.gz with each student's report, transcript and the commit to grade, clone that commit, grade, and upload the scores through the grading API. Use when an assignment has closed and its submissions need marks, when a TA asks how to let Claude Code or Codex grade for them, or when scores need correcting.
---

# Grade assignments with an agent

Grading happens on your own machine: the platform hands out a bundle per
assignment and takes the scores back. A personal API key lets an agent
(Claude Code, Codex, or any tool with a shell) do both. The key acts as you:
a course admin grades every institute, an institute TA their own students.
Students see nothing until a staff member releases grades on the assignment page (step 7; `docs/grading.md`).

## 1. Make a key (once)

Sign in, open **Settings → Grading API**, give the key a label (the machine or
agent that will hold it), press **New key** and copy it: it is shown once.
Hand it to the agent as an environment variable, never in a prompt:

```bash
export COURSEDOCK_API_KEY=d8014_…
```

**Copy instructions** on the same page copies the procedure the agent follows
(it is also served at `GET /api/grading/instructions` and lands in every
bundle as `README.md`). Paste it to the agent with the assignment's id.

Revoke the key on the same page when the machine is retired or the key may
have leaked. You may hold ten.

## 2. Find the assignment

```bash
curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" https://course.example.org/api/grading/assignments
```

Each entry has `id`, `title`, `state`, `dueAt`, `maxPoints`, the questions
with their points, and counts (`submitted`, `missing`, `scored`). Close the
assignment first (Assignments page → **Close**) if late work should stop
arriving while you grade; a student who resubmits after you downloaded is
refused at upload and you download their new version.

## 3. Download

```bash
curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" -o a3.tar.gz "https://course.example.org/api/grading/assignments/3/download"
mkdir -p grading && tar -xzf a3.tar.gz -C grading
```

Narrow with `?institute=demo` (admins), `?user=<id>` or `?email=<address>`.
The same bundles are behind the **Download** buttons on the assignment's
page (all, one institute, or one student's row).

Inside `assignment-3-<title>/`: `assignment.md` (the brief),
`scores.template.json` (one entry per student, submission id filled in), and
`students/<email>/` with `transcript.md`, `uploads/` (the report) and
`submission.json`, which names the optional commit to grade under `repository`.
When `repository` is null, grade the report and transcript without cloning code.
`manifest.json` lists who did not submit and any file that was not on the
server.

The code is not in the bundle: clone each student's repository with your own
GitHub access and check out exactly the named commit, never the branch head.

```bash
jq -r '.repository | "\(.cloneUrl) \(.commitSha)"' grading/assignment-3-*/students/s@example.edu/submission.json
git clone <cloneUrl> grading/s@example.edu/code && git -C grading/s@example.edu/code checkout <commitSha>
```

Your access comes from the platform: once your GitHub account is linked in
**Settings → Connectors** and the organisation membership is active, the server
makes it a read-only collaborator on the repositories you grade (your
institute's students for a TA, everyone's for an admin). A refused clone means
the account is not linked, the membership is not active yet, or the grant has
not reached that repository: open Settings → Connectors and press **Check
membership**, which adds whatever is missing. A student outside your institute
is outside your scope. Versions made before October 2026 carry the working tree
captured at the time under `workspace/` instead.

## 4. Grade

Score each question against its points; the total may not exceed the
assignment's `maxPoints` plus its `bonusPoints` (questions with `"bonus": true`
are extra credit). Write feedback to the student: they read it once grades are
released. Fill `scores.template.json` and save it as `scores.json`:

```json
{ "scores": [ { "email": "s@example.edu", "submissionId": 12, "feedback": "…",
  "questions": [ { "questionId": "question_a", "score": "6" }, { "questionId": "question_b", "score": "2.5", "feedback": "No plot." } ] } ] }
```

`score` may be given instead of, or as well as, the questions (then it must
equal their sum). A student who did not submit may get a zero with
`submissionId: null`.

## 5. Upload

```bash
curl -sS -X PUT -H "Authorization: Bearer $COURSEDOCK_API_KEY" -H "Content-Type: application/json" \
  --data @grading/assignment-3-*/scores.json "https://course.example.org/api/grading/assignments/3/scores"
```

`200 { saved, scores }` records everything; `400 invalid_scores` lists every
problem (unknown student or question, a score over its maximum, a total that
does not match) and saves nothing; `409 submission_superseded` names the
student who resubmitted. Uploading again replaces a student's score.

## 6. Check

```bash
curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" https://course.example.org/api/grading/assignments/3/scores
```

The Assignments page shows the same: a **Scored** count in the list, a
**Score** column per student with who recorded it and when in the tooltip.

## 7. Release to students

Nothing reaches a student until you release. An admin closes the assignment
first; then, on the assignment's page, the **Grades** panel releases to one
institute (a TA: their own) or, for admins, to everyone. Each student then sees
their own score, per-question points and feedback in their assignment card. A
release is live: a later upload or correction shows at once. **Withdraw** takes
it back. Students also find every released grade on their **Grades** page,
with a JSON download.

## 8. Regrade requests

Under each release in the **Grades** panel, **Open regrades** sets the deadline
(a TA: their own institute). Until then each student may send one paragraph
saying which part to regrade. Read them in the assignment's **Regrade
requests** section, or with the API:

```bash
curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" https://course.example.org/api/grading/assignments/3/regrades
```

To change a score, upload the corrected entry again (step 5); the student sees
it at once. Then write a reply in the section and press **Mark handled**,
which locks the request; **Reopen** lets the student edit it again.

## Failure modes

| Symptom | Cause |
| --- | --- |
| `401 invalid_api_key` | Wrong or revoked key. Make a new one; the old one is dead. |
| `403 Course staff only` | The key's owner lost the TA or admin rank. |
| `404 Student not found` for someone you know | Outside your institute, as everywhere in v2. |
| Empty `students/` | Nobody in your scope has submitted; `manifest.json` says who is missing. |
| No code in a student's folder | Expected: clone the commit named in `submission.json`. |
| `git clone` is refused | Link GitHub in Settings → Connectors, make sure the membership is active, press **Check membership**; the student may be outside your institute. |
| `409 still_open` when releasing | The assignment is still open; an admin closes it first. |
| `409 not_released` opening regrades | Release that institute's grades first. |
| The download stops part way | A very large course-wide bundle behind the tunnel; download per institute. |
