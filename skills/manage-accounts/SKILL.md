---
name: manage-accounts
description: Admit students and change account ranks. Create an account for a student or a roster of them, reset a password, and promote or demote accounts to institute TA or course-wide admin. Use when a student cannot sign in, a partner institute sends a roster, or staff join or leave. Also says what is no longer possible since v1 was retired (self-registration, registration windows, kicking an account).
---

# Manage accounts: admission and ranks

Create accounts with the CLI. Run commands from the repository root with ENV_FILES set to your private settings file.

Rosters are private student data. Work on them on the host over SSH; never
commit them, never paste them into a PR, an issue or a chat log.

## Choose the lever

| You want | Lever | Restart |
| --- | --- | --- |
| Give a named person an account | `tools/create-user.ts` | none |
| Give a roster of people accounts | `tools/create-user.ts` in a loop, below | none |
| Reset a password someone forgot | `tools/set-password.ts`, at their request | none |
| Make someone an institute TA, or stop | `tools/set-staff-role.ts` | none |
| Make someone a course-wide admin, or stop | `tools/grant-admin.ts`, or `ADMIN_EMAILS` in `.env.local` | none for the tool; v2 for `ADMIN_EMAILS` |
| Settle a grader's read access to student repositories on GitHub after a rank change | `tools/sync-github-access.ts` | none |
| Accept a new institute | `config/institutes.yaml`, following `skills/configure-institute-provider` | deploy |
| Let people register themselves, by roster or by window | Not available: registration is not ported | |
| Admit a new audit student (no AI) | `tools/create-user.ts --audit` | none |
| Change an existing student's enrolment | Not available: no tool changes an existing `users.enrollment_status` | |
| Stop a dropped student signing in | Not available: no tool writes `users.disabled` | |

Before and after any change, look at the account:

```bash
cd ~/coursedock
export ENV_FILES=$PWD/.env.local
node --import tsx apps/server/src/tools/show-account.ts someone@example.edu
```

`ENV_FILES` makes the tools read `DATA_DIR` and `ADMIN_EMAILS` as the service
does. Without it a tool opens (and creates) an empty `data/tabot.db` under the
v2 checkout and reports "no account" for everyone. `show-account` prints the
database it opened on its first line: check it.

## How an account is classified

| Column | Values | Set by |
| --- | --- | --- |
| `users.affiliation` | `demo`, `north`, `east`, `west` | `create-user.ts --institute`, or `set-staff-role.ts --institute`. Must exist in `config/institutes.yaml` or the account has no model routes. v1 set it from the email domain; v2's tools do not, so always pass it. |
| `users.enrollment_status` | `confirmed`, `audit` | `create-user.ts` writes `confirmed` by default, or `audit` with `--audit` for a new account. Audit means everything except AI; existing enrolment is not changed. |
| `users.staff_role` | `student`, `institute_ta` | `set-staff-role.ts`. A TA is scoped to their affiliation; with none they read as a student. |
| course-wide admin | not in `users` | `ADMIN_EMAILS` or the `platform_admins` table. Outranks everything. |
| `users.disabled` | `0`, `1` | v1's Kick, before the cutover. v2 refuses a disabled account at sign-in and drops its sessions, but has no tool to set or clear the flag. |

## Admit a student

1. `show-account.ts <email>` first. **If the account exists, stop**: on an
   existing account `create-user.ts` overwrites the password and sets the staff
   role back to `student` unless `--ta` is given. Someone who already has an
   account and cannot sign in needs a password reset, below.
2. Create it with a password made for the occasion, and always the institute:
   ```bash
   pw=$(openssl rand -base64 12)
   node --import tsx apps/server/src/tools/create-user.ts u1@example.edu "$pw" --institute demo
   echo "$pw"
   ```
   The tool lower-cases the address, writes `confirmed`, and checks neither the
   address's domain nor the institute code: a mistyped code gives an account
   with no model routes. Keep the password in a variable, as here, so it does
   not land in the shell history.
   For a new audit student, add `--audit` to the create command. The account
   is created as `student` with enrolment `audit`: it can sign in and access
   course content, but AI requests return `audit_ai_access_pending`. `--audit`
   refuses existing accounts and cannot be combined with `--ta` or `--admin`.
3. `show-account.ts <email>`: institute, `confirmed` (or `audit`), `student`, `active`.
4. Send the address and password to the student privately and tell them to
   change it at once: account menu → **Settings** → **Password**. v2 sends no
   email, so nothing reaches them unless you send it.

An address outside the institute's domains is admitted the same way; the
institute is whatever `--institute` says.

### A roster

Put the roster on the host as a file outside the checkout, one `email,code`
per line, mode 600, and delete it and the output afterwards:

```bash
umask 077
while IFS=, read -r email code; do
  [ -z "$email" ] && continue
  if node --import tsx apps/server/src/tools/show-account.ts "$email" >/dev/null 2>&1; then
    echo "$email,EXISTS (left alone)"; continue
  fi
  pw=$(openssl rand -base64 12)
  node --import tsx apps/server/src/tools/create-user.ts "$email" "$pw" --institute "$code" >/dev/null && echo "$email,$pw"
done < ~/roster.csv > ~/roster-passwords.csv
```

`roster-passwords.csv` is what the institute's coordinator hands out. The loop
skips accounts that exist, for the reason in step 1.

### Reset a password

Only at the account holder's request, made in a way that shows it is them:

```bash
pw=$(openssl rand -base64 12)
node --import tsx apps/server/src/tools/set-password.ts someone@example.edu "$pw"; echo "$pw"
```

The rank, institute and chats are untouched. Sessions already signed in stay
signed in until the student changes the password themselves in Settings.

## Ranks

### Institute TA

The account must exist and normally already has an affiliation (the TA role is
bounded by it). From the v2 checkout on the host, with `ENV_FILES` exported as
above:

```bash
node --import tsx apps/server/src/tools/set-staff-role.ts ta@example.edu ta
node --import tsx apps/server/src/tools/set-staff-role.ts ta@example.edu student      # demote
node --import tsx apps/server/src/tools/set-staff-role.ts x@example.org ta --institute demo   # also sets the institute
```

Promotion also sets the public academic role to `staff` and the enrolment to
`confirmed`; demotion leaves both alone. The rank grants moderation of that
institute's human-TA queue (endorse, pin, lock, delete replies and questions)
and nothing on course-wide public posts; anything a course admin already acted
on stays theirs (`docs/discussions.md`). `staff_role` is read on every request,
so there is nothing to restart. The tool refuses admins (their rank already
covers every institute) and unknown institute codes.

The tool still prints a note about addresses pinned in v1's `server.js`; with
v1 retired nothing re-applies them and the note can be ignored.
`tools/create-user.ts --ta` also grants the role but overwrites the password:
never run it against a real account.

Then settle the GitHub side: a TA reads their institute's student repositories
on GitHub as a read-only collaborator, which the running server grants when
accounts link and repositories are created but does not notice a rank change
made by a tool. After promoting, demoting or moving a TA:

```bash
node --import tsx apps/server/src/tools/sync-github-access.ts --user ta@example.edu --dry-run
node --import tsx apps/server/src/tools/sync-github-access.ts --user ta@example.edu
```

Without `--user` it settles everyone. It prints each grant and revocation;
nothing happens for an account that has not linked GitHub yet (the server
grants at link time), or on a machine without the GitHub App configured.
The same access is also re-settled at every v2 start.

### Course-wide admin

The `platform_admins` table needs no restart and is the usual way:

```bash
node --import tsx apps/server/src/tools/grant-admin.ts tester@example.edu
node --import tsx apps/server/src/tools/grant-admin.ts tester@example.edu --revoke
```

`ADMIN_EMAILS` in `.env.local` (comma-separated) does the same declaratively
and holds the admins carried over from v1. A change there needs a restart,
which ends the replies being written at that moment:

```bash
systemctl --user restart coursedock.service && sleep 3 && curl -fsS http://127.0.0.1:3200/healthz
```

The account must exist either way. `show-account` reports which source holds
the rank; revoke from every source it names. An admin reads every student
repository on GitHub the way a TA reads their institute's (above): run
`tools/sync-github-access.ts --user <email>` after granting or revoking, unless
the admin is also an organisation owner (`GITHUB_OWNER_EMAILS`), who needs no
grant. An admin sees DEMO's model list
whatever their own institute (`skills/configure-institute-provider`).

## What cannot be done yet

Each of these was a v1 page or a v1 start-up step. Until a tool exists, say so
to whoever asks rather than improvising; ranks and account columns are written
only by the tools (`CLAUDE.md`).

| Request | State |
| --- | --- |
| Open registration, to a roster or to a domain until a deadline | Needs registration ported to v2. Admit by roster instead. |
| Change an existing student to audit, or confirm an audit student | No tool. New audit accounts can be created with `create-user.ts --audit`. |
| Kick a dropped student, or restore one | No tool. A TA can be demoted and an admin revoked, but the account still signs in. |
| Change an institute’s spending limit | Edit the institute budgets in your private configuration. |
| Email a student their password or a reset link | v2 has no mailer. |

## Verify

- `show-account.ts <email>` for the row.
- `curl -fsS http://127.0.0.1:3200/healthz` after a restart.
- The student signs in at `https://course.example.org` and sees their institute's
  models in the picker.

## Failure modes

| Symptom | Cause |
| --- | --- |
| Tool says "no account" for someone who exists | `ENV_FILES` not exported: it opened an empty database. Delete the stray `data/` it created under the v2 checkout |
| Student signs in but no model is available | `affiliation` missing or not in `config/institutes.yaml` (no `--institute`, or a mistyped code), the account is `audit`, or the institute has `routes: []` |
| A TA lost their rank after being "re-admitted" | `create-user.ts` was run on an existing account; promote again with `set-staff-role.ts` and reset the password at their request |
| "This account is no longer active" at sign-in | `users.disabled = 1` from a v1 Kick; there is no tool to restore it yet |
| A new admin in `ADMIN_EMAILS` is still a student | v2 not restarted since the edit |
| A promoted TA cannot clone a student's repository | `sync-github-access.ts` not run since the promotion, the TA has not linked GitHub (Settings → Connectors), or the membership is still pending; `--dry-run` shows what would be granted |
