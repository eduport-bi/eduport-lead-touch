-- 074 (2026-12-03): three follow-up task reasons need a CONNECTED call, not just a dial (user, 3 Dec 2026):
--   'Busy Now / Call Later', 'Busy now, call later', 'Call Dropped Midway'. ('Not Willing Now' already needs a connect: it was never
--   on the dial list.) Only the rule view changes; no data is rewritten here.
--   * the next daytime sync replaces the last 7 days of analytics.mv_bde_checks from this view;
--   * the 06:00 full run replaces every older action.
-- Run with "deploy". Light: CREATE OR REPLACE VIEW only, same columns.
-- Rollback: run sql/071 PART A's first statement (the view with the three reasons back on the dial list).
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
                'Continous DNP', 'Not Able to Connect', 'Out of Service', 'Out of Service for long time',
                'Switched Off', 'Switch Off / Busy', 'Phone Switched Off / Temporary Disconnection', 'Invalid Number', 'Not Responding',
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
