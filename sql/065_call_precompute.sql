-- 065 (2026-11-30): two look-ups of Lead Call Analytics, worked out once a night instead of per view (user, 2026-11-30: "precompute").
-- Measured on the 30-day Call basis view: 37k per-touch probes into callyzer.calls took ~10 s, 18k per-missed-call probes ~6 s.
-- Both give exactly the answer the page computed before; both are refreshed by refresh_all after the views they read.
--
-- analytics.mv_app_touch_called: the Eduport App touches with a Sales call to the lead's number in the 5 days BEFORE the install
--   (the credit rule of routes/calls.ts: such an app touch gets no credit, the touch before it does).
-- analytics.mv_call_next_out: every missed / rejected / blocked Sales call, with the next outgoing Sales call to that number (any date),
--   for "Missed calls from leads: called back within ...".

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_app_touch_called AS
SELECT t.touch_id
FROM analytics.mv_touch_flat t
JOIN analytics.mv_lead_lite l ON l.lead_id = t.lead_id AND l.phone_valid
WHERE t.touch_point = 'Eduport App'
  AND EXISTS (SELECT 1 FROM callyzer.calls c5 WHERE c5.number_last10 = l.phone_key
                AND c5.started_at >= t.touch_at - interval '5 days' AND c5.started_at < t.touch_at
                AND c5.employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales'));
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_app_touch_called_pk ON analytics.mv_app_touch_called (touch_id);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_call_next_out AS
SELECT m.call_id,
       (SELECT min(c3.started_at) FROM callyzer.calls c3 WHERE c3.number_last10 = m.number_last10 AND c3.started_at > m.started_at
          AND c3.call_type = 'OUTGOING' AND c3.employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales')) AS next_out
FROM callyzer.calls m
WHERE m.call_type IN ('MISSED', 'REJECTED', 'BLOCKED')
  AND m.employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales');
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_call_next_out_pk ON analytics.mv_call_next_out (call_id);
@@
GRANT SELECT ON analytics.mv_app_touch_called, analytics.mv_call_next_out TO metabase_ro;
@@
-- nightly: both after the views they read (mv_touch_flat, mv_lead_lite)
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
                             'analytics.mv_payer_first_touch', 'analytics.mv_lead_class_pay', 'analytics.mv_bde_checks', 'analytics.mv_bde_call_days',
                             'analytics.mv_app_touch_called', 'analytics.mv_call_next_out'] LOOP
      t0 := clock_timestamp();
      n := analytics.refresh_one(v::regclass);
      view_name := v; row_count := n; seconds := round(EXTRACT(epoch FROM clock_timestamp() - t0)::numeric, 1);
      RETURN NEXT;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN PERFORM pg_advisory_unlock(hashtext('analytics.refresh_all')); RAISE; END;
  PERFORM pg_advisory_unlock(hashtext('analytics.refresh_all'));
END $function$;
