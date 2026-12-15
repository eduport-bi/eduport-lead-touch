-- =====================================================================
-- 081 (15 Dec 2026): Lead Call Analytics on the Call date basis without the heavy disk reads (Supabase Disk IO warning, 15 Dec).
-- Measured (pg_stat_statements, 1-15 Dec): the Call basis page = ~1,150 GB of the ~3,800 GB read and written; one view of the first
-- screen ~1 GB. Two steps took most of it:
--   * the lead of each called number: every row of mv_phone_latest_lead (914k, 177 MB) read in key order, and the first payment looked
--     up lead by lead (72k lookups), 13 s of a 21 s view;
--   * the calls in the dates: callyzer.calls is kept in phone-number order (Lead basis, lead histories), so a date range reads pages
--     all over the table (210k calls of 1-14 Dec: 14k pages, 3.8 s).
-- Two lookups, refreshed with the others in refresh_all (every sync, after the Callyzer load):
--   analytics.mv_lead_first_pay: each lead's first payment = min(first_pay) over its numbers (mv_lead_phone x mv_phone_pay), exactly
--     the page's per-lead lookup when no payment-date window is set (with one set, the page still looks it up live).
--   analytics.mv_sales_call: every Sales call in date order with its number's latest lead (mv_phone_latest_lead, the Call basis "one
--     lead per number") and that lead's first payment. callyzer.calls holds Sales staff only (sql/059), all rows is_sales.
-- The nightly CLUSTER (sync.ts) keeps mv_sales_call in date order.
-- Safe to run at any time: it adds two views and puts them in refresh_all; nothing the site reads changes until the API uses them.
-- Rollback: sql/081_rollback.sql.
-- =====================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_lead_first_pay AS
SELECT lp.lead_id, min(pp.first_pay) AS first_pay
FROM analytics.mv_lead_phone lp JOIN analytics.mv_phone_pay pp ON pp.phone_key = lp.phone_key
GROUP BY lp.lead_id;

CREATE UNIQUE INDEX IF NOT EXISTS mv_lead_first_pay_pk ON analytics.mv_lead_first_pay (lead_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_sales_call AS
SELECT c.call_id, c.started_at, c.number_last10 AS phone_key, c.duration_sec, c.call_type, c.is_connected, c.employee_code,
       l.lead_id, l.lead_source, l.class_raw, l.class_group, l.owner_id, l.owner_name, l.lead_stage, fp.first_pay
FROM callyzer.calls c
LEFT JOIN analytics.mv_phone_latest_lead l ON l.phone_key = c.number_last10
LEFT JOIN analytics.mv_lead_first_pay fp ON fp.lead_id = l.lead_id
WHERE c.is_sales
ORDER BY c.started_at, c.call_id;

CREATE UNIQUE INDEX IF NOT EXISTS mv_sales_call_pk ON analytics.mv_sales_call (call_id);
CREATE INDEX IF NOT EXISTS mv_sales_call_time ON analytics.mv_sales_call (started_at);

GRANT SELECT ON analytics.mv_lead_first_pay, analytics.mv_sales_call TO metabase_ro;

ANALYZE analytics.mv_lead_first_pay;
ANALYZE analytics.mv_sales_call;

-- refresh_all: after the views they read (mv_lead_phone, mv_phone_pay, mv_phone_latest_lead); the list is edited in place
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all(boolean)'::regprocedure);
  IF position('mv_sales_call' IN d) = 0 THEN
    d := replace(d, '''analytics.mv_phone_call_hist_upto''',
                 '''analytics.mv_phone_call_hist_upto'', ''analytics.mv_lead_first_pay'', ''analytics.mv_sales_call''');
    IF position('mv_sales_call' IN d) = 0 THEN RAISE EXCEPTION 'refresh_all: mv_phone_call_hist_upto not found in the list'; END IF;
    EXECUTE d;
  END IF;
END $$;

-- check (read-only): the copy holds exactly the Sales calls; expect calls_live = calls_copy, 0 without a lead that has one,
-- 0 first payments that differ
SELECT (SELECT count(*) FROM callyzer.calls WHERE is_sales) AS calls_live, (SELECT count(*) FROM analytics.mv_sales_call) AS calls_copy,
       (SELECT count(*) FROM analytics.mv_sales_call s JOIN analytics.mv_phone_latest_lead l ON l.phone_key = s.phone_key WHERE s.lead_id IS DISTINCT FROM l.lead_id) AS lead_differs,
       (SELECT count(*) FROM (SELECT DISTINCT s.lead_id, s.first_pay FROM analytics.mv_sales_call s WHERE s.lead_id IS NOT NULL) s
          LEFT JOIN (SELECT lp.lead_id, min(pp.first_pay) AS m FROM analytics.mv_lead_phone lp JOIN analytics.mv_phone_pay pp ON pp.phone_key = lp.phone_key GROUP BY 1) x
            ON x.lead_id = s.lead_id
        WHERE s.first_pay IS DISTINCT FROM x.m) AS pay_differs;
