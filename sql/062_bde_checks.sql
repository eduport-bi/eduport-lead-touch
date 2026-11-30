-- 062 (2026-11-30): the BDE activity check, worked out once per refresh instead of per page view (per view it took 20 s for a week and
-- timed out for 30 days on the Micro database). Both views read salesforce.bde_events (sql/061) and callyzer.calls (sql/059).
--
-- analytics.mv_bde_checks: one row per action that needs a call, with whether the BDE who made it called the lead's number from 2 hours
--   before to 15 minutes after (dialed = an outgoing call, connected = a connected call). Rules agreed with the user on 2026-11-30:
--     dial:    stage New -> Not Connected; a task with a DNP-type reason
--     connect: any other stage change (not Converted); IC status Not Interested / Follow Up / May Buy Later / Ready To Pay; a task with any
--              other reason. Tasks with no reason and payment-set IC statuses are left out.
--   linked = the actor's Salesforce Employee Number is a Callyzer Sales code; is_admin = an administrator account (bulk changes).
-- analytics.mv_bde_call_days: one row per BDE + lead number + IST day with an outgoing Sales call (called) and / or a Salesforce task by that
--   BDE (logged), for the "Salesforce calls vs Callyzer calls" section. Linked BDEs only.

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_bde_checks AS
WITH s AS (SELECT upper(btrim(employee_code)) AS code FROM callyzer.employees WHERE department = 'Sales' GROUP BY 1),
ev AS (
  SELECT e.id, e.kind, e.lead_id, e.old_value, e.new_value, e.at, upper(btrim(u.employeenumber)) AS code,
         (upper(btrim(u.employeenumber)) IN (SELECT code FROM s)) AS linked,
         (COALESCE(u.userrole_name, '') ILIKE '%administrator%' OR COALESCE(u.profile_name, '') ILIKE '%administrator%') AS is_admin,
         CASE WHEN l.phone_valid THEN l.phone_key END AS phone_key,
         CASE WHEN e.kind = 'stage' AND e.new_value = 'Converted' THEN NULL
              WHEN e.kind = 'stage' AND e.old_value = 'New' AND e.new_value = 'Not Connected' THEN 'dial'
              WHEN e.kind = 'stage' THEN 'connect'
              WHEN e.kind = 'ic' AND e.new_value IN ('Not Interested', 'Follow Up', 'May Buy Later', 'Ready To Pay') THEN 'connect'
              WHEN e.kind = 'task' AND e.new_value IN ('Follow-up DNP', 'Continuous DNP (Did Not Pick)', 'Did Not Pick', 'DNP for long time', 'Dnp', 'Continous DNP',
                   'Not Able to Connect', 'Busy Now / Call Later', 'Busy now, call later', 'Out of Service', 'Out of Service for long time', 'Switched Off',
                   'Switch Off / Busy', 'Phone Switched Off / Temporary Disconnection', 'Call Dropped Midway', 'Invalid Number', 'Not Responding', 'Range Issue', 'Natc') THEN 'dial'
              WHEN e.kind = 'task' AND e.new_value IS NOT NULL THEN 'connect' END AS need
  FROM salesforce.bde_events e
  JOIN salesforce."user" u ON u.id = e.actor_id
  LEFT JOIN analytics.mv_lead_lite l ON l.lead_id = e.lead_id),
kc AS (
  SELECT upper(btrim(k.employee_code)) AS code, k.number_last10 AS phone_key, k.started_at, k.call_type, k.is_connected
  FROM callyzer.calls k WHERE upper(btrim(k.employee_code)) IN (SELECT code FROM s)),
hit AS (
  SELECT ev.id, bool_or(kc.call_type = 'OUTGOING') AS dialed, bool_or(kc.is_connected) AS connected
  FROM ev JOIN kc ON kc.code = ev.code AND kc.phone_key = ev.phone_key AND kc.started_at >= ev.at - interval '2 hours' AND kc.started_at <= ev.at + interval '15 minutes'
  WHERE ev.need IS NOT NULL AND ev.linked AND ev.phone_key IS NOT NULL
  GROUP BY ev.id)
SELECT ev.id, ev.kind, ev.lead_id, ev.old_value, ev.new_value, ev.at, ev.code, ev.linked, ev.is_admin, ev.phone_key, ev.need,
       COALESCE(hit.dialed, false) AS dialed, COALESCE(hit.connected, false) AS connected
FROM ev LEFT JOIN hit ON hit.id = ev.id
WHERE ev.need IS NOT NULL;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_bde_checks_pk ON analytics.mv_bde_checks (id);
CREATE INDEX IF NOT EXISTS mv_bde_checks_at ON analytics.mv_bde_checks (at);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_bde_call_days AS
WITH s AS (SELECT upper(btrim(employee_code)) AS code FROM callyzer.employees WHERE department = 'Sales' GROUP BY 1),
sl AS (SELECT s.code FROM s WHERE s.code IN (SELECT upper(btrim(u.employeenumber)) FROM salesforce."user" u WHERE u.employeenumber IS NOT NULL)),
lp AS (SELECT DISTINCT l.phone_key FROM analytics.mv_lead_lite l WHERE l.phone_valid),
czd AS (
  SELECT DISTINCT upper(btrim(k.employee_code)) AS code, k.number_last10 AS phone_key, (k.started_at AT TIME ZONE 'Asia/Kolkata')::date AS day
  FROM callyzer.calls k JOIN lp ON lp.phone_key = k.number_last10
  WHERE k.call_type = 'OUTGOING' AND upper(btrim(k.employee_code)) IN (SELECT code FROM sl)),
sfd AS (
  SELECT DISTINCT upper(btrim(u.employeenumber)) AS code, l.phone_key, (e.at AT TIME ZONE 'Asia/Kolkata')::date AS day
  FROM salesforce.bde_events e JOIN salesforce."user" u ON u.id = e.actor_id JOIN analytics.mv_lead_lite l ON l.lead_id = e.lead_id AND l.phone_valid
  WHERE e.kind = 'task' AND upper(btrim(u.employeenumber)) IN (SELECT code FROM sl))
SELECT COALESCE(c.code, t.code) AS code, COALESCE(c.phone_key, t.phone_key) AS phone_key, COALESCE(c.day, t.day) AS day,
       (c.code IS NOT NULL) AS called, (t.code IS NOT NULL) AS logged
FROM czd c FULL JOIN sfd t ON t.code = c.code AND t.phone_key = c.phone_key AND t.day = c.day;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_bde_call_days_pk ON analytics.mv_bde_call_days (code, phone_key, day);
CREATE INDEX IF NOT EXISTS mv_bde_call_days_day ON analytics.mv_bde_call_days (day);
@@
GRANT SELECT ON analytics.mv_bde_checks, analytics.mv_bde_call_days TO metabase_ro;
@@
-- nightly: refreshed at the end of refresh_all (after mv_lead_lite), see the function below
CREATE OR REPLACE FUNCTION analytics.refresh_all()
 RETURNS TABLE(view_name text, row_count bigint, seconds numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'analytics', 'public'
AS $function$
DECLARE t0 timestamptz; n bigint; v text;
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('analytics.refresh_all')) THEN RAISE NOTICE 'refresh_all already running'; RETURN; END IF;
  BEGIN
    FOREACH v IN ARRAY ARRAY['analytics.mv_user_phone', 'analytics.mv_ujra_payment', 'analytics.mv_phone_pay', 'analytics.mv_lead_lite', 'analytics.mv_touch_flat',
                             'analytics.mv_lead_last_touch', 'analytics.mv_ic_decision', 'analytics.mv_lead_decision', 'analytics.mv_payer',
                             'analytics.mv_payer_first_touch', 'analytics.mv_lead_class_pay', 'analytics.mv_bde_checks', 'analytics.mv_bde_call_days'] LOOP
      t0 := clock_timestamp();
      n := analytics.refresh_one(v::regclass);
      view_name := v; row_count := n; seconds := round(EXTRACT(epoch FROM clock_timestamp() - t0)::numeric, 1);
      RETURN NEXT;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN PERFORM pg_advisory_unlock(hashtext('analytics.refresh_all')); RAISE; END;
  PERFORM pg_advisory_unlock(hashtext('analytics.refresh_all'));
END $function$;
