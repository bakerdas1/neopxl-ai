# Template Groups (Folders) — Design

## Intent
Let users organize templates into single-level folders ("groups") on the
Templates page, without touching template IDs or extraction behavior. A company
can segregate templates by department, or wrap several schemas of one invoice
type (e.g. multiple landing-invoice schemas) under one folder.

## Goals
- One-level folders, each holding many templates.
- Templates page becomes a folder view; ungrouped templates live under
  "Uncategorized".
- "Parent folder" dropdown in the template panel (both New and Edit).
- Group shown as small gray text under the template name in the other lists
  (upload-form picker, tasks filter).
- Bulk actions always available: checkboxes + "Move selected" (dropdown to a
  folder or Uncategorized) + "Delete selected".
- Folder permissions per role: create, read, update (rename), delete.
- Clean, UI-friendly Templates page.

## Non-goals
- No subfolders (one level only).
- No template ID/name changes; no effect on auto-classification or extraction.
- One folder per template (folder semantics, not tags).

## Constraints
- Backward compatible: existing templates start uncategorized.
- Grouping is purely organizational.

## Approaches
- **Chosen**: `template_groups` table + `group_id` column on `templates`.
  Simple, matches "move a template into a folder".
- **Rejected**: many-to-many join table (one template in several folders) —
  contradicts the folder/move model.

## Data model
- `template_groups` (id TEXT PK, name TEXT NOT NULL, created_at BIGINT).
- `templates.group_id` TEXT NULL, references `template_groups.id`. NULL =
  uncategorized.

## Permissions (new)
- `groups.create`, `groups.read`, `groups.update`, `groups.delete`.
- Admin gets all (existing `fullPermissions`). Existing roles backfilled as
  enabled (migration, like the earlier share/report/fields backfill). New roles
  default: read on, create/update/delete off.

## UI

### Templates page (folder view)
- Folders render as sections: a header (name + count + rename + delete) and its
  templates as rows, each with a checkbox.
- An "Uncategorized" section for ungrouped templates.
- A "New Folder" button (gated by `groups.create`).
- A bulk toolbar, always visible: select-all, "Move selected" (dropdown listing
  folders + Uncategorized), "Delete selected". Gated by the relevant permissions.
- Delete folder: if it still has templates, show "move the templates first" and
  block the deletion.

### Template panel (New / Edit)
- "Parent folder" dropdown: "Uncategorized" + the groups.

### Other lists (upload picker, tasks filter)
- Template name, with the group name underneath in small gray text.

## Builder decisions (my calls)
- Rename folder: simple inline/prompt, no separate screen.
- "Delete selected": confirm dialog.
- Polish to match the app's existing look (cards, spacing, green accent),
  following the patterns already used across the other screens.
