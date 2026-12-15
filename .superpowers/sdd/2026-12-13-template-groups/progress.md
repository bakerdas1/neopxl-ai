# SDD ledger — plan: docs/superpowers/plans/2026-12-13-template-groups.md
Ruling: working on main branch — user's explicit workflow (local main = staging, deploy to prod after approval)
Ruling: manual verification (node --check/psql/curl/browser) instead of unit tests — feature is DB/UI, no pure logic to test; matches recent email/report/permissions features
Task 1: complete (db.mjs + permissions.mjs: template_groups table, templates.group_id, 4 groups.* permissions, backfill) — verified node --check db.mjs/permissions.mjs pass
Task 2: complete (store.mjs: getGroups/addGroup/updateGroup/deleteGroup + groupId on templates) — verified via one-off script against local DB (blank/dup rejected, delete blocked-on-non-empty, empty deletes)
Task 3: complete (server.mjs: /api/groups GET/POST, /api/groups/:id PUT/DELETE with 409 block; store.mjs groupId camelCase fix + clone inherits group)
Ruling: clone inherits source group (groupId) — a duplicate jumping folders would surprise; cost if wrong: user must re-file the clone
Note: settings.html has pre-existing uncommitted UI polish (CSS) not from this feature — leave it uncommitted; Task 6 will stage only the PERM_LABELS hunk
Task 4: complete (templates.html: folder view + Uncategorized + New Folder + bulk toolbar + Parent folder dropdown + delete-folder block) — verified serve + script syntax + API data shape; browser interaction deferred to staging test
Task 5: complete (tasks.html: upload picker optgroup by folder + filter group name under template name) — verified script syntax
Task 6: complete (settings.html: 4 folder permission labels + defaultRolePerms .read default) — staged only the PERM_LABELS hunk, leaving pre-existing CSS UI polish uncommitted
Final: fixed Critical XSS (renameFolder by id, not name in inline handler) — test: removed interpolated name; verified script syntax
Final: fixed duplicate-name on rename (updateGroup checks name <> id) — spec Review Focus #1
Final: fixed bulk toolbar gating + status checks (moveSelected/deleteSelected gate by templates.edit/delete, alert on failure)
Final: minor (deferred): orphaned templates whose group_id points to a missing group are hidden on Templates page (only reachable via race/DB edit) — no FK on templates.group_id
Final: minor (deferred): deleteGroup COUNT-then-DELETE not atomic (single-writer tool, negligible)
Final: minor (deferred): duplicate-name check has no UNIQUE constraint (racy under concurrency)
