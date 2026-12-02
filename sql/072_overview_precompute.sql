-- 072 (2026-12-02): Overview's four slow cards read less (user, 2 Dec 2026: "do the precompute").
-- Measured: their time went to reading from disk (the same statements ran 2-5x faster when the data was still in memory).
--   * analytics.mv_lead_last_call_day: each lead's last day with a call logged in Salesforce. "Yet to connect / Revised to New" only asks
--     "a call on or after this date?" = last call day >= that date; it used to scan the whole salesforce.lead_calls (call_days arrays, comments).
--   * analytics.mv_user_lead: app account -> lead, through any number of the account that is a lead's valid number. Fees used to walk
--     account -> numbers -> leads with ~32k single lookups per view.
--   * Two covering indexes on mv_lead_lite, so the lead steps of these cards read the index alone instead of the table.
-- Stage reactions use the stage-since date already precomputed in analytics.mv_lead_decision (code change, no SQL here).
-- Safe at any time: new objects only, nothing the site reads is changed or removed. The last chunk adds the two views to refresh_all.

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_lead_last_call_day AS
SELECT c.lead_id, (SELECT max(d) FROM unnest(c.call_days) AS d) AS last_call_day
FROM salesforce.lead_calls c;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_lead_last_call_day_pk ON analytics.mv_lead_last_call_day (lead_id) INCLUDE (last_call_day);
@@
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_user_lead AS
SELECT DISTINCT up.user_id, m.lead_id
FROM analytics.mv_user_phone up
JOIN analytics.mv_lead_lite m ON m.phone_key = up.phone_key AND m.phone_valid;
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_user_lead_pk ON analytics.mv_user_lead (user_id, lead_id);
@@
CREATE INDEX IF NOT EXISTS mv_lead_lite_created_cover ON analytics.mv_lead_lite (created_at) INCLUDE (lead_id, is_duplicate, phone_valid, phone_key, created_date);
@@
CREATE INDEX IF NOT EXISTS mv_lead_lite_lead_cover ON analytics.mv_lead_lite (lead_id) INCLUDE (lead_stage, created_date, created_at, is_duplicate);
@@
GRANT SELECT ON analytics.mv_lead_last_call_day, analytics.mv_user_lead TO metabase_ro;
@@
-- nightly: mv_user_lead after mv_lead_lite (it reads mv_user_phone and mv_lead_lite); the list is edited in place
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all()'::regprocedure);
  IF position('mv_user_lead' IN d) = 0 THEN
    d := replace(d, '''analytics.mv_lead_lite''', '''analytics.mv_lead_lite'', ''analytics.mv_user_lead'', ''analytics.mv_lead_last_call_day''');
    IF position('mv_user_lead' IN d) = 0 THEN RAISE EXCEPTION 'refresh_all: mv_lead_lite not found in the list'; END IF;
    EXECUTE d;
  END IF;
END $$;
