-- 071 (2026-12-02): BDE checks rebuilt for recent days only during the day (user, 2 Dec 2026: "do 3").
-- analytics.mv_bde_checks rebuilt all 1.2M Salesforce actions on every sync (~10 of the 19 minutes; the CONCURRENTLY diff on top).
-- A check reads only the calls made THE SAME DAY as the action, so an older action's result does not change once its day's calls
-- are in. Now:
--   * analytics.v_bde_checks_src = the same definition as a plain view (the rows a rebuild would produce);
--   * analytics.mv_bde_checks becomes a TABLE with the same name, columns and indexes (the site reads it unchanged);
--   * analytics.refresh_bde_checks(full): full = every action (the 06:00 run, so later fixes such as an Employee Number set in
--     Salesforce reach older actions); otherwise only actions of the last 7 days are replaced (daytime syncs). One transaction:
--     readers see the old rows until it commits.
--   * refresh_all(p_full boolean DEFAULT true): the sync passes its nightly flag; mv_bde_checks goes through refresh_bde_checks.
--
-- PART A (safe at any time): the view, a side copy of the table, the function. Nothing the site reads changes.
-- PART B (with "deploy", together with the sync change that passes the flag): swap the table in, replace refresh_all.

-- ======================= PART A
CREATE OR REPLACE VIEW analytics.v_bde_checks_src AS
WITH s AS (
  SELECT upper(btrim(employees.employee_code)) AS code FROM callyzer.employees WHERE employees.department = 'Sales' GROUP BY 1
), ev AS (
  SELECT e.id, e.kind, e.lead_id, e.old_value, e.new_value, e.at,
         upper(btrim(u.employeenumber)) AS code,
         (upper(btrim(u.employeenumber)) IN (SELECT s.code FROM s)) AS linked,
         COALESCE(u.userrole_name, '') ILIKE '%administrator%' OR COALESCE(u.profile_name, '') ILIKE '%administrator%' AS is_admin,
         CASE WHEN l.phone_valid THEN l.phone_key ELSE NULL END AS phone_key,
         ((e.at AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata') AS day_start,
         CASE
           WHEN e.kind = 'stage' AND e.new_value = 'Converted' THEN NULL
           WHEN e.kind = 'stage' AND e.old_value = 'New' AND e.new_value = 'Not Connected' THEN 'dial'
           WHEN e.kind = 'stage' THEN 'connect'
           WHEN e.kind = 'ic' AND e.new_value = ANY (ARRAY['Not Interested', 'Follow Up', 'May Buy Later', 'Ready To Pay']) THEN 'connect'
           WHEN e.kind = 'task' AND e.new_value = ANY (ARRAY['Follow-up DNP', 'Continuous DNP (Did Not Pick)', 'Did Not Pick', 'DNP for long time', 'Dnp',
                'Continous DNP', 'Not Able to Connect', 'Busy Now / Call Later', 'Busy now, call later', 'Out of Service', 'Out of Service for long time',
                'Switched Off', 'Switch Off / Busy', 'Phone Switched Off / Temporary Disconnection', 'Call Dropped Midway', 'Invalid Number', 'Not Responding',
                'Range Issue', 'Natc']) THEN 'dial'
           WHEN e.kind = 'task' AND e.new_value IS NOT NULL THEN 'connect'
           ELSE NULL
         END AS need
  FROM salesforce.bde_events e
  JOIN salesforce."user" u ON u.id = e.actor_id
  LEFT JOIN analytics.mv_lead_lite l ON l.lead_id = e.lead_id
), kc AS (
  SELECT upper(btrim(k.employee_code)) AS code, k.number_last10 AS phone_key, k.started_at, k.call_type, k.is_connected
  FROM callyzer.calls k WHERE upper(btrim(k.employee_code)) IN (SELECT s.code FROM s)
), hit AS (
  SELECT ev_1.id, bool_or(kc.call_type = 'OUTGOING') AS dialed, bool_or(kc.is_connected) AS connected
  FROM ev ev_1
  JOIN kc ON kc.code = ev_1.code AND kc.phone_key = ev_1.phone_key AND kc.started_at >= ev_1.day_start AND kc.started_at <= ev_1.at
  WHERE ev_1.need IS NOT NULL AND ev_1.linked AND ev_1.phone_key IS NOT NULL
  GROUP BY ev_1.id
)
SELECT ev.id, ev.kind, ev.lead_id, ev.old_value, ev.new_value, ev.at, ev.code, ev.linked, ev.is_admin, ev.phone_key, ev.need,
       COALESCE(hit.dialed, false) AS dialed, COALESCE(hit.connected, false) AS connected,
       COALESCE(tp.touch_point, '(no touch)') AS touch_point
FROM ev
LEFT JOIN hit ON hit.id = ev.id
LEFT JOIN LATERAL (SELECT t.touch_point FROM analytics.mv_touch_flat t WHERE t.lead_id = ev.lead_id AND t.touch_at <= ev.at ORDER BY t.touch_at DESC LIMIT 1) tp ON true
WHERE ev.need IS NOT NULL;
@@
-- the side copy: same rows as the live view, as a table
CREATE TABLE IF NOT EXISTS analytics.bde_checks_new AS SELECT * FROM analytics.mv_bde_checks;
@@
CREATE UNIQUE INDEX IF NOT EXISTS bde_checks_new_pk ON analytics.bde_checks_new (id);
@@
CREATE INDEX IF NOT EXISTS bde_checks_new_at ON analytics.bde_checks_new (at);
@@
-- full = every action; otherwise the actions of the last `days` days (IST) are replaced. Logs into refresh_log like refresh_one.
-- target is text (a regclass default would tie the function to the view and block the swap below)
DROP FUNCTION IF EXISTS analytics.refresh_bde_checks(boolean, int, regclass);
CREATE OR REPLACE FUNCTION analytics.refresh_bde_checks(p_full boolean DEFAULT true, days int DEFAULT 7, target text DEFAULT 'analytics.mv_bde_checks')
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'analytics', 'public' AS $fn$
DECLARE log_id bigint; n bigint; cutoff timestamptz;
BEGIN
  INSERT INTO analytics.refresh_log(view_name, started_at) VALUES (target || CASE WHEN p_full THEN '' ELSE ' (last ' || days || ' days)' END, clock_timestamp())
    RETURNING id INTO log_id;
  IF p_full THEN
    EXECUTE format('DELETE FROM %s', target);
    EXECUTE format('INSERT INTO %s SELECT * FROM analytics.v_bde_checks_src', target);
  ELSE
    cutoff := (((now() AT TIME ZONE 'Asia/Kolkata')::date - days)::timestamp AT TIME ZONE 'Asia/Kolkata');
    EXECUTE format('DELETE FROM %s WHERE at >= $1', target) USING cutoff;
    EXECUTE format('INSERT INTO %s SELECT * FROM analytics.v_bde_checks_src WHERE at >= $1', target) USING cutoff;
  END IF;
  EXECUTE format('SELECT count(*) FROM %s', target) INTO n;
  UPDATE analytics.refresh_log SET finished_at = clock_timestamp(), ok = true, row_count = n WHERE id = log_id;
  RETURN n;
EXCEPTION WHEN OTHERS THEN
  UPDATE analytics.refresh_log SET finished_at = clock_timestamp(), ok = false, error = SQLERRM WHERE id = log_id;
  RAISE;
END $fn$;
@@
REVOKE ALL ON FUNCTION analytics.refresh_bde_checks(boolean, int, text) FROM PUBLIC;
@@
-- ======================= PART B (deploy only): run as ONE transaction
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER MATERIALIZED VIEW analytics.mv_bde_checks RENAME TO mv_bde_checks_old;
ALTER TABLE analytics.bde_checks_new RENAME TO mv_bde_checks;   -- a TABLE now; the name stays so every query reads it unchanged
DROP MATERIALIZED VIEW analytics.mv_bde_checks_old;
ALTER INDEX analytics.bde_checks_new_pk RENAME TO mv_bde_checks_pk;
ALTER INDEX analytics.bde_checks_new_at RENAME TO mv_bde_checks_at;
GRANT SELECT ON analytics.mv_bde_checks TO metabase_ro;   -- (Mumbai has metabase_ro only; the app reads as postgres)
-- refresh_all(full): the same list; mv_bde_checks goes through refresh_bde_checks (full in the 06:00 run, last 7 days otherwise)
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all()'::regprocedure);
  d := replace(d, 'analytics.refresh_all()', 'analytics.refresh_all(p_full boolean DEFAULT true)');
  d := replace(d, 'n := analytics.refresh_one(v::regclass);',
               'n := CASE WHEN v = ''analytics.mv_bde_checks'' THEN analytics.refresh_bde_checks(p_full) ELSE analytics.refresh_one(v::regclass) END;');
  IF position('refresh_bde_checks(p_full)' IN d) = 0 THEN RAISE EXCEPTION 'refresh_all: refresh_one call not found'; END IF;
  DROP FUNCTION analytics.refresh_all();
  EXECUTE d;
END $$;
REVOKE ALL ON FUNCTION analytics.refresh_all(boolean) FROM PUBLIC;
COMMIT;
