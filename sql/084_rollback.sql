-- Undo 084_icku_sign_in.sql. Deploy the code without ICKU sign-in first: the app reads this column once it is deployed.
DROP INDEX IF EXISTS app_auth.users_employee_number_key;
ALTER TABLE app_auth.users DROP CONSTRAINT IF EXISTS users_employee_number_shape;
ALTER TABLE app_auth.users DROP COLUMN IF EXISTS employee_number;
