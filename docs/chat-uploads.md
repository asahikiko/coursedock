# Chat uploads

Files a student sends with a chat message, as v1 allowed and v2 lacked until
2026-10-21. They are for the AI TA to read, so they go where it works: the
chat's workspace.

## What the student sees

- A paperclip in the composer (private, group and discussion chats alike; not
  while the composer is closed). Up to 5 files per message, 20 MB each
  (`CHAT_UPLOAD_LIMITS` in `@coursedock/contracts`); the composer refuses more
  before sending and the server enforces the same.
- The files appear as chips on the sent message, each a download link. The
  Workspace panel lists them under `uploads/`, counted against the folder's
  size limit, deletable like anything else there.
- A message is required with the files, as in v1.

## Storage

Each file is kept twice:

- A durable copy under `data/uploads/` (random name, v1's `UPLOAD_DIR`), which
  the download link and a submission bundle read. v1's `attachments` table
  records it (`stored_path`), plus the new `workspace_path` column.
- A hard link (copy when linking fails) at `uploads/<name>` in the folder a
  turn in that chat uses: the chat's own workspace, or the repository checkout
  when the chat is bound to one (`workspaceOf` in `chat/routes.ts`). A name
  already present is numbered (`notes-2.md`). The student or the AI TA may
  delete this copy; the message keeps its link.

In a repository checkout `uploads/` is added to `.git/info/exclude`, so a
dataset sent to the chat is never pushed by the after-turn sync.

## Request shape

`POST /api/threads/:id/messages` accepts JSON as before, or multipart with
`content`, `routeId`, `effort`, `checkin` (JSON) and `files`. The route reads
the files, checks count, per-file size and that the workspace stays under
`SANDBOX_WORKSPACE_MAX_BYTES` (`workspace_full`, 413, nothing written), places
them, then saves the message; a refused message discards both copies. For an AI
turn the rows are recorded by `TurnRunner.start` right after the user message
is inserted, so a message and its files always land together.

`GET /api/threads/:id/attachments/:aid` streams the durable copy to anyone who
can read the thread.

## What the AI TA gets

The prompt ends with a note listing each file as `uploads/<name> (mime, size)`
and telling the model to read or run them from the workspace. Image files
(PNG, JPEG, GIF, WebP) are also passed as `imagePaths`, which Codex attaches as
images and Claude Code is told to open with its Read tool. Earlier messages in
the transcript carry the same note, so "the CSV I sent" still resolves a few
turns later.

## Branches and copies

`copyThrough` and `copyAll` (branching, copy to group) copy attachment rows
under new ids pointing at the same durable file, so the inherited message
shows and downloads its files. The workspace copy is already shared with the
root; a group copy has its own workspace and gets no file there.

## Assignments

`assignments/service.ts` already bundles every attachment of the transcript
family into a submission (v1-era rows), so files sent in an assignment chat
travel with the submission unchanged.

## Tests

`test/chat-uploads.test.ts`: placement, prompt note and image paths, DTO and
download, the transcript note on a later turn, the limits with nothing left
behind, name numbering, a post to people, and a branch's inherited copy.
