# Task Sharing — Design

Date: 2026-12-08
Status: proposed (awaiting approval)

## Intent / why

Users process documents into "tasks" (rows in `jobs`). Today a task is visible
only to its owner, the owner's admin, and (implicitly) system jobs. Users want to
hand a single task to a colleague in the same company without exposing anything
else: Baker shares one task to Amir, Amir opens it and sees the result, but Amir
can never re-run or delete it — even if his role grants those permissions.

## Goals

- An owner can share one task to one or more users in their **same company** via a
  checkbox popup.
- Recipients see a new **"Shared with me"** tab on the Tasks page listing exactly
  the tasks shared to them.
- Recipients can open a shared task and view everything about it (JSON, Markdown,
  CSV, source file, meta).
- Recipients **cannot** re-run or delete a shared task — regardless of role
  permissions. Only the owner (or an admin) can re-run/delete.
- Sharing is idempotent: sharing to someone already shared is a no-op.
- Each share records **who shared it and when**, and that is shown to the recipient.
- Deleting a task removes its shares (nothing dangles).

## Non-goals

- No un-share / revoke. Share once, it lasts until the task is deleted.
- No cross-company sharing.
- No "share everything", workspace, or folder-level sharing.
- No sharing of templates, schemas, or any entity other than tasks.
- No edit/write access for recipients — view only.

## Anti-goals (failure even if it technically works)

- A recipient managing to re-run or delete a shared task (data loss / security).
- Any user seeing a task from another company.
- Own tasks and shared tasks bleeding into the wrong tabs: shared tasks must not
  appear under "Data Extraction" / "Schema Generation", and own tasks must not
  appear under "Shared with me".

## Constraints

- Same-company only.
- PostgreSQL + vanilla HTML/CSS/JS (server-rendered pages).
- The existing role/permission system stays as-is; sharing is **orthogonal** to
  it. Reaching the Tasks page still requires `tasks.view`. No new permission key.
- Only the task **owner** may share. Admin may share tasks they own; admin keeps
  its existing ability to re-run/delete any task (unchanged behavior).
- Owner is `jobs.user_id === currentUser.id`.

## Approach

**Chosen: Approach B — a separate `job_shares` table.**

Approach A (a JSONB `shared_with` array on `jobs`) was considered and rejected:
it would be less code, but the user prefers the clean relational model. A separate
table also makes the "shared with me" query a plain index-backed join.

## Data model

New table (add to the idempotent `SCHEMA` string in `db.mjs`, which runs on every
boot via `initDb`):

```sql
CREATE TABLE IF NOT EXISTS job_shares (
  job_id TEXT NOT NULL,
  shared_with_user_id TEXT NOT NULL,
  shared_by_user_id TEXT,
  created_at BIGINT,
  PRIMARY KEY (job_id, shared_with_user_id)
);
CREATE INDEX IF NOT EXISTS idx_job_shares_user ON job_shares(shared_with_user_id);
```

- Composite primary key gives idempotent inserts (`ON CONFLICT DO NOTHING`).
- No `ON DELETE CASCADE` dependency is relied on: `deleteJob` deletes shares
  explicitly (the existing `jobs`/`users` tables are not cascading either).

## Store changes (`store.mjs`)

- `shareJob(jobId, userIds)` — `INSERT ... ON CONFLICT DO NOTHING` one row per
  target user. Ownership/company validation happens at the route layer.
- `getJobShares(jobId)` — the users a task is currently shared with (join `users`,
  only `active` users), for the popup's already-shared state.
- `getSharedJobCards(userId, companyId, limit, offset, filter)` — cards for tasks
  shared to `userId`, newest first, reusing `buildJobFilterClause` for
  search/status/template/date. Shared rows are filtered to those whose **owner is
  still in the viewer's company** (join the owner's `users` row and compare
  `company_id` to `companyId`; a null viewer company yields no shared tasks).
- `getSharedJobCounts(userId, companyId, filter)` — `{ total, filteredTotal }`:
  `total` is the unfiltered shared count (feeds the `sharedCount` badge),
  `filteredTotal` feeds `hasMore` for the shared view. Same company re-check as above.
- **`getJobs(userId, isAdmin, { includeShared = false, companyId } )`** — gains an
  explicit `includeShared` flag. When true, non-admin additionally returns tasks
  shared to the user (own + system + shared-with-me), with the same company
  re-check as the shared-scoped functions (owner still in the viewer's company).
  The detail/data/csv, file, delete and re-run routes pass `includeShared: true`
  (recipients can *view*; delete/re-run then 403 on the ownership guard).
  Everything else — including `GET /api/stats/templates`, which also calls
  `getJobs` — stays own-only by leaving the flag off.
- `getJobCards` / `getJobCounts` / `getRecentJobs` / `getStats` stay **own-scoped**
  (unchanged), so shared tasks never leak into the own tabs or the dashboard.
- `deleteJob(id)` — also `DELETE FROM job_shares WHERE job_id = $1`.
- `deleteUser(id)` — also remove `job_shares` rows referencing that user
  (`shared_with_user_id = $1` or `job_id IN (SELECT id FROM jobs WHERE user_id = $1)`).

## API changes (`server.mjs`)

- `GET /api/tasks` — accept `view=shared`. When set, `jobs` and `hasMore` come from
  the shared scope; otherwise current own-scoped behavior. The response is always
  `{ jobs, total, schemaCount, sharedCount, hasMore }`, where:
  - `total`, `schemaCount` always describe the caller's **own** tasks (Data
    Extraction + Schema Generation badges), unchanged from today.
  - `sharedCount` is the **unfiltered** count of tasks shared to the caller (the
    "Shared with me" tab badge), stable regardless of active tab or filters.
  - `hasMore` reflects the active scope's filtered pagination (own or shared).
- `GET /api/users/shareable` — other **active** users in the caller's company,
  `{ id, first_name, last_name, email }`, excluding self. Auth + `tasks.view`.
  Empty when the caller has no `company_id`. (Does not leak the admin-only user list.)
- `POST /api/tasks/:id/share` — body `{ userIds: string[] }`. Auth + `tasks.view`.
  Ownership check: caller must own the task (`job.userId === user.id`; no admin
  exception). Validate each target: exists, active, same `company_id` as owner,
  not the owner. Insert shares. Return `{ success, shared: [{id, name, email}] }`.
- `GET /api/tasks/:id/shares` — current shares for a task, for the popup's
  pre-checked state. Owner (or viewer) read-only.
- **Ownership guard** added to:
  - `DELETE /api/tasks/:id` — after finding the job: if `!isAdmin(user) &&
    job.userId !== user.id` → `403 "Only the task owner can delete this task"`.
  - `POST /api/tasks/:id/rerun` — same guard → `403 "Only the task owner can
    re-run this task"`.
  This is what makes "shared user can't re-run/delete even with permission" hold.

## Frontend

**`pages/tasks.html`**
- Add a third tab **"Shared with me"** (`id="tabShared"`) in `.tasks-tabs-left`.
- `activeTab` gains `'shared'`; `currentFilterParams()` emits `view=shared` (not
  `tab=schema`) for that tab. Existing search/status/template/date filters keep
  applying to the shared list.
- `updateTabCounts` also renders the shared badge from `d.sharedCount`.
- Shared-tab empty state: "No tasks shared with you yet".
- Card shows "Shared by {who} · {date}" (from the share record) under the owner
  name, and the shared-tab empty state reads "No tasks shared with you yet".

**`pages/task-details.html`**
- Add a **Share** button in the topbar, shown only for the owner
  (`job.userId === currentUser.id`).
- Share popup (modal): checkbox list from `GET /api/users/shareable`, pre-checked
  with already-shared ids from `GET /api/tasks/:id/shares` (checked + disabled, since
  there's no un-share), submit to `POST /api/tasks/:id/share`, then show success.
- Ownership gating for Re-run/Delete: hide both when not the owner, even if
  `tasks.rerun`/`tasks.delete` are granted. Read `currentUser.id` from
  `localStorage.neopxl_user` (already used elsewhere).
- For a non-owner viewing a shared task, a "Shared with you by {who} on {date}"
  meta row appears (from the recipient's own share record).

**`layout.html`** — no sidebar change; Tasks stays one link gated by `tasks.view`.

## Permissions

No new permission key. Owners share freely; recipients only need `tasks.view` to
reach the page. The server-side ownership guard overrides any `tasks.rerun` /
`tasks.delete` the recipient might hold.

## Edge cases (decided)

- Share to self → rejected (excluded from list, validated server-side).
- Cross-company target → rejected server-side.
- Target archived/deleted later → share row remains but is invisible (recipient
  can't log in; `getJobShares` only returns active users).
- **Company reassignment after a share** → re-checked at read time: if the
  recipient (or owner) is moved so they're no longer in the same company, the
  shared task stops appearing for the recipient. This holds the "never cross
  company" anti-goal for stale shares.
- Owner with no company → share list empty; server rejects non-matching company.
- Sharing an in-progress or schema-generation task → allowed; re-run of a
  schema-generation task remains blocked as it is today.

## Left to the builder

- Exact SQL column list/join shape for `getSharedJobCards` and the `getJobs`
  shared union.
- Exact placement/styling of the Share button, popup, "Shared" pill, and
  "Shared by" indicator.
- Whether to show the "Shared with me" tab for admins (recommended: show for all,
  listing tasks explicitly shared to that user).
- Tests: add coverage for the share endpoint, the ownership guard on re-run/delete,
  and cross-company rejection (see `test/`, `npm test`).
