# Course pages: Course info, Library, Classmates, Profile

The four non-chat pages v1 served from `public/app.js`, rebuilt in the v2 web
app against the same `tabot.db` rows and the same files under `data/`. Both
apps can keep serving them from one database during the cutover.

| Page | Route | Server | Data |
| --- | --- | --- | --- |
| Course info | `/course` | `apps/server/src/course/routes.ts` | `course_sections` |
| Library | `/library` | `apps/server/src/library/routes.ts`, `library/staging.ts` | `library_items`, `library_files`, `library_deactivations`, `data/library/` |
| Classmates | `/classmates` | `apps/server/src/course/routes.ts`, `groups/routes.ts` | `users`, `groups`, `group_members`, `group_invitations` |
| Profile | `/settings` (Profile and Password sections; `/profile` redirects) | `apps/server/src/profile/routes.ts`, `profile/avatars.ts` | `users`, `data/uploads/`, `data/avatars/` |

The sidebar links to the first three; the profile lives on the Settings page,
reached from the account menu at the bottom of the sidebar, beside the password
form and the connectors. DTOs live in `packages/contracts/src/api.ts`
(`CourseSection`, `LibraryItem`, `Classmate`, `Profile`).

## Course info

Ordered Markdown tabs. `GET /api/course-info` returns every tab plus
`legacySite`, true when a shared Library bundle contains an `index.html`; that
bundle is served at `/course/` exactly as v1 serves it (`legacySiteRoutes`).
`POST /api/course-info`, `PUT /api/course-info/:id` and `DELETE
/api/course-info/:id` require `course_info.write`, which only admins hold.
A tab name is one line of at most 80 characters and the body may not be
empty; removal is the delete route, never an empty save. Rows v1 saved before
tab names existed are labelled the way v1 displayed them (`Introduction`, the
first heading, or `Section N`) without being rewritten.

Tabs render in v1's flavour, which the chat renderer does not use: Markdown
with GFM and KaTeX, a single newline as a line break, and inline HTML kept
after sanitising (`apps/web/src/chat/sanitize.ts`: presentational tags, classes
and inline styles, images and media survive; scripts, event handlers and
`javascript:` URLs are dropped, as DOMPurify did for v1). Sanitising runs before
maths and code highlighting so their generated markup is never stripped.

Maths, in both flavours (`apps/web/src/chat/math.ts`): `\(…\)` and `\[…\]`
are rewritten to `$…$` and `$$…$$` outside code, and `$$…$$` is display maths
wherever it stands, on its own lines or in the middle of a paragraph or list
item, as in LaTeX and in v1's marked-katex renderer. remark-math alone would
parse the mid-paragraph form as inline maths, which typesets it small and makes
KaTeX reject display-only commands such as `\tag{…}`, spilling the raw TeX in
red; the promotion keeps the surrounding paragraph or list intact.
Numbered equations (`\tag{…}`) are laid out by `index.css` as a flex row so the
number stays flush right when the equation fits and follows the equation into
the horizontal scroll when it does not; KaTeX's own absolute positioning would
print the number on top of a long equation in the chat column or on a phone.

The page follows the ARIA tab pattern (Left/Right/Home/End). Admins see an
**Add tab** button beside the tabs and **Edit tab** under the open panel; the
editor edits name and Markdown separately and holds the confirmed **Delete**.

## Library

Same contract and storage as v1 (`docs/library.md` there): an item is a named
bundle of files or a shallow clone of a public repository; `course` items are
shared, `personal` ones private; `category = 'slides'` marks lecture decks and
`category = 'solutions'` released homework solutions (v2 only; v1 would list
them as ordinary references);
every user has their own on/off switch per item.

Routes, all under `/api/library` and all requiring a signed-in user:

- `GET /` lists what the caller may see, with `active`, `manageable` (rename
  and delete) and `downloadable` (slides and solutions) decided on the server.
- `POST /` is a multipart upload: `files` (up to 20, 50 MB each), optional
  `name`, and `destination` = `personal` | `course` | `slides` | `solutions`. The last
  three need `library.publish` (admins). Slides must be PDF, PPT, PPTX, KEY or
  ODP; solutions take any file type. Neither can be a cloned repository.
  Files are written to `data/library/` under random names, the item and its
  files commit in one transaction, and a failure removes the files again.
- `POST /repo` clones `{ url, name?, destination }` with `git clone --depth 1`
  into `data/library/repos/`, drops `.git`, and refuses more than 250 MB
  (`REPO_MAX_BYTES`) or a clone slower than two minutes
  (`REPO_CLONE_TIMEOUT_MS`). Only `https` URLs or `owner/repo` on github.com,
  gitlab.com, bitbucket.org or codeberg.org are accepted, and the clone URL is
  rebuilt from the validated parts so no transport helper or option can be
  injected.
- `PATCH /:id` renames (`library.manage`: the owner of a personal item or an
  admin for a shared one) and flips the caller's own switch (`active`).
- `DELETE /:id` needs `library.manage` and removes the stored files.
- `GET /:id/files/:index` streams one file. With `?download=1` it is an
  attachment and only for slides and solutions; without, it opens inline and only for PDFs
  up to 20 MB, which is the "Read PDF" action (the browser's own reader;
  v1's PDF.js reader with the AI dock is not ported). Ordinary references stay
  AI context rather than a file-sharing endpoint, as in v1.

The web page is one browser with search, All/Slides/Solutions/References/Mine filters
(sections in that order; slides and solutions newest first),
and an **Add material** dialog. Uploads use `XMLHttpRequest` for progress; the
bar measures bytes sent, and a separate "waiting for the server" state follows
100%. A slow link is not a failure: an upload may take up to 30 minutes and is
stopped earlier only when nothing has moved for two minutes (no more bytes
accepted, or no reply after the last one). Both figures are `UPLOAD_TIMEOUTS` in
`@coursedock/contracts`, and the web server's request timeout is set a minute
above the total (`apps/server/src/util/http-server.ts`, and the same figure
for Vite's dev proxy in `apps/web/vite.config.ts`): Node's default drops any
request whose body has not fully arrived within five minutes with a 408, which
is what a lecture deck from a slow connection used to get halfway through.
A failed upload keeps the selection and offers **Retry upload**; a
408 or a proxy error page gets a plain message rather than the bare status.
A 502 on an upload is the tunnel failing to hand the request to the app, not
the app refusing it; `docs/deployment.md` (Processes) has the cause and the log
line to count.
v1's `Idempotency-Key` receipts are not implemented: a retry after a lost
response can create a duplicate item, which the student can delete.

### What the AI TA sees

`chat/turn-runner.ts` calls `stageLibrary` before every turn with the user's
active items. They appear read-only under `library/` in the working directory:
a single-file item as that file, named after the item; a bundle or repository
as a folder. In docker mode the files are hard-linked into
`data/attempts/<attempt>/library` and bind-mounted read-only over
`/workspace/library`; in host mode they are symlinked into the workspace, which
the file listing and size accounting already ignore. Either way `cleanup` runs
before any connector sync-back, so nothing from the Library persists in the
workspace or reaches a repository commit. An instructions fragment lists the
entries. If the student's workspace already has a non-empty `library/` folder
of their own, staging is skipped and the chat shows a notice rather than hiding
their files under a mount.

## Classmates

`GET /api/classmates` is the course-wide roster every signed-in user sees,
ordered as v1 orders it: institute in `config/institutes.yaml` order
(unaffiliated last), course staff, confirmed students, audit students, then
name. It returns only what v1 showed classmates: display name, email,
institute, department, academic role, entrance year, GitHub profile, group
names, staff and audit flags. Student numbers, legal names and consent are not
included.

The page opens with the viewer's project groups, their pending invitations and
the form that starts a group, and each same-institute classmate carries an
**Invite to <group>** button (`docs/groups.md`). It groups rows by institute,
searches name, email, department and groups, and uses `content-visibility:
auto` so a long roster paints before its lower rows are laid out.

### Photos, and why the roster was slow

v1 stored each uploaded photo untouched under `data/uploads` (up to 20 MB) and
served it as-is from `/api/avatars/:id`, so opening Classmates fetched every
student's camera original. v2 keeps the column and directory (v1 served
whatever file `users.avatar` names) but changes what is stored and served:

- **Upload** (`POST /api/profile/avatar`, field `avatar`, 8 MB cap): `sharp`
  decodes, auto-orients, crops to a square and stores a 512 px WebP master, tens
  of kilobytes. The previous master and its variants are deleted.
- **Serve** (`GET /api/avatars/:userId?v=<version>&s=<px>`): the size snaps to
  48, 96, 192 or 384; the variant is rendered on first request into
  `data/avatars/<file>-<size>.webp` and reused after that, so photos uploaded
  through v1 are shrunk the first time anyone asks for them. Concurrent first
  requests share one render. A file `sharp` cannot decode is sent as-is.
- **Caching**: the version in the URL is derived from the file name, which is
  random per upload, so the response carries
  `Cache-Control: private, max-age=2592000, immutable` and an ETag; a repeat
  visit sends nothing but 304s. `Me`, `Classmate` and `Profile` carry
  `avatarUrl` and the `Avatar` component appends `s=` for the rendered size
  times the device pixel ratio, with `loading="lazy"` and initials as the
  fallback.

`data/avatars` is a cache: delete it at any time and it refills.

## Profile

The Settings page (`apps/web/src/settings/`) is one page for the account:
`ProfileSection` (photo and details), `PasswordSection`, and
`ConnectorsSection` (GitHub, which the OAuth callback still returns to with
`?connector=github&result=…`, scrolling that section into view).

`GET /api/profile` and `PATCH /api/profile` cover nickname, legal name,
student number, department, entrance year (four digits), academic role and the
email-notification preference; the affiliation is shown read-only, as in v1.
Course staff always carry the `staff` academic role (`roleLocked`).
`POST /api/profile/password` needs the current password, requires eight
characters, and revokes every other session while keeping the current cookie.
Nothing under `/api/profile` takes a user id.

Not ported from v1's Profile: the harvested records list (attendance, quiz
results), which depended on the announcement harvest v2 does not offer, and the
research-consent controls.

## Failure modes

- `sharp` missing or its native binary failing to load stops the server at
  boot, like any dependency. `pnpm install` on the deployment host builds or
  downloads it; the sandbox image is unaffected.
- A missing stored Library file is skipped when staging and returns 404 from
  the file route; the item is still listed so the owner can delete it.
- A clone that times out or exceeds the size cap leaves nothing behind.
- An upload that cannot finish within 30 minutes, or that moves nothing for
  two minutes, is stopped in the browser with a message saying which; the
  server keeps no partial item.
- If staging fails for any other reason the turn still runs, without the
  Library, and the chat shows a warning notice.

## Tests

`apps/server/test/course-pages.test.ts` covers tab authorization and
validation, roster ordering and field exposure, profile updates, password
change and session revocation, photo normalisation, variant caching, ETags and
v1-original shrinking, Library visibility, publishing rights, rename/delete
ownership, per-user switches, download rules, repository input validation, and
staging in both modes including cleanup. `test/policy.test.ts` has the new
actions.
