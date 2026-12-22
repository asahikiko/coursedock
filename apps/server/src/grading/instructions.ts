/**
 * The instructions a staff member hands to their grading agent, served at
 * GET /api/grading/instructions and copied from Settings → Grading API. One
 * text for both, so the agent and the person read the same procedure. Keep it
 * in step with docs/grading.md and skills/grade-assignments.
 */
export function gradingInstructions(baseUrl: string, opts: { assignmentId?: number | null } = {}): string {
  const id = opts.assignmentId ?? 3;
  const example = opts.assignmentId ? `assignment ${id}` : `assignment ${id} (an example id; take the real one from step 2)`;
  return `# Grading CourseDock assignments through the API

Base URL: ${baseUrl}
Every request carries the personal API key of the staff member you work for:

    Authorization: Bearer $COURSEDOCK_API_KEY

The key is in the environment variable COURSEDOCK_API_KEY. Never print it, write
it to a file, commit it, or send it anywhere but ${baseUrl}. If it is missing,
stop and ask for it (it is made in Settings → Grading API).

The key acts as its owner: a course admin sees every institute, an institute TA
only their own students. A student you cannot see does not exist for the API.

## 1. Check the key

    curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" ${baseUrl}/api/grading/me

Answers { "me": { "email", "role", "institute" }, "via": "api_key" }. A 401
means the key is wrong or revoked; a 403 means its owner is not course staff.

## 2. List the assignments you may grade

    curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" ${baseUrl}/api/grading/assignments

Each entry has id, title, state, dueAt, maxPoints, bonusPoints, questions (id,
title, maxPoints, bonus) and counts (recipients, submitted, scored).
A question with "bonus": true is extra credit: its points count toward the
student's total but not toward maxPoints. Details of one:
GET /api/grading/assignments/<id> lists the students in your scope with their
latest submission and score.

## 3. Download the submissions of ${example}

    curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" -o assignment-${id}.tar.gz \\
      "${baseUrl}/api/grading/assignments/${id}/download"
    mkdir -p grading && tar -xzf assignment-${id}.tar.gz -C grading

Optional query parameters: institute=<code> (admins: one institute's students),
user=<id> or email=<address> (one student). The bundle unpacks to one folder:

    assignment-${id}-<title>/
      README.md               this text
      assignment.json         brief, questions with points, deadlines, policy
      assignment.md           the brief as students read it
      manifest.json           every student in scope, submitted or not, and every file skipped
      scores.template.json    one entry per student, ready to fill in
      students/<email>/
        submission.json       receipt, version, on time or late, note, and the repository commit to grade
        transcript.md         the assignment chat frozen at submission (also transcript.json)
        uploads/              the report the student attached when submitting
        workspace/            only on a version made before October 2026: the working tree captured then

Only students with a submission have a students/ folder; manifest.json names
the ones without. A student may submit again after you downloaded: their entry
in scores.template.json carries the submissionId you looked at, and the upload
refuses a stale one so you can download again.

The code is not in the bundle. submission.json names it under "repository":
fullName, commitSha, htmlUrl and cloneUrl. Clone the repository with the
GitHub access of the staff member you work for and check out exactly that
commit; grade the commit, never the branch head, since the student may have
pushed since:

    git clone <cloneUrl> grading/<email>/code && git -C grading/<email>/code checkout <commitSha>

A clone that is refused means the staff member has no access to that
repository in the course organization: stop and tell them. A commit that does
not exist in the repository is a missing submission, but a network or access
problem is not: ask rather than score zero.

## 4. Grade

Read the brief in assignment.md, then for each student the transcript, the
report in uploads/ and the code at the named commit. Score every question against its maxPoints; the
total must not exceed the assignment's maxPoints plus its bonusPoints. Points take up to three
decimals. Write your marks into scores.template.json (rename it scores.json):

    {
      "scores": [
        { "email": "student@example.edu", "submissionId": 12, "score": "8.5", "feedback": "Clear model, residual plot missing.",
          "questions": [ { "questionId": "question_…", "score": "6", "feedback": "" }, { "questionId": "question_…", "score": "2.5", "feedback": "No plot." } ] }
      ]
    }

Rules: name each student by email (or userId); leave "score" out to have it
summed from the questions, or give both (they must agree); "feedback" is free
text, at most 20,000 characters, that the student reads once staff release
the grades, so write it to them; a student who did not
submit may be scored too (leave submissionId null). Do not invent a student,
a question id or a score above its maximum: the whole upload is refused and
nothing is saved.

## 5. Upload the scores

    curl -sS -X PUT -H "Authorization: Bearer $COURSEDOCK_API_KEY" -H "Content-Type: application/json" \\
      --data @grading/assignment-${id}-*/scores.json "${baseUrl}/api/grading/assignments/${id}/scores"

200: { "saved": <n>, "scores": [...] }. Uploading again for the same student
replaces their score (the revision counts up). 400 { "problems": [...] }: each
problem names the entry and what is wrong; fix them all and upload again, as
nothing was saved. 409 submission_superseded: the student resubmitted; download
their new version (step 3 with email=...) and grade that.

## 6. Check what is recorded

    curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" ${baseUrl}/api/grading/assignments/${id}/scores

Report the result to the staff member: how many were saved, who was refused
and why, and anything in a submission that needs a human decision (suspected
plagiarism, a corrupt file, work outside the brief). Scores are visible to
course staff on the Assignments page. Students see their score and feedback
only after a staff member presses Release grades on that page; an upload never
releases anything, but a correction to an already released grade is visible
at once. Each score entry says whether it is released.

## 7. Regrade requests

After a release, staff may open regrade requests until a deadline. Each
student writes one paragraph naming the part they believe should be regraded:

    curl -sS -H "Authorization: Bearer $COURSEDOCK_API_KEY" ${baseUrl}/api/grading/assignments/${id}/regrades

Each entry has id, email, displayName, body (the student's text), status
(open or resolved) and response. To change a score, upload the corrected
entry as in step 5; the student sees it at once. Replying to the student and
marking the request resolved is done by the staff member on the Assignments
page, not through the API: report what you would change and why.
`;
}
