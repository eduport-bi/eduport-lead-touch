-- 070 (2026-12-02): a ready-made "Sales call" flag on every Callyzer call (user, 2 Dec 2026: "do 4").
-- Before, every Lead Call Analytics query tested employee_code IN (Sales employees) for each of ~500k calls. Two triggers keep the flag
-- right: one on the call (insert, or a changed employee) and one on the employee (a department change updates that employee's calls).
-- Two partial indexes cover the page's call scans (by date, and by number + date).
--
-- ONE RUN in the Supabase SQL editor (paste the whole file, Run). About 1 minute: the fill writes every call row once (~500k).
-- The indexes are plain CREATE INDEX (the editor cannot run CONCURRENTLY with other statements): while each one builds (a few
-- seconds) new calls cannot be written, reads go on as normal. Safe to run twice: every step checks first.
-- Nothing on the site changes until Lead Call Analytics is switched to the flag (a code change, with the next deploy).

ALTER TABLE callyzer.calls ADD COLUMN IF NOT EXISTS is_sales boolean;

CREATE OR REPLACE FUNCTION callyzer.calls_set_is_sales() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.is_sales := EXISTS (SELECT 1 FROM callyzer.employees e WHERE e.employee_code = NEW.employee_code AND e.department = 'Sales');
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS calls_is_sales ON callyzer.calls;
CREATE TRIGGER calls_is_sales BEFORE INSERT OR UPDATE OF employee_code ON callyzer.calls
FOR EACH ROW EXECUTE FUNCTION callyzer.calls_set_is_sales();

CREATE OR REPLACE FUNCTION callyzer.employees_sync_is_sales() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.department IS DISTINCT FROM OLD.department THEN
    UPDATE callyzer.calls c SET is_sales = (NEW.department = 'Sales')
    WHERE c.employee_code = NEW.employee_code AND c.is_sales IS DISTINCT FROM (NEW.department = 'Sales');
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS employees_is_sales ON callyzer.employees;
CREATE TRIGGER employees_is_sales AFTER INSERT OR UPDATE OF department ON callyzer.employees
FOR EACH ROW EXECUTE FUNCTION callyzer.employees_sync_is_sales();

-- the one-off fill (the triggers keep it right from here)
UPDATE callyzer.calls c SET is_sales = EXISTS (SELECT 1 FROM callyzer.employees e WHERE e.employee_code = c.employee_code AND e.department = 'Sales')
WHERE c.is_sales IS NULL;

CREATE INDEX IF NOT EXISTS calls_sales_time ON callyzer.calls (started_at) WHERE is_sales;
CREATE INDEX IF NOT EXISTS calls_sales_number_time ON callyzer.calls (number_last10, started_at) WHERE is_sales;

ANALYZE callyzer.calls;

-- check: every call has the flag, and the Sales count matches the old test
SELECT count(*) FILTER (WHERE is_sales) AS sales_calls,
       count(*) FILTER (WHERE NOT is_sales) AS other_calls,
       count(*) FILTER (WHERE is_sales IS NULL) AS not_filled,
       count(*) FILTER (WHERE employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales')) AS sales_by_old_test
FROM callyzer.calls;
