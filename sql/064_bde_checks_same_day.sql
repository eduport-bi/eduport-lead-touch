-- 064 (2026-11-30): the BDE activity check, rule changed by the user: the call must come on the SAME DAY as the action (IST), any time BEFORE
-- it, by the BDE who acted. A call after the action never counts ("they would not know what action to make"). Was: 2 hours before to 15
-- minutes after. Also keeps the lead's touch point at the moment of the action (its last touch before it), so the page can compare by it.
-- The view is rebuilt (its definition changes); refresh_all (sql/062) refreshes it by name, so the nightly needs no change.

DROP MATERIALIZED VIEW IF EXISTS analytics.mv_bde_checks;
@@
CREATE MATERIALIZED VIEW analytics.mv_bde_checks AS
WITH s AS (SELECT upper(btrim(employee_code)) AS code FROM callyzer.employees WHERE department = 'Sales' GROUP BY 1),
ev AS (
  SELECT e.id, e.kind, e.lead_id, e.old_value, e.new_value, e.at, upper(btrim(u.employeenumber)) AS code,
         (upper(btrim(u.employeenumber)) IN (SELECT code FROM s)) AS linked,
         (COALESCE(u.userrole_name, '') ILIKE '%administrator%' OR COALESCE(u.profile_name, '') ILIKE '%administrator%') AS is_admin,
         CASE WHEN l.phone_valid THEN l.phone_key END AS phone_key,
         -- midnight IST of the action's day: the window opens here
         ((e.at AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata') AS day_start,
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
  FROM ev JOIN kc ON kc.code = ev.code AND kc.phone_key = ev.phone_key AND kc.started_at >= ev.day_start AND kc.started_at <= ev.at
  WHERE ev.need IS NOT NULL AND ev.linked AND ev.phone_key IS NOT NULL
  GROUP BY ev.id)
SELECT ev.id, ev.kind, ev.lead_id, ev.old_value, ev.new_value, ev.at, ev.code, ev.linked, ev.is_admin, ev.phone_key, ev.need,
       COALESCE(hit.dialed, false) AS dialed, COALESCE(hit.connected, false) AS connected,
       COALESCE(tp.touch_point, '(no touch)') AS touch_point
FROM ev LEFT JOIN hit ON hit.id = ev.id
LEFT JOIN LATERAL (SELECT t.touch_point FROM analytics.mv_touch_flat t WHERE t.lead_id = ev.lead_id AND t.touch_at <= ev.at ORDER BY t.touch_at DESC LIMIT 1) tp ON true
WHERE ev.need IS NOT NULL;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_bde_checks_pk ON analytics.mv_bde_checks (id);
CREATE INDEX IF NOT EXISTS mv_bde_checks_at ON analytics.mv_bde_checks (at);
@@
GRANT SELECT ON analytics.mv_bde_checks TO metabase_ro;
