# CourseDock documentation

Start with [Getting started](getting-started.md) for the local demo and development commands. This folder is the maintainer's depth,
one file per subsystem. `../skills/` holds the step-by-step procedures.

| Doc | Covers |
| --- | --- |
| [architecture.md](architecture.md) | The pieces, the data flow of one turn, and the decisions behind the relay, the harness abstraction, and the sandbox |
| [announcements.md](announcements.md) | Publishing to an audience, delivery as a chat per recipient, reply modes (saved for staff, answered by the AI TA, or an attendance check that records each student's location and IP address once), deadlines, pinning, auto-archive, attachments, and what stays in v1 |
| [usage.md](usage.md) | AI spending: the institute, per-student and per-provider limits, a limit held in v1 (NORTH), what students, TAs and admins see, and how a reply over a limit is refused or stopped |
| [chat-uploads.md](chat-uploads.md) | Files sent with a chat message: limits, the durable copy and the workspace copy, how the AI TA is told about them, branches, submissions |
| [branches.md](branches.md) | Branch chats: forking a private chat at an AI reply, what a branch inherits, the shared root workspace and repository, one turn per family, deletion, and what stays in v1 |
| [assignments.md](assignments.md) | Assignment release and submission on v1's tables: the sidebar category, the assignment chat, the submission snapshot and receipts, staff scoping, and what stays out (rubrics) |
| [exams.md](exams.md) | Closed-book exams: problem sets kept on the server (never in the repository), each student's own order and lettering, one session per problem with an answer box and an exam assistant, how answers are recorded and marked without a model, the assistant's limits, the lock on other chats, the staff monitor, results, and what the beta leaves out |
| [grading.md](grading.md) | Grading outside the platform: the per-assignment bundle (report, transcript, the commit to grade), personal API keys for a grading agent, the score upload and its rules, bonus questions, scoping per institute, and releasing grades to students per institute |
| [connectors.md](connectors.md) | The connector interface, MCP tool servers on the relay, the GitHub connector (identity, org enrolment, repositories, per-chat checkout and sync-back, the model's repository tools, deletion, staff read access for grading), and what is deferred |
| [course-pages.md](course-pages.md) | Course info tabs, the Library (items, uploads, clones, what a turn mounts), the Classmates roster, Profile, and the photo pipeline that keeps the roster fast |
| [discussions.md](discussions.md) | Public posts and the institute human-TA queues: thread visibility, who may moderate what, the admin boundary, live updates, and what the summoned AI sees |
| [groups.md](groups.md) | Project groups: starting one, invitations, the single-institute rule, shared group chats in the sidebar, copy-to-group, group-targeted announcements, admin management, and what the AI sees |
| [deployment.md](deployment.md) | Self-hosting, reverse proxy and sandbox networking |

Write a doc when a feature is finished: what it does, how it works, what it
touches, what the operator must configure, and how it fails.
