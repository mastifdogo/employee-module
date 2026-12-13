-- Linking (0.18.0): a timesheet.io project can be linked to a project made in Ledger (its time moves
-- there) or billed to a customer. What timesheet.io calls the project, kept apart from the project's
-- own name: a sync renames the project only while its name is still timesheet.io's.
ALTER TABLE projects ADD COLUMN timesheet_project_name text NOT NULL DEFAULT '';
UPDATE projects SET timesheet_project_name = name WHERE timesheet_project_id IS NOT NULL;
