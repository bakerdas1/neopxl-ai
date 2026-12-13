# Template Groups (Folders) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Organize templates into single-level folders ("groups") on the Templates page, with per-role folder permissions, bulk actions, and a "Parent folder" field on templates — without changing template IDs or extraction.

**Architecture:** A new `template_groups` table and a nullable `group_id` column on `templates` (one folder per template). Store functions and REST endpoints mirror the existing template/template CRUD; the Templates page becomes a folder view. Grouping is purely organizational — auto-classification and extraction are untouched.

**Tech Stack:** Node.js (ESM), Postgres (`pg`), vanilla JS in the HTML pages. Tests via `node --test test/` (unit tests only for pure logic; this feature is DB/UI and is verified manually like the recent email/report/permissions work).

**Spec:** `docs/superpowers/specs/2026-12-13-template-groups-design.md`

## Global Constraints

- Template IDs (`np_XXX`) and names never change; grouping has no effect on classification/extraction.
- One level only — no subfolders.
- One folder per template (folder semantics, not tags).
- Existing templates stay uncategorized on upgrade.
- Permissions follow the existing `PERMISSION_KEYS` / `authWithPerm` / `window.PERMS` pattern; admin (role 1) bypasses all.
- IDs: group id = `grp_` + `crypto.randomBytes(6).toString('hex')`.

## Review Focus

1. A group name that is blank or already taken should be rejected with a clear error (server-side).
2. Deleting a non-empty folder must be blocked with "move the templates first" — both client-side (no API call) and server-side (409).
3. "Move selected" to "Uncategorized" must set `group_id` to NULL (not a string), so it truly leaves all folders.
4. "Delete selected" bulk must confirm first and delete only the checked templates.
5. The upload picker / tasks filter must not crash or mislabel templates that have no group (show no group line).

---

### Task 1: Data model + permissions

**Files:**
- Modify: `db.mjs` (SCHEMA string + initDb)
- Modify: `permissions.mjs` (`PERMISSION_KEYS`, `permissionLabel`, `defaultPermissions`)

**Interfaces:**
- Produces: table `template_groups(id TEXT PK, name TEXT NOT NULL, created_at BIGINT)`; column `templates.group_id TEXT NULL`; permission keys `groups.create`, `groups.read`, `groups.update`, `groups.delete`.

- [ ] **Step 1: Add `template_groups` table and `templates.group_id` column to the SCHEMA string in `db.mjs`**

Add after the `templates` ALTER TABLE lines:
```sql
CREATE TABLE IF NOT EXISTS template_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at BIGINT
);
ALTER TABLE templates ADD COLUMN IF NOT EXISTS group_id TEXT;
```

- [ ] **Step 2: Add the four permission keys to `permissions.mjs`**

In `PERMISSION_KEYS`, append after `templates.delete` (before `schemas`):
`'groups.create', 'groups.read', 'groups.update', 'groups.delete'`.
In `permissionLabel`, add: `groups.create` → `'Folders — create'`, `groups.read` → `'Folders — view'`, `groups.update` → `'Folders — rename'`, `groups.delete` → `'Folders — delete'`.
In `defaultPermissions()`, change the predicate so `groups.read` defaults on: add `|| k.endsWith('.read')` alongside the existing `.view`/`fields.` checks.

- [ ] **Step 3: Backfill existing non-admin roles in `db.mjs`**

Extend the existing `migrateRolePermissions()` JSON object so it also sets `groups.create`, `groups.read`, `groups.update`, `groups.delete` via the same `COALESCE(permissions->'…', 'true'::jsonb)` pattern (all default enabled).

- [ ] **Step 4: Verify**

Run: `node --check db.mjs && node --check permissions.mjs` → no errors.
Run on staging DB: restart the app, then confirm `template_groups` exists and `templates.group_id` exists (psql `\d templates`), and `roles.permissions` now carries the four `groups.*` keys.

- [ ] **Step 5: Commit**

```bash
git add db.mjs permissions.mjs
git commit -m "feat(groups): template_groups table + group_id + folder permissions"
```

---

### Task 2: Store functions

**Files:**
- Modify: `store.mjs`

**Interfaces:**
- Consumes: `template_groups` table + `templates.group_id` (Task 1).
- Produces:
  - `getGroups() → Array<{ id, name, created_at, templateCount }>`
  - `addGroup(name) → { id, name, created_at }` (rejects blank; throws on duplicate name)
  - `updateGroup(id, { name }) → group | null`
  - `deleteGroup(id) → { deleted: true } | { blocked: true, count: number }`
  - `getTemplates()` now returns each template with `groupId` (from `group_id`, null when uncategorized).

- [ ] **Step 1: Implement `getGroups`, `addGroup`, `updateGroup`, `deleteGroup`**

`getGroups`: `SELECT g.*, (SELECT COUNT(*)::int FROM templates t WHERE t.group_id = g.id) AS template_count FROM template_groups g ORDER BY g.created_at ASC, g.id ASC`, mapped to `{ id, name, created_at, templateCount }`.
`addGroup(name)`: trim; throw if blank; `INSERT ... ON CONFLICT`/pre-check for duplicate name; id `grp_` + `crypto.randomBytes(6).toString('hex')`.
`updateGroup(id, {name})`: trim; update name; return row or null.
`deleteGroup(id)`: `SELECT COUNT(*) FROM templates WHERE group_id = $1`; if `> 0` return `{ blocked: true, count }`, else `DELETE` and return `{ deleted: true }`.

- [ ] **Step 2: Return `groupId` from `getTemplates`**

Add `groupId: t.group_id || null` to the mapped object in `getTemplates()` (the `SELECT *` already picks up the new column).

- [ ] **Step 3: Accept `group_id` in `addTemplate` and `updateTemplate`**

`addTemplate`: include `group_id` (from `template.group_id || null`) in the INSERT column list.
`updateTemplate`: add `group_id` to the update `map` so `updates.group_id` is written (allowing null to un-file).

- [ ] **Step 4: Verify**

Run: `node --check store.mjs`. Then a one-off script (or `psql`) to call `getGroups`/`addGroup`/`deleteGroup` on the staging DB and confirm empty-group delete returns `{ deleted: true }` and non-empty returns `{ blocked: true, count }`.

- [ ] **Step 5: Commit**

```bash
git add store.mjs
git commit -m "feat(groups): group CRUD + group_id on templates"
```

---

### Task 3: Server endpoints

**Files:**
- Modify: `server.mjs`

**Interfaces:**
- Consumes: store functions from Task 2.
- Produces:
  - `GET /api/groups` (perm `groups.read`) → `[{ id, name, created_at, templateCount }]`
  - `POST /api/groups` (perm `groups.create`) → `{ id, name, created_at }`
  - `PUT /api/groups/:id` (perm `groups.update`) → group or 404
  - `DELETE /api/groups/:id` (perm `groups.delete`) → `{ success: true }` or 409 `{ error: 'Move the templates first' }`
  - `/api/templates` POST/PUT already pass the whole body to `addTemplate`/`updateTemplate`, so `group_id` flows through unchanged.

- [ ] **Step 1: Add `/api/groups` GET and POST**

GET: `authWithPerm(req, res, 'groups.read')`; return `await getGroups()`.
POST: `authWithPerm(req, res, 'groups.create')`; parse `{ name }`; `addGroup(name)`; 400 on error.

- [ ] **Step 2: Add `/api/groups/:id` PUT and DELETE**

PUT: `authWithPerm(req, res, 'groups.update')`; `updateGroup(id, { name })`; 200/404.
DELETE: `authWithPerm(req, res, 'groups.delete')`; `deleteGroup(id)`; if `blocked` return `sendJSON(res, 409, { error: 'Move the templates first' })`, else 200/404.

- [ ] **Step 3: Verify**

Run: `node --check server.mjs`. Then `curl` the four endpoints (as admin) against staging: create, list, rename, delete-empty → success; create a group, file a template into it, delete → 409.

- [ ] **Step 4: Commit**

```bash
git add server.mjs
git commit -m "feat(groups): /api/groups endpoints"
```

---

### Task 4: Templates page — folder view + bulk actions

**Files:**
- Modify: `pages/templates.html`

**Interfaces:**
- Consumes: `GET /api/templates` (each has `groupId`), `GET/POST/PUT/DELETE /api/groups`, `PUT/DELETE /api/templates/:id`, `window.PERMS` (`templates.*`, `groups.*`).
- Produces: the folder view UI on `/templates`.

- [ ] **Step 1: Render folders (groups as sections + "Uncategorized")**

Fetch groups and templates; partition templates by `groupId` (null → "Uncategorized"). Render each group as a section header (name + templateCount + Rename/Delete buttons gated by `groups.update`/`groups.delete`) with its templates as rows; render "Uncategorized" the same way. Each template row keeps Clone/Edit/Delete gated by the existing `templates.*` permissions.

- [ ] **Step 2: Add "New Folder" button and rename/delete**

"New Folder" (gated `groups.create`) prompts for a name, POSTs, re-renders. Rename prompts, PUTs, re-renders. Delete: if the group's `templateCount > 0`, show error "Move the templates first" and stop (no API call); else confirm, DELETE, re-render.

- [ ] **Step 3: Add always-visible bulk toolbar**

A toolbar above the list with: select-all checkbox, "Move selected" (dropdown of groups + "Uncategorized"), "Delete selected". Each template row has a checkbox. "Move selected" PUTs each checked template with `group_id` (null for Uncategorized). "Delete selected" confirms, then DELETEs each checked template. Gate the toolbar by `templates.edit`/`templates.delete`/`groups.*` as appropriate; keep it visible even for empty folders.

- [ ] **Step 4: Add "Parent folder" dropdown to the template panel**

In the New/Edit template drawer, add a `select` ("Parent folder") populated with "Uncategorized" + the groups; on save include `group_id` (empty → null). On edit, preselect from the template's `groupId`.

- [ ] **Step 5: Verify (browser on staging)**

Create a folder; create/move templates into it; verify uncategorized section, bulk move/delete, parent-folder dropdown, and delete-folder block on non-empty. Confirm empty folders still show the bulk toolbar.

- [ ] **Step 6: Commit**

```bash
git add pages/templates.html
git commit -m "feat(groups): folder view + bulk actions on Templates page"
```

---

### Task 5: Group label in other lists

**Files:**
- Modify: `pages/tasks.html`

**Interfaces:**
- Consumes: `GET /api/templates` (each has `groupId`) and the groups list (`GET /api/groups`).
- Produces: template name with group name as small gray text underneath, in the upload-form "Template" dropdown and the Tasks "Template" filter.

- [ ] **Step 1: Show group under template name in the picker and filter**

In both the upload-form template `select` and the task filter template options, append the group name (from a `groupId → group name` map) under each template's name in small gray text. Templates with no group show no group line.

- [ ] **Step 2: Verify (browser on staging)**

Open the upload form and the tasks filter; confirm grouped templates show their group underneath, ungrouped ones don't.

- [ ] **Step 3: Commit**

```bash
git add pages/tasks.html
git commit -m "feat(groups): show group under template name in picker and filter"
```

---

### Task 6: Permission labels in Roles UI

**Files:**
- Modify: `pages/settings.html`

**Interfaces:**
- Consumes: `roleKeys` from `GET /api/roles` (already includes the new keys).
- Produces: the four folder permissions as labeled checkboxes in the role edit modal.

- [ ] **Step 1: Add the four labels to `PERM_LABELS`**

Add `'groups.create':'Folders — create'`, `'groups.read':'Folders — view'`, `'groups.update':'Folders — rename'`, `'groups.delete':'Folders — delete'`. Update `defaultRolePerms()` so `groups.read` is checked by default (extend the predicate with `.endsWith('.read')`).

- [ ] **Step 2: Verify (browser on staging)**

Open Settings → Roles → Edit a role; confirm the four folder permissions appear with correct labels and `Folders — view` is checked by default on a new role.

- [ ] **Step 3: Commit**

```bash
git add pages/settings.html
git commit -m "feat(groups): folder permission labels in Roles UI"
```
