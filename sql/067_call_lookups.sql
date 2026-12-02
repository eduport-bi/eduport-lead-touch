-- 067 (2026-12-02): three nightly lookups for Lead Call Analytics. Each one is a part of the page that does not depend on the dates.
-- The page used to work them out on every fresh view (user, 2026-12-02: "take Lead Call Analytics down").
-- A first try earlier on 2 Dec gave no gain, because the query's bad size estimates hid it. Once those were fixed, these parts took
-- about 6 s of a 20 s view. Each lookup gives exactly the answer the page computed before:
--
-- analytics.mv_phone_latest_lead: each valid phone number's latest-created non-duplicate lead (the Call basis "one lead per number").
--   The page uses it only when no lead filter is set. With a filter, the latest lead AMONG THE FILTERED ones is still found live.
-- analytics.mv_phone_call_hist (+ mv_phone_call_hist_upto): each number's first and last connected Sales call and its last outgoing
--   Sales call, any date. The page adds the calls made after `upto` live, so a Callyzer sync between two refreshes still counts.
-- analytics.mv_lead_credit_touch: each lead's credited touch on the Created and Call bases. That is the last touch that is not a quick
--   app touch (under 30 min before the payment) and not an app touch after a Sales call in the 5 days before. any_* covers all touches;
--   pay_* covers touches before the day after the first payment (used for a converted lead).
--
-- Apply one chunk at a time ("@@"). The last chunk adds the views to refresh_all after mv_call_next_out and keeps the rest of the list.

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_phone_latest_lead AS
SELECT DISTINCT ON (l.phone_key) l.phone_key, l.lead_id, l.lead_source, l.class_raw, l.class_group, l.owner_id, l.owner_name, l.lead_stage
FROM analytics.mv_lead_lite l
WHERE l.phone_valid AND l.is_duplicate = false AND l.phone_key IS NOT NULL
ORDER BY l.phone_key, l.created_at DESC, l.lead_id DESC;   -- a tie on created_at: the higher lead id (the live query uses the same rule)
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_phone_latest_lead_pk ON analytics.mv_phone_latest_lead (phone_key);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_phone_call_hist AS
SELECT c.number_last10 AS phone_key,
       min(c.started_at) FILTER (WHERE c.is_connected) AS first_conn,
       max(c.started_at) FILTER (WHERE c.is_connected) AS last_conn,
       max(c.started_at) FILTER (WHERE c.call_type = 'OUTGOING') AS last_out
FROM callyzer.calls c
WHERE c.number_last10 IS NOT NULL
  AND c.employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales')
GROUP BY 1;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_phone_call_hist_pk ON analytics.mv_phone_call_hist (phone_key);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_phone_call_hist_upto AS
SELECT 1 AS k, max(c.started_at) AS upto FROM callyzer.calls c;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_phone_call_hist_upto_pk ON analytics.mv_phone_call_hist_upto (k);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_lead_credit_touch AS
WITH e AS (
  SELECT t.lead_id, t.touch_point, t.medium, t.campaign, t.touch_at, t.touch_id
  FROM analytics.mv_touch_flat t
  WHERE NOT (t.touch_point = 'Eduport App' AND t.last_payment_at IS NOT NULL AND t.touch_at > t.last_payment_at - interval '30 minutes'
             AND t.touch_at <= t.last_payment_at)
    AND NOT (t.touch_point = 'Eduport App' AND EXISTS (SELECT 1 FROM analytics.mv_app_touch_called a WHERE a.touch_id = t.touch_id))),
anyt AS (SELECT DISTINCT ON (e.lead_id) e.lead_id, e.touch_point, e.medium, e.campaign FROM e ORDER BY e.lead_id, e.touch_at DESC, e.touch_id DESC),
payt AS (
  SELECT DISTINCT ON (e.lead_id) e.lead_id, e.touch_point, e.medium, e.campaign
  FROM e
  JOIN analytics.mv_lead_lite l ON l.lead_id = e.lead_id AND l.phone_valid
  JOIN analytics.mv_phone_pay pp ON pp.phone_key = l.phone_key
  WHERE e.touch_at < ((pp.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
  ORDER BY e.lead_id, e.touch_at DESC, e.touch_id DESC)
SELECT a.lead_id, a.touch_point AS any_tp, a.medium AS any_medium, a.campaign AS any_campaign,
       y.touch_point AS pay_tp, y.medium AS pay_medium, y.campaign AS pay_campaign
FROM anyt a LEFT JOIN payt y ON y.lead_id = a.lead_id;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_lead_credit_touch_pk ON analytics.mv_lead_credit_touch (lead_id);
@@
GRANT SELECT ON analytics.mv_phone_latest_lead, analytics.mv_phone_call_hist, analytics.mv_phone_call_hist_upto, analytics.mv_lead_credit_touch TO metabase_ro;
@@
-- nightly: after the views they read; the list is edited in place (refresh_all also holds 066's mv_foundation_lead)
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all()'::regprocedure);
  IF position('mv_phone_latest_lead' IN d) = 0 THEN
    d := replace(d, '''analytics.mv_call_next_out''',
                 '''analytics.mv_call_next_out'', ''analytics.mv_phone_latest_lead'', ''analytics.mv_phone_call_hist'', ''analytics.mv_phone_call_hist_upto'', ''analytics.mv_lead_credit_touch''');
    IF position('mv_phone_latest_lead' IN d) = 0 THEN RAISE EXCEPTION 'refresh_all: mv_call_next_out not found in the list'; END IF;
    EXECUTE d;
  END IF;
END $$;
