-- Ledger's shared projects (Ledger 0.46.0, ctx.projects): a project here can stand for a project in
-- Ledger's Projects list, which every module shares. Its name and customer then come from there (kept
-- in step when either changes); its billing rate and its timesheet.io link stay here. Several projects
-- here (several timesheet.io projects) can stand for the same Ledger project.
ALTER TABLE projects ADD COLUMN ledger_project_id bigint;
CREATE INDEX projects_ledger_project_idx ON projects (ledger_project_id) WHERE ledger_project_id IS NOT NULL;
