# Template Revision Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Version-control templates — auto-snapshot every save, keep the 10 most recent per template, and let users view and restore versions from the Edit Template popup.

**Architecture:** A `template_revisions` table with a JSONB `snapshot`. `addTemplate`/`updateTemplate` record a revision; a helper evicts any beyond the 10 newest. Two new endpoints serve the revision list and restore; the Edit Template drawer gains a Revisions tab.

**Tech Stack:** Node.js (ESM), Postgres (`pg`), vanilla JS. Verified manually (curl/psql/browser) like the template-groups work — no pure-logic unit tests apply.

**Spec:** `docs/superpowers/specs/2026-12-14-template-revisions-design.md`

## Global Constraints

- Revision snapshot is the full template state (name, schema, filter, keywords, domain, group_id, verify/drop-summary/date/per-page settings).
- Max 10 revisions per template; the 11th save evicts the oldest.
- Restore is itself recorded as a revision (undoable).
- Deleting a template cascades to its revisions.
- Revisions must be readable to a non-technical user (plain date/time, "Current version" marker, clear Restore confirmation).

## Review Focus

1. A template with zero revisions (never edited since this shipped) must not error on the Revisions tab — show an empty/explainer state.
2. Saving the 11th revision must evict exactly the oldest one, leaving 10.
3. Restoring a revision must update all template fields (including `group_id`) and create a new revision.
4. The Revisions tab must only appear when editing an existing template, not when creating a new one.
5. Restore must be gated by the `templates.edit` permission (server-side), not just hidden in the UI.

---

### Task 1: Data model

**Files:**
- Modify: `db.mjs`

**Interfaces:**
- Produces: table `template_revisions(id TEXT PK, template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE, snapshot JSONB NOT NULL, created_at BIGINT NOT NULL)` + index on `(template_id, created_at DESC)`.

- [ ] **Step 1: Add the `template_revisions` table to the SCHEMA string in `db.mjs`**

Place after the `templates` table/`template_groups` block:
```sql
CREATE TABLE IF NOT EXISTS template_revisions (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  snapshot JSONB NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_template_revisions_template ON template_revisions (template_id, created_at DESC);
```

- [ ] **Step 2: Verify**

Run: `node --check db.mjs` → no errors. Restart staging app, confirm `template_revisions` exists (psql `\d template_revisions`).

- [ ] **Step 3: Commit**

```bash
git add db.mjs
git commit -m "feat(revisions): template_revisions table"
```

---

### Task 2: Store functions

**Files:**
- Modify: `store.mjs`

**Interfaces:**
- Consumes: `template_revisions` table (Task 1); existing `addTemplate`/`updateTemplate`.
- Produces:
  - `recordRevision(templateId)` → inserts a snapshot of the template's current state, evicts beyond the 10 newest. No return.
  - `getRevisions(templateId)` → `Array<{ id, created_at, snapshot }>` newest-first.
  - `restoreRevision(templateId, revisionId)` → applies the snapshot via `updateTemplate`, then `recordRevision`; returns the updated template or null.

- [ ] **Step 1: Add a `templateSnapshot(row)` helper + `recordRevision`**

`templateSnapshot` maps a `templates` row to camelCase: `{ name, schema, filter, keywords, domain, groupId, verifyCoverage, verifyTotals, perPage, dropSummaryRows, dateFormat, dateInputFormat }`.
`recordRevision(templateId)`: `SELECT * FROM templates WHERE id=$1`; insert `{ id: 'rev_'+randomHex, template_id, snapshot: templateSnapshot(row), created_at: Date.now() }`; then evict:
```sql
DELETE FROM template_revisions
WHERE template_id = $1 AND id IN (
  SELECT id FROM template_revisions WHERE template_id = $1
  ORDER BY created_at DESC OFFSET 10
);
```

- [ ] **Step 2: Hook `recordRevision` into `addTemplate` and `updateTemplate`**

At the end of each (after the INSERT/UPDATE returns a row), `await recordRevision(row.id)`.

- [ ] **Step 3: Add `getRevisions` and `restoreRevision`**

`getRevisions`: `SELECT id, snapshot, created_at FROM template_revisions WHERE template_id=$1 ORDER BY created_at DESC` → `{ id, created_at, snapshot }`.
`restoreRevision(templateId, revisionId)`: fetch the snapshot; `await updateTemplate(templateId, snapshot)`; if updated, `await recordRevision(templateId)`; return the updated template.

- [ ] **Step 4: Verify**

Run: `node --check store.mjs`. One-off script on staging DB: create a template (revision 1 exists), update it 11 times (only 10 revisions remain), restore the oldest (template reverts + new revision).

- [ ] **Step 5: Commit**

```bash
git add store.mjs
git commit -m "feat(revisions): record/list/restore template revisions"
```

---

### Task 3: Server endpoints

**Files:**
- Modify: `server.mjs`

**Interfaces:**
- Consumes: `getRevisions`, `restoreRevision` (Task 2).
- Produces:
  - `GET /api/templates/:id/revisions` (perm `templates.view`) → `[{ id, created_at, name, groupId, ... }]`
  - `POST /api/templates/:id/revisions/:revId/restore` (perm `templates.edit`) → updated template or 404.

- [ ] **Step 1: Add the two endpoints**

Import `getRevisions`, `restoreRevision` into the server. Add before the template `/clone` route:
- `GET /api/templates/:id/revisions` → `authWithPerm(req,res,'templates.view')`; return `await getRevisions(id)` (map each snapshot to include a lightweight `name`/`created_at` for the UI).
- `POST /api/templates/:id/revisions/:revId/restore` → `authWithPerm(req,res,'templates.edit')`; `restoreRevision(id, revId)`; 200/404.

- [ ] **Step 2: Verify**

Run: `node --check server.mjs`. `curl` both endpoints against staging: list returns the revisions; restore reverts the template and appends a revision.

- [ ] **Step 3: Commit**

```bash
git add server.mjs
git commit -m "feat(revisions): revision list + restore endpoints"
```

---

### Task 4: Edit Template drawer — Revisions tab

**Files:**
- Modify: `pages/templates.html`

**Interfaces:**
- Consumes: `GET /api/templates/:id/revisions`, `POST /api/templates/:id/revisions/:revId/restore`, `window.PERMS['templates.edit']`.
- Produces: the two-tab Edit Template drawer on `/templates`.

- [ ] **Step 1: Add the tab bar and wrap the existing form**

In the template drawer, add a tab header (Template Settings / Revisions) and wrap the current form fields in a "Template Settings" tab container. Add a "Revisions" tab container (`<div id="revList">`) that is empty by default. Show the tab bar only when editing (hide it in `openTplModal`).

- [ ] **Step 2: Load and render revisions**

When `editTpl(id)` runs, fetch `/api/templates/:id/revisions` and render the Revisions tab: newest-first, each row shows "Revision N" (or "Current version" on the newest), a plain-language date/time, the snapshot's `name`, and a **Restore** button (shown only if `templates.edit`). An empty list shows an explainer ("No revisions yet — they're saved automatically each time you edit").

- [ ] **Step 3: Wire Restore**

Restore confirms ("Restore to Revision N? This replaces the current template with the version saved on <date>. You can undo it afterward."), then POSTs the restore endpoint, refreshes the revisions list, and reloads the template (so the settings form reflects the restored values).

- [ ] **Step 4: Verify (browser on staging)**

Edit a template → Revisions tab lists versions with dates and Restore; restore reverts the form and adds a "Current version" entry; New Template has no tab bar.

- [ ] **Step 5: Commit**

```bash
git add pages/templates.html
git commit -m "feat(revisions): Revisions tab in Edit Template drawer"
```
