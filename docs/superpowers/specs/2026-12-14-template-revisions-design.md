# Template Revision Control — Design

## Intent
Version-control each template: automatically snapshot every save, keep the 10
most recent, and let users view and restore past versions from the Edit
Template popup — so a bad edit can always be rolled back.

## Goals
- A `template_revisions` table storing a full JSON snapshot per save.
- Auto-revision on every save (create and update).
- Max 10 revisions per template; saving the 11th evicts the oldest (FIFO).
- Edit Template popup → 2 tabs: "Template Settings" and "Revisions".
- Revisions tab is informative: revision number, saved date/time, template
  name, a "current" marker, and a Restore action with a clear confirmation.
- Restore rolls back to a snapshot and itself records a new revision (undoable).
- Deleting a template cascades to its revisions.

## Non-goals
- No diffing/merging between revisions — full snapshots only.
- No revision control for anything other than templates.

## Constraints
- Backward compatible: existing templates start with no revisions; the first
  revision is created on their next save.

## Approaches
- **Chosen**: `template_revisions` table with a JSONB `snapshot`. The snapshot
  needs no schema migration when templates gain fields.
- **Rejected**: column-per-field revision table mirroring `templates` — must be
  altered whenever the template schema changes.

## Data model
```sql
CREATE TABLE template_revisions (
  id          TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  snapshot    JSONB NOT NULL,
  created_at  BIGINT NOT NULL
);
CREATE INDEX idx_template_revisions_template ON template_revisions (template_id, created_at DESC);
```

## Behavior
- `addTemplate` and `updateTemplate` each record a revision of the just-saved
  state.
- After insert, keep only the 10 most recent revisions for that template
  (delete older ones by `created_at`).
- Restore: apply a snapshot to the template (via the existing update path),
  then record a new revision so the restore is undoable.

## UI (informative)
- Edit Template drawer gets two tabs: **Template Settings** and **Revisions**.
- Revisions tab lists versions newest-first, each showing: "Revision N" (or
  "Current version" on the newest), the saved date/time in plain language
  (e.g. "14 Dec 2026, 10:30"), the template name at that revision, and a
  **Restore** button.
- Restore opens a confirmation that explains it replaces the current template
  with that version; the restore then appears as the newest revision.
- New Template drawer stays single-tab.

## Builder decisions (my calls)
- The snapshot includes `group_id`, so restoring also restores the folder.
- Revision numbering is derived from order (newest = highest number), not stored.
- A revision stores the template name as part of the snapshot, so the list can
  show what the template was called at each point.
