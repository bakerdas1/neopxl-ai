# SDD ledger — plan: docs/superpowers/plans/2026-12-14-template-revisions.md
Ruling: working on main branch — user's workflow (local main = staging)
Ruling: manual verification (psql/curl/browser) instead of unit tests — feature is DB/UI, no pure logic
Task 1: complete (db.mjs: template_revisions table + index) — verified node --check
Task 2: complete (store.mjs: templateSnapshot/recordRevision/getRevisions/restoreRevision + hook into add/update) — verified 1->10 eviction + restore
Task 3: complete (server.mjs: GET/POST revisions endpoints) — verified curl list + restore
Task 4: complete (templates.html: 2-tab drawer — Template Settings + Revisions with restore) — verified script syntax + served page
Final: fixed Important — restoreRevision no longer double-records (updateTemplate already records); eviction ORDER BY adds id DESC tiebreaker. Verified restore adds exactly 1 revision.
Final: minor (deferred): revision write not atomic with template write (pre-existing non-transactional style)
Final: Ruling: declined "verify_totals/per_page/date_input_format columns missing" — pre-existing, unchanged by this diff
