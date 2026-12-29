-- Sign in with ICKU (2026-12-29): ICKU names a person by EP number, never by e-mail. An account is opened by ICKU when its
-- employee_number matches the EP number ICKU sends. Accounts without one keep signing in with e-mail and password only.
-- Small table, adds one empty column and one index: no rewrite, no long lock. Rollback: 084_rollback.sql.
ALTER TABLE app_auth.users ADD COLUMN IF NOT EXISTS employee_number text;
ALTER TABLE app_auth.users DROP CONSTRAINT IF EXISTS users_employee_number_shape;
ALTER TABLE app_auth.users ADD CONSTRAINT users_employee_number_shape CHECK (employee_number IS NULL OR employee_number ~ '^EP[0-9]+$');
CREATE UNIQUE INDEX IF NOT EXISTS users_employee_number_key ON app_auth.users (employee_number) WHERE employee_number IS NOT NULL;
