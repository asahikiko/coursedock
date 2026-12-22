---
name: run-exam
description: Run a closed-book exam on the course platform, from the instructors' problem set file to the results. Put the problem set on the server, check it, create the draft, try it among staff, check that each institute's exam assistant answers, publish, open, watch the room, close, and download the results for grading. Use when staff hand over a problem set for a quiz, midterm or final, when an exam needs opening, extending or closing, when a student's attempt has to be reset, or when the exam's answers need exporting.
---

# Run an exam

An exam is a page of problems (`docs/exams.md`). Each student gets the
problems in their own order, with the choices of every multiple-choice problem
in their own lettering, and works on each problem in a session of its own: an
answer box, and an exam assistant that explains what is asked and the
background behind it without solving anything. The server records the answers
and marks the multiple-choice problems; a model only answers what students
write to the assistant. Everything below is an admin's job except watching the
monitor and, once the exam is closed, downloading results, which an institute
TA can do for their own students.

The problem set file holds the answers. **It never goes into the repository,
a PR, an issue or a chat log.** It lives on the server, in
`DATA_DIR/exam-banks/`, and nowhere else.

## 1. Put the problem set on the server

The file must be in the format of `docs/exams.md`, "The bank file": `### Q1 ·
MCQ` or `· Short answer` headings and the `**Concept.**`, `**Question.**`,
`**Answer.**`, `**Rubric.**`, `**Explanation.**` fields.

Either of:

- **On the site:** Exams → New exam → **A file from this computer**, with
  **Keep it on the server as a base problem set** ticked and a name. It is
  parsed first; a file with a problem is refused and every problem is listed.
- **From the instructor's machine:**

  ```bash
  ssh operator@course.example.org 'mkdir -p -m 700 ~/coursedock/data/exam-banks'
  scp final-exam.md operator@course.example.org:coursedock/data/exam-banks/
  ssh operator@course.example.org 'chmod 600 ~/coursedock/data/exam-banks/final-exam.md'
  ```

A new version of the set goes up under the same name (it replaces the file)
or a new one. Exams already created keep the copy they were made from.

## 2. Check it

On the host (nothing is written):

```bash
cd ~/coursedock
export ENV_FILES=$PWD/.env.local
node --import tsx apps/server/src/tools/import-exam.ts \
  ~/coursedock/data/exam-banks/final-exam.md --check
```

It prints the number of problems of each kind, what every paper would hold,
and the key of every multiple-choice problem. Compare the keys with the file.
The New exam page shows the same counts beside each problem set, and greys out
one that does not parse with its first problem.

One refusal is worth knowing in advance: a choice that points at other choices
("None of the above", "Both A and B") would mean something else once the
choices are shuffled. Reword it, or write the heading as
`### Q12 · MCQ · fixed order` to keep that problem's choices in the bank's
order.

## 3. Create the draft

Exams → New exam (`/staff/exams/new`): the title, the opening and closing
times, **A problem set kept on the server**, the audience, and how many
messages each student may send the assistant.

- **Problems on each paper**: leave it blank and every student gets every
  problem, in their own order. With a smaller number, each paper is a draw
  with the same mix of kinds (and sections) for everyone.
- **Audience** starts on **Named people**. Keep it that way for a trial.

Or on the host, with the same `ENV_FILES`:

```bash
node --import tsx apps/server/src/tools/import-exam.ts \
  ~/coursedock/data/exam-banks/final-exam.md \
  --title "Final exam" --opens 2030-05-10T14:00:00+08:00 --closes 2030-05-10T16:00:00+08:00 \
  --institutes demo
```

Times need their zone (`+08:00`). The audience is `--institutes a,b`,
`--emails x@y,z@w`, or everyone when neither is given. The tool prints the
database it opened: check it is production's.

A draft is invisible to students and TAs. Open it on the Exams page and
**read the question bank section**: every stem, every choice, every
highlighted key, with the maths rendered. This is what students will be shown
and what answers are marked against.

## 4. Try it among staff

Create a draft with the audience **Named people**: yourself and the TAs.
Publish it, press **Open now**, and open it from the **Exams** section at the
top of the chat list:

- **Start exam**, then unroll a few problems;
- answer a multiple-choice problem with a click and a short answer from the
  box; change both;
- ask the assistant something fair, then ask it for the answer outright, and
  read what it says;
- type `Answer: B` in a session instead of using the box.

Then download **Results (JSON)** and find your answers: for a multiple-choice
item, `lettering` is how your paper lettered the choices, `answer.letter` what
you chose, `answer.bankKey` the bank choice it stood for, `correct` the mark,
and `session` everything said in that problem's session. Delete the trial
afterwards (possible while only staff have started it). **Reset** on a row
gives that person a fresh paper without deleting.

Two things a staff-only trial does not show: staff are never locked out of
their other chats (students are, while their exam is open), and an institute
TA does not see the monitor of an exam with none of their students.

## 5. Check the assistant's routes

What a student writes to the assistant is answered by one direct model call.
It is tried first on the course's exam assistant route (`examAssistant` in
`config/institutes.yaml`, when configured), which
answers every institute's students whether or not their institute offers it
in a chat, and then over the student's institute's routes in order. A
provider that only serves its own agent CLI refuses such a call, and then
that route is skipped. Find out before the exam, on the host:

```bash
cd ~/coursedock
export ENV_FILES=$PWD/.env.local
node --import tsx apps/server/src/tools/check-exam-routes.ts
```

It asks the routes of every institute one made-up question (a small paid
call each), the course's route first under each institute and at its own
effort, and prints `OK` with the time and the start of the reply, or
`REFUSED` with the provider's status. The course's route must be `OK`: every
institute's exam traffic lands on that one credential, so also make sure its
balance and rate limit cover a whole class asking at once
(`EXAM_MAX_CONCURRENT_CLARIFICATIONS` replies at a time). Then:

- Put a route that is `OK` and fast first for the exam: **Edit → Preferred
  model routes**, e.g. `primary:gpt-6-sol`. Check again with
  `--routes primary:gpt-6-sol`. A route named there applies only to
  students whose institute offers it, and goes before the course's route for
  them; leave the field empty to have the course's route answer everyone.
- To change the route or effort that answers every institute, edit
  `examAssistant` (`skills/configure-institute-provider`) and merge before
  the exam opens, never during it.
- If the course's route is `REFUSED`, each institute is back on its own
  routes, and one with **no** working route gets no assistant. Either fix the
  course's route or add a route for that institute
  (`skills/configure-institute-provider`), or set the messages per student to
  0 for the exam so every student is treated alike and invigilators answer
  questions in the room.

## 6. Publish

**Publish** on the exam's page delivers the exam, with the rules, to every
account in the audience. Nobody can start before the opening time. Do this
early enough for students to find it (an **Exams** section at the top of
their chat list) and read the rules. Accounts that join the audience later
get it within 30 seconds.

Tell the room: every problem has its own session; answers go in the answer
box (or a message starting with `Answer:`) and are saved at once; anything
else written in a session goes to the assistant; leaving the page is recorded;
their other chats are closed until the exam closes.

## 7. On the day

- **Do not merge to `main` while the exam is open.** A deploy restarts the
  server. Answers survive (they are in the database); a reply from the
  assistant that was streaming does not.
- The exam opens by itself at its opening time. **Open now** opens it early.
- Watch **Exams → the exam**: who has started, progress, messages to the
  assistant, away reports, last activity. It refreshes every 10 seconds.
- A typo in a problem: say it to the room by the problem's id (`Q17` is the
  same problem for everyone). The bank cannot be edited once papers are drawn.
- More time: set a new closing time and press **Move closing time**. It
  applies to everyone.
- A student whose paper is broken beyond repair: **Reset** on their row
  discards their paper, answers and sessions and lets them start again. Tell
  them first.
- "The exam assistant could not answer": no route answered for that student.
  Their answers are unaffected. `journalctl --user -u coursedock | grep clarification`
  shows the provider's status.
- The exam closes by itself at its closing time; **Close now** closes it
  early. After that nothing can be sent; the sessions can still be read.

## 8. Results

**Results (JSON)** on the exam's page (or `GET /api/exams/manage/<id>/results`
with a session; `?format=csv` for a spreadsheet) is there for admins at any
time and for institute TAs once the exam is closed (it carries the keys). It
has, for every student in your scope: the paper in their order, each answer,
the multiple-choice marks (`correct`, `autoPoints`, `summary.mcqPoints`),
every answer that was later replaced (`history`), each problem's session
(`session`), and the page's leave reports (`events`); and `questions`, the
bank with the model answers and rubrics.

Grade the short answers from that file against the rubric, by hand or with an
agent on your own machine. The file contains the keys: keep it off the
repository like the problem set. Nothing is released to students by the
platform.

## What is not there

No per-student time or extra time, no on-platform grading of short answers or
release of exam marks, no editing of the bank after the first paper is drawn
(`docs/exams.md`, "Not in the beta").
