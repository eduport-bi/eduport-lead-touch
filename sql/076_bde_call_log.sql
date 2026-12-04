-- 076 (2026-12-04): BDE activity check 2 becomes the exact reverse of check 1 (user, 4 Dec 2026), counted per CALL:
--   check 1 = for every Salesforce action, was there a Callyzer call by that BDE to the lead earlier the same day;
--   check 2 = for every Callyzer call, did that BDE log anything on the lead in Salesforce later the same day.
-- One row = one call. The page counts them once per lead, per BDE, per day (user, 4 Dec 2026), grouping in the API.
--   A call = an outgoing Sales call, connected or not. Incoming calls are not logged in Salesforce, so they do not count (user, 4 Dec 2026).
--   Logged = a task (any, with or without a reason), a stage change or an IC status change by the same BDE on a lead with that number,
--            the same IST day, at or after the call. A log up to 1 minute before the call also counts: the phone and
--            Salesforce clocks differ by seconds, and most such logs sit within a minute of the call start (user, 4 Dec 2026). As in check 1, several calls can share one log (and several actions one call).
-- New name beside the old analytics.mv_bde_call_days, so the live Worker keeps working until the deploy.
-- PART A (now): build the view. About a minute, the size of the nightly mv_bde_call_days refresh. Re-runnable (drops its own view first).
-- PART B (with "deploy", after the Worker is live): refresh_all refreshes the new view in place of the old one; the old view is dropped.
-- Rollback: before PART B, DROP MATERIALIZED VIEW analytics.mv_bde_call_log. After it, re-run sql/062's mv_bde_call_days chunks and put
--   the name back in refresh_all.

-- ===== PART A =====
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_bde_call_log;
@@
CREATE MATERIALIZED VIEW analytics.mv_bde_call_log AS
WITH s AS (SELECT upper(btrim(employee_code)) AS code FROM callyzer.employees WHERE department = 'Sales' GROUP BY 1),
sl AS (SELECT s.code FROM s WHERE s.code IN (SELECT upper(btrim(u.employeenumber)) FROM salesforce."user" u WHERE u.employeenumber IS NOT NULL)),
lp AS (SELECT DISTINCT l.phone_key FROM analytics.mv_lead_lite l WHERE l.phone_valid),
-- each BDE's Salesforce activity per lead number and day: the first and the last of each kind
sf AS (
  SELECT upper(btrim(u.employeenumber)) AS code, l.phone_key, (e.at AT TIME ZONE 'Asia/Kolkata')::date AS day,
         min(e.at) AS first_at, max(e.at) AS last_at,
         max(e.at) FILTER (WHERE e.kind = 'task') AS last_task, max(e.at) FILTER (WHERE e.kind = 'stage') AS last_stage,
         max(e.at) FILTER (WHERE e.kind = 'ic') AS last_ic
  FROM salesforce.bde_events e JOIN salesforce."user" u ON u.id = e.actor_id JOIN analytics.mv_lead_lite l ON l.lead_id = e.lead_id AND l.phone_valid
  WHERE upper(btrim(u.employeenumber)) IN (SELECT code FROM sl)
  GROUP BY 1, 2, 3)
SELECT k.call_id, upper(btrim(k.employee_code)) AS code, k.number_last10 AS phone_key, (k.started_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
       k.started_at, k.call_type, k.is_connected AS connected,
       COALESCE(sf.last_at >= k.started_at - interval '1 minute', false) AS logged,
       COALESCE(sf.last_task >= k.started_at - interval '1 minute', false) AS logged_task,
       COALESCE(sf.last_stage >= k.started_at - interval '1 minute', false) AS logged_stage,
       COALESCE(sf.last_ic >= k.started_at - interval '1 minute', false) AS logged_ic,
       COALESCE(sf.first_at < k.started_at - interval '1 minute', false) AS logged_before   -- something logged that day, over a minute before this call
FROM callyzer.calls k JOIN lp ON lp.phone_key = k.number_last10
LEFT JOIN sf ON sf.code = upper(btrim(k.employee_code)) AND sf.phone_key = k.number_last10 AND sf.day = (k.started_at AT TIME ZONE 'Asia/Kolkata')::date
WHERE k.call_type = 'OUTGOING'
  AND upper(btrim(k.employee_code)) IN (SELECT code FROM sl);
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_bde_call_log_pk ON analytics.mv_bde_call_log (call_id);
@@
CREATE INDEX IF NOT EXISTS mv_bde_call_log_day ON analytics.mv_bde_call_log (day);
@@
GRANT SELECT ON analytics.mv_bde_call_log TO metabase_ro;

-- ===== PART B (with "deploy"; run 4 Dec 2026 after Worker 1931ce25) =====
-- @@
-- DO $$
-- DECLARE d text;
-- BEGIN
--   d := pg_get_functiondef('analytics.refresh_all(boolean)'::regprocedure);
--   d := replace(d, '''analytics.mv_bde_call_days''', '''analytics.mv_bde_call_log''');
--   IF (length(d) - length(replace(d, 'mv_bde_call_log', ''))) / length('mv_bde_call_log') <> 1 THEN RAISE EXCEPTION 'refresh_all: mv_bde_call_log not listed exactly once'; END IF;
--   EXECUTE d;
-- END $$;
-- @@
-- DROP MATERIALIZED VIEW IF EXISTS analytics.mv_bde_call_days;
