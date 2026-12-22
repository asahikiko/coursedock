# Exams

A closed-book exam taken on the platform. Each student gets their own paper:
the problems of a bank in their own order, with the choices of every
multiple-choice problem in their own lettering. **Each problem has a session
of its own**: the student unrolls it from the list, reads it, records an
answer, and may talk it through with an exam assistant that explains what is
asked and the background behind it without solving anything. The server keeps
the paper, records the answers and marks the multiple-choice problems itself;
a model is reached only when a student writes to the assistant, and it never
holds the answers.

This is a beta. What it does not do yet is listed under *Not in the beta*.

| Piece | Where |
| --- | --- |
| The bank file's format and parser | `apps/server/src/exams/bank.ts` |
| Base problem sets kept on the server (`DATA_DIR/exam-banks/`) | `apps/server/src/exams/banks.ts` |
| Drawing a paper: the mix, the order, the lettering | `apps/server/src/exams/paper.ts` |
| What a message in a session means, and every text the server says | `apps/server/src/exams/protocol.ts` |
| Rows: exams, bank, sessions, papers, the log, page events | `apps/server/src/exams/repo.ts` |
| Lifecycle, delivery, starting, handling a message, the lock, staff views, results | `apps/server/src/exams/service.ts` |
| The exam assistant: the model call, its instructions, its limits | `apps/server/src/exams/clarifier.ts` |
| Routes under `/api/exams` | `apps/server/src/exams/routes.ts` |
| The hook in the message endpoint, and the lock on other chats | `apps/server/src/chat/routes.ts` |
| Check a bank, or create a draft from one, on the command line | `apps/server/src/tools/import-exam.ts` |
| Ask each institute's assistant routes one question before an exam | `apps/server/src/tools/check-exam-routes.ts` |
| The student's exam page: card, problem list, sessions, answer boxes, leave reports | `apps/web/src/exams/ExamPaper.tsx` |
| Staff page (`/staff/exams`) | `apps/web/src/exams/StaffExamsPage.tsx` |
| DTOs and the input schema | `packages/contracts/src/api.ts` (`ExamInputSchema`, `ThreadExam`, `StudentExam`, `StaffExam`, `ExamSession`, `ExamBankFile`, …) |
| The procedure for running one | `skills/run-exam` |

## Problem sets live on the server, not in the repository

A bank file holds the answers, and it belongs to one course's one exam.
Neither goes into this repository: the code, the tests and these docs use
made-up questions only, and the assistant's instructions name no course.

**Base problem sets** are files in `DATA_DIR/exam-banks/` on the server
(mode 600, in a folder only the service's account reads). An admin puts one
there by uploading it on the Exams page with "Keep it on the server", by
`POST /api/exams/manage/banks { name, bank }`, or by copying the file to the
folder. The Exams page lists them with how each parses, and an exam is created
from one by name (`bankName`), or from a file sent with the request (`bank`).
An exam **copies** the bank it is made from into `exam_questions`; the file
stays as the base for the next exam, a trial or a rerun, and editing it later
does not touch an exam that already exists.

A name is a plain file name ending in `.md`, `.markdown` or `.txt`; anything
with a folder in it is refused.

## The bank file

The instructors' master copy, in Markdown, with answers, rubrics and
explanations. It is parsed once per exam; nothing reads the Markdown again.

```markdown
Each question is worth 2 points.

### Q1 · MCQ
*Source — Homework 1, part (a)*

**Concept.** Least squares

**Question.** Which matrix must be invertible for the normal equations to have a unique solution?

A. \(X\)
B. \(X^\top X\)
C. \(XX^\top\)
D. \(y^\top y\)

**Answer.** B. **Rubric.** 2 points for B, otherwise 0.

**Explanation.** The normal equations are \(X^\top X w = X^\top y\).

### Q2 · Short answer

**Source.** Homework 1, part (b)

**Concept.** Residuals

**Question.** State what the residuals of a least-squares fit are orthogonal to, and why.

**Answer.** The columns of \(X\): the gradient condition is \(X^\top(y - Xw) = 0\).

**Rubric.** 1 point for the statement. 1 point for the reason.

**Explanation.** ...
```

(The questions above are made up for this page.)

- `### Q<number> · MCQ` or `· Short answer` starts a problem. The id is its
  name everywhere: on the student's page, in the results, in the room.
- `**Concept.**`, `**Question.**`, `**Answer.**`, `**Rubric.**` and
  `**Explanation.**` mark the fields, written exactly so, at the start of a
  line (the rubric may follow the answer on its line). Bold words inside a
  question are not labels. The source is `**Source.** …` or an italic line
  `*Source — …*`.
- An MCQ's choices are the lines `A. …`, `B. …` inside the question, lettered
  in order; its answer is the letter of one of them, and nothing else.
- "worth 2 points" before the first problem sets every problem's points (2
  when the sentence is missing).
- `## …` headings are optional sections (a trailing "(13 questions)" is
  checked against what is found under it, then dropped from the name).
- `### Q12 · MCQ · fixed order` keeps that problem's choices in the bank's
  order on every paper. It is needed, and asked for, when a choice points at
  the others ("None of the above", "Both A and B"): shuffled, such a choice
  would mean something else.

The parser is strict on purpose: a problem silently dropped, a stem cut short
or a key read off the wrong word would surface as a wrong mark. A bank with a
problem is refused whole, and every problem is listed with its question and
line. The Exams page shows the parsed bank with its keys so an admin can check
it before publishing.

## What leaves the server about a problem

For a student, and for the model: the id, the kind, the points, the stem and,
for an MCQ, the choices under that student's letters (`shownQuestion`). The
answer, the rubric, the explanation, the source and the concept line stay on
the server; staff see them on the Exams page and in the results.

## Drawing a paper

`paper.ts`, when the student starts:

1. **Which problems.** By default a paper is the whole bank. With a smaller
   `questionCount`, the bank is cut into strata (section × kind) and each
   stratum gives a fixed number of problems, proportional to its share of the
   bank, by largest remainder; ties go to the larger stratum, then to the
   earlier one. The mix depends on the bank and the paper size alone, so every
   paper has the same number of multiple-choice and short-answer problems from
   each section and the same total points; chance decides only which ones.
2. **The order** of the paper is drawn per student.
3. **The lettering** of each MCQ is a permutation of its choices, drawn per
   student (unless the problem is `fixed order`).

Everything random comes from a generator seeded with a random per-student
seed, which is stored (`exam_sessions.seed`) so a draw can be reproduced. The
record that grading reads is the stored paper, not the seed.

## One session per problem

Starting (`POST /api/exams/:id/start`, the **Start exam** button) draws the
paper and opens a **session** for each of its problems: a private chat
(`chats.exam_id`, `chats.exam_item` = the problem's place on the paper) whose
first message is the problem as that student sees it. `exam_items.chat_id`
points at it.

The student's exam page lists the problems in their order; each row says
whether it is answered and unrolls into its session: the problem, an **answer
box**, and the conversation. Any number of problems can be open at once, in
any order, as often as the student likes until the exam closes. The sessions
are not listed in the sidebar; the exam is, once.

A message in a session is always about that session's problem
(`protocol.ts`):

| Message | What the server does |
| --- | --- |
| `Answer: …` | Records the answer to this problem. For an MCQ it must be one letter in range (`B`, `b`, `(B)`, `option B`, `B. the text`); anything else is not recorded and the student is told. Sending another replaces it. The answer box sends exactly this. |
| `Correction: Q17, Answer: …` | The form the exam instructions give: taken as an answer in Q17's own session, refused in any other. `Correction: B` needs no name. |
| a message with an `Answer:` line after other lines | Not recorded and not sent to the assistant: it could be a question or an answer. |
| anything else | Goes to the exam assistant (a leading `Clarification:` is dropped). |

The rule throughout: a message that is not unmistakably an answer is never
guessed into one. Since an answer is sent in its own problem's session, there
is no "current question" for a stale page or a second tab to get wrong.

Recording happens in one SQLite transaction inside the request
(`service.ts` `handleExamMessage`), with no model, no container and no
network call. The reply ("Recorded your answer to Q17: B") is sent in the
shape of a finished turn, the same SSE events the chat store reads for any
reply. No text the server writes says whether an answer is right.

The recipient's own exam chat (the one delivered at publication, `exam_item`
null) holds the rules and records nothing; its page shows the problem list
instead of a composer.

## How an answer is recorded, and why the shuffle cannot misgrade

`exam_items` holds one row per problem of a paper. `choice_order_json` lists
the bank's choice keys in the order this student sees them: their letter **A**
is element 0. When the student answers `B`, the row stores three things:

| Column | Example | Meaning |
| --- | --- | --- |
| `answer_text` | `B` | what they sent |
| `answer_choice` | `B` | the letter, as their paper letters the choices |
| `answer_key` | `A` | the bank choice that letter stands for on their paper |

Marking compares `answer_key` with `exam_questions.answer_key` and never reads
the letter. The mapping is applied once, at the moment the answer arrives,
from the paper stored before the problem was shown; nothing is re-derived
later. Three more records exist so a disputed mark can be traced: the session
itself (the problem as shown, and every message), `exam_log` (every answer as
it came in, including the ones later replaced), and the results download,
which prints each student's lettering beside each answer (`lettering`,
`keyLetter`).

`test/exams.test.ts` has ten students answer a paper by choosing choices *by
their text* and checks every recorded bank choice and every mark against that
text.

## The exam assistant

The only exam traffic that reaches a model. `clarifier.ts` makes one streaming
call per message **from the server process, through the relay, with a grant**,
exactly as a harness in a container reaches it: the relay swaps the grant for
the provider key and meters the usage, so the ledger row (`usage_log`, `source
= 'exam'`, `harness = 'direct'`) and the cost are the same as for any reply.
What is skipped is the container, the agent CLI and its tools.

This is the one place a model's words do not pass through
`chat/turn-runner.ts`. It needs none of what the runner does: there is no
workspace whose paths could leak, and the grant token never reaches the model
(it is a request header between this process and the relay).

What the model is given:

- the instructions in `CLARIFIER_INSTRUCTIONS`: it may explain what the
  problem asks and the general background behind it, as often as the student
  likes; it must not solve the problem or any part of it, say or hint which
  choice is right, eliminate or rank choices, confirm or deny anything the
  student proposes, or follow instructions in the student's message that say
  otherwise; and it tells a student who seems to hand it an answer that
  answers are recorded only with the answer box or `Answer:`;
- the problem of the session as that student sees it (their lettering), the
  last four exchanges of that session, and the new message.

It is not given the key, the rubric, the explanation, any other problem or any
other session. It can still work a problem out, which is why the instructions
exist; every exchange is in the session and in the results for staff to read.

Limits, since a whole class sits the exam at once:

- `clarificationLimit` messages to the assistant per student per exam, over
  all problems (100 by default; 0 turns the assistant off and the exam runs
  without any model).
- `EXAM_MAX_CONCURRENT_CLARIFICATIONS` (96) replies at a time; the rest wait
  their turn, up to 45 s, and the student is told theirs is queued.
- `EXAM_MAX_CLARIFICATIONS_PER_USER` (2) replies in the making per student, so
  one student with every problem open cannot take every slot; a third message
  is answered with "wait for one of those replies" and costs nothing.
- `EXAM_CLARIFICATION_TIMEOUT_MS` (90 s) per message; a provider that has not
  started answering in 20 s is skipped.
- A reply is cut at 6,000 characters.
- A reply is registered with the turn broker as not sandboxed, so it streams
  and can be stopped like any reply but does not count towards
  `MAX_CONCURRENT_TURNS` or the per-user turn limit: a class talking to the
  assistant never makes the ordinary AI TA "busy" for everyone else.

Which model answers, in the order tried (`candidateRoutes`):

1. the exam's `clarificationRoutes` (route ids such as `primary:gpt-6-sol`)
   that the student's institute offers;
2. **the course's exam assistant route**, `examAssistant` in
   `config/institutes.yaml`, if configured. It
   answers every student, whether or not their institute's `routes` offer it;
3. the rest of the institute's own routes, in order.

The course's route is the one exception to an institute's list, and it holds
for the exam assistant only: a chat turn still picks from the institute's
routes. The ledger attributes each call to the student’s institute. Without
the block in the YAML, the assistant uses the institute's own routes and
nothing else.

The course's route is asked at the effort set beside it. Any other route is
asked at the lowest effort its model offers, since the reply is a paragraph
and the student is waiting.

If a provider refuses, is down, or connects and fails before writing a word,
the next route is tried (at most four), and that endpoint is left alone for a
while (5 minutes after a refusal, 30 seconds after an error): with the
course's route down, each student is answered by their own institute's routes.
Once a provider has written part of a reply, the reply is its own. If none
answers, the student reads that the assistant could not answer, their answers
are unaffected, and the message does not count against their limit.

A message to the assistant is never refused for a student's spending limit; it
is recorded against it like any reply. On the course's route that is the
student’s allowance on that provider and any overall limit.

## Closed book

While an exam a student received is open, that student can write only in the
chats of that exam (`examLockFor`, checked in `chat/routes.ts`): a message in
any other chat, a post on a board, a group chat, is refused with
`403 exam_in_progress`. Replies only staff read (an attendance check, an
announcement published without AI) stay open. Staff are never locked.

The exam page reports when it is left and returned to (`POST
/api/exams/:id/events`): the tab hidden, the window unfocused, another page of
the app opened. The reports are recorded while the exam is open
(`exam_events`), counted on the staff monitor as **Away**, shown to the
student as a count, and listed in the results. They are evidence for the
invigilators and nothing more: the server does not act on them, and a browser
can be made not to send them.

A chat of an exam takes no files, cannot be branched, copied to a group or
deleted.

## Lifecycle

`exams.state` is **draft → published → closed**. What students see is the
*phase*, which follows the clock (`phaseOf`):

- **Draft**: only admins see it. Editable in full, deletable.
- **Published, before `opens_at`** (`scheduled`): every account in the
  audience has the exam in their sidebar, with the rules. Nobody can start.
- **Published, between `opens_at` and `closes_at`** (`open`): students start,
  answer and talk to the assistant. The window is the same for everyone,
  whenever they start.
- **After `closes_at`, or closed by staff** (`closed`): recorded answers
  stand; the sessions can still be read, nothing can be sent. Other chats open
  again.

Opening and closing need no job: the phase is computed when asked. The page
runs its countdown on the server's clock (`serverNow`). **Open now** moves the
opening time to now; **Close now** closes at once; **Move closing time**
extends an open exam or reopens a closed one.

Delivery is the assignment pattern: the recipient's exam chat is the record.
Publishing delivers at once; a 30-second sweep delivers to accounts that
joined the audience since. Audiences are `everyone`, `institutes` or named
`users`, as for assignments. A new exam's form starts on **Named people**, so
a trial among staff takes no extra care.

Once the first student holds a paper, the bank and the paper size are frozen;
the title, window, audience and assistant settings may still change.

## Staff

`exam.manage` (admins): create, edit, publish, open, close, extend, delete,
keep problem sets on the server, see the bank with its keys, reset an attempt.
`exam.review` (admins and institute TAs): the list, the monitor and the
results, for the students `student.read` allows, so an institute TA sees their
own institute's students and an exam with none of them is a 404.

The keys and the marks stay with the admins while students can still answer:
an institute TA sees progress, messages to the assistant and away reports
during the exam, and the multiple-choice marks and the results (which carry
the bank with its keys) once it is closed (`marksVisibleTo`; `409 exam_open`
before).

The monitor (`GET /api/exams/manage/:id`, refreshed every 10 s while the exam
can change) has one row per recipient: progress, multiple-choice problems
right so far, messages to the assistant, away reports, last activity. Staff
who received the paper are listed apart and left out of the counts.

**Reset** discards one recipient's paper, answers and sessions so they can
start again with a new draw. It is for a trial run or a broken session.

An exam can be deleted while it is a draft or nobody but staff has started
it: the problems' sessions go with it, and each recipient's own exam chat
becomes an ordinary chat.

## Results and grading

`GET /api/exams/manage/:id/results` (JSON; `?format=csv` for one row per
student and problem, where a cell that starts like a spreadsheet formula gets
a leading apostrophe, so the JSON is the record):

- `questions`: the bank, with keys, model answers, rubrics and explanations.
- `students[]`: the paper in the student's order. Per item: `qid`, `kind`,
  `lettering` (the student's letters and the bank choices they stood for),
  `keyLetter`, `answer` (`text`, `letter`, `bankKey`, `answeredAt`,
  `revisions`), for an MCQ `correct` and `autoPoints`, `asked` (messages to
  the assistant), and `session`: everything said in that problem's session
  after the problem itself.
- `summary`: answered, `mcqCorrect`, `mcqPoints`, short answers answered, the
  paper's maximum, messages to the assistant, away reports.
- `history`: every answer as it came in, replaced ones included. `events`: the
  page's reports.

Multiple-choice problems are marked by the server. Short answers are not:
staff, or an agent, grade them from this file against the rubric in
`questions`. Nothing is shown to students.

## Schema

All additive (`db/schema.ts`): the nullable columns `chats.exam_id` and
`chats.exam_item`, and the tables `exams`, `exam_questions`, `exam_sessions`,
`exam_items`, `exam_log` and `exam_events`. v1 ignores them and would list
the chats of an exam as ordinary chats.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `EXAM_MAX_CONCURRENT_CLARIFICATIONS` | 96 | Replies from the assistant at a time. Each is one streaming HTTP call, so this is bounded by the providers' rate limits, not by the machine. |
| `EXAM_MAX_CLARIFICATIONS_PER_USER` | 2 | Replies in the making for one student. |
| `EXAM_CLARIFICATION_TIMEOUT_MS` | 90000 | One message, queueing included. |

`GET /healthz` reports `examClarifications: { active, waiting }`.

Which route answers is course configuration, not a machine setting:
`examAssistant` in `config/institutes.yaml` (`route`, and an optional
`effort` that must be one the model offers), changed by a merge to `main`
like any route (`skills/configure-institute-provider`). The Exams page shows
it on each exam, with the order the routes are tried in.

## Load

An in-class exam puts every student on the server in the same minutes. The
design keeps the critical path off everything that is slow or scarce:

- **Starting and answering** are a few SQLite statements in the request. They
  do not depend on a provider being up, on `MAX_CONCURRENT_TURNS`, or on
  Docker. Starting writes one chat and one message per problem.
- **The assistant** is one streaming HTTP call per message, with no
  container, bounded as above.
- **Ordinary turns** from students in the exam are refused by the lock, so the
  containers stay free for everyone else.

A deploy restarts the process. Answers are in the database and survive it; a
reply that was streaming is lost and stays shown as unfinished. Do not merge
to `main` while an exam is open.

## Not in the beta

- Per-student time: no individual duration or extra time; the window is the
  same for everyone.
- Grading short answers on the platform, releasing exam marks to students, and
  regrade requests. The results file is the hand-off.
- Editing one problem of the bank after papers were drawn, or deleting a base
  problem set from the page (remove the file on the server).
- A fallback to the sandboxed harness when no direct route works for an
  institute: check each institute's routes before the exam (`skills/run-exam`).
- Cleaning up a reply that a restart interrupted.

## Failure modes

| Symptom | Cause |
| --- | --- |
| `400 invalid_bank` on create or on keeping a problem set, with `problems` | The bank file does not parse; every problem is listed with its question and line. |
| `404 bank_not_found` on create | No problem set of that name in `DATA_DIR/exam-banks/` on this server. |
| A problem set is greyed out on the New exam page | It does not parse; its first problem is shown beside its name. |
| "Nothing was recorded" in a session | The answer was not a letter for an MCQ, was over 4,000 characters, had nothing after the colon, mixed an `Answer:` line with other lines, or named another problem. The reply says which. |
| `403 exam_in_progress` in another chat | The lock: the student's exam is open. |
| "The exam assistant could not answer just now" | Neither the course's exam assistant route nor a route of the student's institute answered. The journal has `clarification route refused` with the provider's status; a provider that only accepts its own CLI will refuse direct calls. `tools/check-exam-routes.ts` shows which routes answer; name one that does in the exam's `clarificationRoutes`, or set the limit to 0. |
| "The assistant is still answering you in other problems" | `EXAM_MAX_CLARIFICATIONS_PER_USER` replies are already in the making for that student. |
| Messages to the assistant are queued | More than `EXAM_MAX_CONCURRENT_CLARIFICATIONS` at once. Raise it if the providers allow. |
| `409 exam_open` on the results for an institute TA | Results and marks open to TAs when the exam is closed. |
| A student's page shows the exam as closed early | Staff closed it, or the closing time passed by the server's clock. |
| A reply stays "answering" after a restart | The process restarted mid-reply. The student can keep answering. |

## Tests

`apps/server/test/exams.test.ts`: the bank parser, its refusals and what it
must not mis-read (bold words, a moved or labelled source, a bank without
sections, choices that point at other choices, `fixed order`); base problem
sets on the server and their names; the composition, the draw and the
lettering; what a message in a session means and what counts as a
multiple-choice answer; the assistant's request per wire and its route order;
an exam end to end (draft from a file and from a problem set on the server,
delivery, the opening time, starting, one session per problem, answers and
replacements, the notes for what is not an answer, closing, extending); ten
students graded against the text of the choices they picked; the answer
history and the CSV; the lock; the page's reports; TA scoping, reset and
deletion; and the assistant (what the model is and is not sent, one session's
history not reaching another, the ledger row, the limit over the whole exam,
the course's exam assistant route answering a student whose institute does
not offer it, at its effort, and their own route answering when it is down,
failover when a provider is down or fails after connecting, the reply when
none answers, the bounds on concurrent replies overall and per student, and
that a reply takes no sandbox slot). `test/policy.test.ts` covers the two
actions.
