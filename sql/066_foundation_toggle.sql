-- 066 (2026-12-02): Foundation becomes a switch, not a class (user, 2026-12-02).
--   Class    : a lead's class group is its own Class again (sql/063 put leads with a "Foundation..." Interested Course under 'Foundation').
--              The purchased class 'Foundation' (grade "Foundation Courses", sql/063) is left as it is.
--   Switch   : "Show Foundation leads" (filter foundation=1) keeps only the leads with "foundation" in ANY text field of ANY of their
--              lead touches (campaign, medium, IC course, ad set, ad ...): 11,194 leads on 2 Dec 2026, NMMS "... - Foundation" campaigns included.
--   The list is built nightly (refresh_all), so a page reads one small indexed table instead of searching the touches.
-- Run after hours: the class change shows up at the next refresh_all, which rebuilds mv_lead_lite and the views on it.

CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_foundation_lead AS
SELECT DISTINCT t.lead_master__c::text AS lead_id
FROM salesforce.lead_touch__c t
WHERE NOT t.isdeleted AND t.lead_master__c IS NOT NULL
  AND concat_ws(' ', t.name, t.touch_point__c, t.source__c, t.medium__c, t.campaign__c, t.adset_name__c, t.ad_name__c, t.platform_id__c,
                t.staff__c, t.ic_status__c, t.ic_course__c, t.ic_name__c) ILIKE '%foundation%';
@@
CREATE UNIQUE INDEX IF NOT EXISTS mv_foundation_lead_pk ON analytics.mv_foundation_lead (lead_id);
@@
GRANT SELECT ON analytics.mv_foundation_lead TO metabase_ro;
@@
-- the lead's class group = its own Class (same signature as sql/063, so the views that call it stay as they are)
CREATE OR REPLACE FUNCTION analytics.lead_class_group(lead_id varchar, class_raw text)
RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT analytics.class_group(class_raw)
$$;
@@
-- nightly: mv_foundation_lead reads only salesforce.lead_touch__c, so it goes first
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
    FOREACH v IN ARRAY ARRAY['analytics.mv_foundation_lead', 'analytics.mv_user_phone', 'analytics.mv_ujra_payment', 'analytics.mv_phone_pay', 'analytics.mv_lead_lite', 'analytics.mv_touch_flat',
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
