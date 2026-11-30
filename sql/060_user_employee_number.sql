-- 060 (2026-11-30): the Salesforce user's Employee Number (EP1234), the same code Callyzer uses for its staff, so a call can be tied to
-- the lead's owner ("Calls by: Lead owner" on Lead Call Analytics). The user sync (sync/src/objects.ts) now reads EmployeeNumber; this
-- adds the column. Existing users were filled once from Salesforce on 2026-11-30 (the sync only re-reads users that change).
ALTER TABLE salesforce."user" ADD COLUMN IF NOT EXISTS employeenumber text;
CREATE INDEX IF NOT EXISTS user_employeenumber ON salesforce."user" (upper(btrim(employeenumber)));
