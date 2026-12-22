# AI spending

What an AI reply costs, the limits that stop a student spending more, and who
can see which figures. Every reply is one `usage_log` row (an attempt), priced
by the relay from the tokens the provider reported (`docs/architecture.md`,
steps 8–9). The budgets below are read from that ledger; nothing else is
counted.

## The limits

An institute's `budgets` in `config/institutes.yaml` hold three kinds of limit.
Every one that applies is enforced, and a turn is refused as soon as any binds.

| Limit | Who | Counts | Window |
| --- | --- | --- | --- |
| `monthlyUsd` | the whole institute, staff included | every provider | the calendar month in Hong Kong |
| `perStudentProvider.<id>` | each student | that provider only | the month (`renews: monthly`) or the whole course (`renews: never`) |
| `perStudentMonthlyUsd` | each student | every provider | the month; or v1's window when set to `v1` |

Admins are never limited. Institute TAs are limited by `monthlyUsd` only.

## Who sees what

| Viewer | Where | Sees |
| --- | --- | --- |
| Everyone | account menu → **AI spending** (`/usage`) | their own spend this month, each allowance that binds them (left, limit, renewal date), spend by model, and their last 30 replies with cost, tokens and a link to the chat |
| Students | the composer footer | what is left on the selected model's provider (the tightest allowance that applies), amber at 15% left and red at 5% or used up; the model picker marks routes whose allowance is used up |
| Institute TAs | `/usage`, below their own | their institute's month: by provider, by student, its routes |
| Admins | `/usage`, below their own | every institute against its budgets (a `v1` limit shows v1's default), every provider's configuration |

`GET /api/usage/me` (`usage/routes.ts`) derives the user from the session and
takes no id, so nobody can read a classmate's spending. A reply in a
discussion is billed to whoever summoned the AI; its chat is named in their
list only while `policy/authorize.ts` still lets them read it.

## How it works

`usage/allowances.ts` `studentAllowances()` builds the list of limits that bind
a student, with what they have spent against each. The same list decides
admission (`TurnRunner.budgetRefusal`), the relay's check before every
upstream call, the `quota` events a running reply streams (the tightest
remaining figure, which the composer shows live) and `/api/usage/me`, so a
student is never shown money a turn would then refuse. When a reply ends the
web app refetches `/api/usage/me` for the final cost.

Figures are USD at the course's rates (`config/providers.yaml`), stored in
micro-USD. A v1 row without a cost counts as zero and shows as "—".

## How it fails

- A turn over a limit gets a 429 naming the allowance and when it renews; a
  provider allowance says the other providers still work.
- A reply that crosses a limit mid-way is stopped at the next upstream call
  and ends with "AI spending stopped"; its row is `quota_interrupted`, shown
  as "stopped at the budget".
- Concurrent replies each check against what was spent when they started, so
  two at once can overshoot a limit by up to one reply each.
