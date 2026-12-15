-- =====================================================================
-- 080 (9 Dec 2026): BDE checks (analytics.mv_bde_checks, the Calls page's BDE activity check) without the nightly 15-minute rebuild.
-- Investigated 9 Dec: the 06:00 run deleted and re-inserted all 1,371,909 actions (898 s on 9 Dec, 1,149 s on 7 Dec) though 87% are
-- older than 7 days and their result does not change: a check reads only the calls made THE SAME DAY as the action (sql/071).
--   1. analytics.bde_checks_sql(from) = the live v_bde_checks_src query (pg_get_viewdef, 9 Dec) with the date limit INSIDE it (actions and
--      calls from that moment on). The view kept every action and filtered at the end, so even the daytime 7-day refresh computed all of them.
--   2. The 06:00 run replaces only the last 7 days (about 180k of the 1.37M actions; 35 days would still be 800k: actions have grown fast). A full rebuild runs on Sundays, when 6.5 days have passed since the last one, or when the
--      staff mapping changed (a Salesforce user's Employee Number / role / profile, or the Callyzer Sales staff list, e.g. a new BDE whose call
--      history was just loaded): those are the changes that alter OLD actions. Other late changes to an old action (a lead's phone edited, a
--      touch backdated) reach it at the next full rebuild, at most a week later, EXCEPT a changed phone number: every run also re-checks
--      the older actions of leads whose number no longer matches the stored one (9 Dec: 185 leads, 669 actions).
--   3. A full rebuild fills a side table (analytics.bde_checks_build, indexes built after the insert) instead of DELETE + INSERT on the live
--      one; the sync swaps it in AFTER refresh_all commits (analytics.swap_bde_checks, own short transaction, lock_timeout 10 s). Inside
--      refresh_all the swap's lock would be held until the end of the whole refresh and block the Calls page. If the lock is busy, the rows
--      are copied instead (slower, no exclusive lock). The swap writes a refresh_log row so the site's answer cache moves on.
-- Results are the same rows as before for every action; checked before running (see the check at the end, read-only).
-- Safe to run at any time: it adds functions and a small state table and replaces refresh_bde_checks; the live table is not touched.
-- Deploy the sync change (sync.ts: swap after refresh_all) together. Rollback: sql/080_rollback.sql.
-- =====================================================================

CREATE TABLE IF NOT EXISTS analytics.bde_checks_state (key text PRIMARY KEY, value text, updated_at timestamptz DEFAULT now());

-- the BDE checks query for actions from p_from on ('-infinity' = all); p_extra = an extra condition on the actions (alias e)
CREATE OR REPLACE FUNCTION analytics.bde_checks_sql(p_from timestamptz, p_extra text DEFAULT 'true') RETURNS text
LANGUAGE sql STABLE AS $fn$
SELECT format($q$WITH s AS (
         SELECT upper(btrim(employees.employee_code)) AS code
           FROM callyzer.employees
          WHERE (employees.department = 'Sales'::text)
          GROUP BY (upper(btrim(employees.employee_code)))
        ), ev AS (
         SELECT e.id,
            e.kind,
            e.lead_id,
            e.old_value,
            e.new_value,
            e.at,
            upper(btrim(u.employeenumber)) AS code,
            (upper(btrim(u.employeenumber)) IN ( SELECT s.code
                   FROM s)) AS linked,
            ((COALESCE(u.userrole_name, ''::text) ~~* '%%administrator%%'::text) OR (COALESCE(u.profile_name, ''::text) ~~* '%%administrator%%'::text)) AS is_admin,
                CASE
                    WHEN l.phone_valid THEN l.phone_key
                    ELSE NULL::text
                END AS phone_key,
            ((((e.at AT TIME ZONE 'Asia/Kolkata'::text))::date)::timestamp without time zone AT TIME ZONE 'Asia/Kolkata'::text) AS day_start,
                CASE
                    WHEN ((e.kind = 'stage'::text) AND (e.new_value = 'Converted'::text)) THEN NULL::text
                    WHEN ((e.kind = 'stage'::text) AND (e.old_value = 'New'::text) AND (e.new_value = 'Not Connected'::text)) THEN 'dial'::text
                    WHEN (e.kind = 'stage'::text) THEN 'connect'::text
                    WHEN ((e.kind = 'ic'::text) AND (e.new_value = ANY (ARRAY['Not Interested'::text, 'Follow Up'::text, 'May Buy Later'::text, 'Ready To Pay'::text]))) THEN 'connect'::text
                    WHEN ((e.kind = 'task'::text) AND (e.new_value = ANY (ARRAY['Follow-up DNP'::text, 'Continuous DNP (Did Not Pick)'::text, 'Did Not Pick'::text, 'DNP for long time'::text, 'Dnp'::text, 'Continous DNP'::text, 'Not Able to Connect'::text, 'Out of Service'::text, 'Out of Service for long time'::text, 'Switched Off'::text, 'Switch Off / Busy'::text, 'Phone Switched Off / Temporary Disconnection'::text, 'Invalid Number'::text, 'Not Responding'::text, 'Range Issue'::text, 'Natc'::text]))) THEN 'dial'::text
                    WHEN ((e.kind = 'task'::text) AND (e.new_value IS NOT NULL)) THEN 'connect'::text
                    ELSE NULL::text
                END AS need
           FROM ((salesforce.bde_events e
             JOIN salesforce."user" u ON (((u.id)::text = e.actor_id)))
             LEFT JOIN analytics.mv_lead_lite l ON (((l.lead_id)::text = e.lead_id)))
          WHERE e.at >= %1$L::timestamptz AND (%2$s)
        ), kc AS (
         SELECT upper(btrim(k.employee_code)) AS code,
            k.number_last10 AS phone_key,
            k.started_at,
            k.call_type,
            k.is_connected
           FROM callyzer.calls k
          WHERE (upper(btrim(k.employee_code)) IN ( SELECT s.code
                   FROM s)) AND k.started_at >= %1$L::timestamptz
        ), hit AS (
         SELECT ev_1.id,
            bool_or((kc.call_type = 'OUTGOING'::text)) AS dialed,
            bool_or(kc.is_connected) AS connected
           FROM (ev ev_1
             JOIN kc ON (((kc.code = ev_1.code) AND (kc.phone_key = ev_1.phone_key) AND (kc.started_at >= ev_1.day_start) AND (kc.started_at <= ev_1.at))))
          WHERE ((ev_1.need IS NOT NULL) AND ev_1.linked AND (ev_1.phone_key IS NOT NULL))
          GROUP BY ev_1.id
        )
 SELECT ev.id,
    ev.kind,
    ev.lead_id,
    ev.old_value,
    ev.new_value,
    ev.at,
    ev.code,
    ev.linked,
    ev.is_admin,
    ev.phone_key,
    ev.need,
    COALESCE(hit.dialed, false) AS dialed,
    COALESCE(hit.connected, false) AS connected,
    COALESCE(tp.touch_point, '(no touch)'::text) AS touch_point
   FROM ((ev
     LEFT JOIN hit ON ((hit.id = ev.id)))
     LEFT JOIN LATERAL ( SELECT t.touch_point
           FROM analytics.mv_touch_flat t
          WHERE (((t.lead_id)::text = ev.lead_id) AND (t.touch_at <= ev.at))
          ORDER BY t.touch_at DESC
         LIMIT 1) tp ON (true))
  WHERE (ev.need IS NOT NULL)$q$, p_from, p_extra)
$fn$;

-- ad-hoc reading (tests, comparisons): the rows of bde_checks_sql
CREATE OR REPLACE FUNCTION analytics.bde_checks_src(p_from timestamptz)
RETURNS TABLE (id text, kind text, lead_id text, old_value text, new_value text, at timestamp with time zone, code text, linked boolean, is_admin boolean, phone_key text, need text, dialed boolean, connected boolean, touch_point text)
LANGUAGE plpgsql STABLE SET search_path TO 'analytics', 'public' AS $fn$
BEGIN RETURN QUERY EXECUTE analytics.bde_checks_sql(p_from); END $fn$;

-- what decides an OLD action's result besides its own day: who is which BDE (Salesforce user -> Employee Number, admin role) and the Sales staff list
CREATE OR REPLACE FUNCTION analytics.bde_mapping_sig() RETURNS text
LANGUAGE sql STABLE AS $fn$
SELECT md5(COALESCE((SELECT string_agg(u.id || '|' || COALESCE(upper(btrim(u.employeenumber)), '') || '|' || COALESCE(u.userrole_name, '') || '|' || COALESCE(u.profile_name, ''), ',' ORDER BY u.id)
                     FROM salesforce."user" u), '')
           || '#' || COALESCE((SELECT string_agg(DISTINCT upper(btrim(e.employee_code)), ',' ORDER BY upper(btrim(e.employee_code)))
                               FROM callyzer.employees e WHERE e.department = 'Sales'), ''))
$fn$;

CREATE OR REPLACE FUNCTION analytics.refresh_bde_checks(p_full boolean DEFAULT true, days integer DEFAULT 7, target text DEFAULT 'analytics.mv_bde_checks'::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'analytics', 'public'
AS $function$
DECLARE log_id bigint; n bigint; cutoff timestamptz; sig text; rebuild boolean := false;
BEGIN
  IF p_full THEN
    sig := analytics.bde_mapping_sig();
    rebuild := (SELECT value FROM analytics.bde_checks_state WHERE key = 'mapping') IS DISTINCT FROM sig
            OR extract(isodow FROM now() AT TIME ZONE 'Asia/Kolkata') = 7
            OR COALESCE((SELECT value::timestamptz FROM analytics.bde_checks_state WHERE key = 'last_full'), '-infinity') < now() - interval '6 days 12 hours';
    -- otherwise the last 7 days (days, as a daytime sync): late data reaches only recent actions (Callyzer is re-read 3 days back)
  END IF;
  INSERT INTO analytics.refresh_log(view_name, started_at)
    VALUES (target || CASE WHEN rebuild THEN ' (full, side copy)' ELSE ' (last ' || days || ' days)' END, clock_timestamp())
    RETURNING id INTO log_id;
  IF rebuild THEN
    DROP TABLE IF EXISTS analytics.bde_checks_build;
    DROP TABLE IF EXISTS analytics.bde_checks_old;
    CREATE TABLE analytics.bde_checks_build (id text, kind text, lead_id text, old_value text, new_value text, at timestamp with time zone, code text, linked boolean, is_admin boolean, phone_key text, need text, dialed boolean, connected boolean, touch_point text);
    EXECUTE 'INSERT INTO analytics.bde_checks_build ' || analytics.bde_checks_sql('-infinity');
    CREATE UNIQUE INDEX bde_checks_build_pk ON analytics.bde_checks_build (id);
    CREATE INDEX bde_checks_build_at ON analytics.bde_checks_build (at);
    GRANT SELECT ON analytics.bde_checks_build TO metabase_ro;
    ANALYZE analytics.bde_checks_build;
    INSERT INTO analytics.bde_checks_state(key, value, updated_at) VALUES ('pending_mapping', sig, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    SELECT count(*) INTO n FROM analytics.bde_checks_build;
  ELSE
    cutoff := (((now() AT TIME ZONE 'Asia/Kolkata')::date - days)::timestamp AT TIME ZONE 'Asia/Kolkata');
    EXECUTE format('DELETE FROM %s WHERE at >= $1', target) USING cutoff;
    EXECUTE format('INSERT INTO %s ', target) || analytics.bde_checks_sql(cutoff);
    -- older actions of leads whose phone number changed since they were checked (the check matches calls on the lead's number):
    -- re-checked too, so the table stays what a full rebuild would give (9 Dec 2026: 185 leads, 669 actions, found in ~6 s)
    DROP TABLE IF EXISTS pg_temp.bde_fix;
    EXECUTE format('CREATE TEMP TABLE bde_fix ON COMMIT DROP AS SELECT DISTINCT c.lead_id FROM %s c LEFT JOIN analytics.mv_lead_lite l ON l.lead_id = c.lead_id
                    WHERE c.at < $1 AND (CASE WHEN l.phone_valid THEN l.phone_key END) IS DISTINCT FROM c.phone_key', target) USING cutoff;
    ANALYZE pg_temp.bde_fix;   -- real row count for the planner: index lookups per lead instead of a scan of every call
    EXECUTE format('DELETE FROM %s WHERE at < $1 AND lead_id IN (SELECT lead_id FROM pg_temp.bde_fix)', target) USING cutoff;
    EXECUTE format('INSERT INTO %s ', target)
         || analytics.bde_checks_sql('-infinity', format('e.at < %L::timestamptz AND e.lead_id IN (SELECT lead_id FROM pg_temp.bde_fix)', cutoff));
    EXECUTE format('SELECT count(*) FROM %s', target) INTO n;
  END IF;
  UPDATE analytics.refresh_log SET finished_at = clock_timestamp(), ok = true, row_count = n WHERE id = log_id;
  RETURN n;
EXCEPTION WHEN OTHERS THEN
  UPDATE analytics.refresh_log SET finished_at = clock_timestamp(), ok = false, error = SQLERRM WHERE id = log_id;
  RAISE;
END $function$;

-- called by the sync right after refresh_all commits; does nothing when no side copy is waiting
CREATE OR REPLACE FUNCTION analytics.swap_bde_checks() RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'analytics', 'public'
AS $function$
DECLARE log_id bigint; how text; n bigint;
BEGIN
  IF to_regclass('analytics.bde_checks_build') IS NULL THEN RETURN 'nothing to swap'; END IF;
  INSERT INTO analytics.refresh_log(view_name, started_at) VALUES ('analytics.mv_bde_checks (swap)', clock_timestamp()) RETURNING id INTO log_id;
  PERFORM set_config('lock_timeout', '10s', true);
  BEGIN
    ALTER TABLE analytics.mv_bde_checks RENAME TO bde_checks_old;
    ALTER INDEX analytics.mv_bde_checks_pk RENAME TO bde_checks_old_pk;
    ALTER INDEX analytics.mv_bde_checks_at RENAME TO bde_checks_old_at;
    ALTER TABLE analytics.bde_checks_build RENAME TO mv_bde_checks;
    ALTER INDEX analytics.bde_checks_build_pk RENAME TO mv_bde_checks_pk;
    ALTER INDEX analytics.bde_checks_build_at RENAME TO mv_bde_checks_at;
    how := 'swapped';
  EXCEPTION WHEN lock_not_available THEN
    -- the Calls page held the table for over 10 s: copy the rows instead (no exclusive lock; readers see the old rows until commit)
    DELETE FROM analytics.mv_bde_checks;
    INSERT INTO analytics.mv_bde_checks SELECT * FROM analytics.bde_checks_build;
    DROP TABLE analytics.bde_checks_build;
    how := 'copied (table busy)';
  END;
  IF how = 'swapped' THEN
    BEGIN DROP TABLE analytics.bde_checks_old;
    EXCEPTION WHEN lock_not_available THEN how := how || ', old copy dropped next time'; END;
  END IF;
  INSERT INTO analytics.bde_checks_state(key, value, updated_at)
    SELECT 'mapping', value, now() FROM analytics.bde_checks_state WHERE key = 'pending_mapping'
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  INSERT INTO analytics.bde_checks_state(key, value, updated_at) VALUES ('last_full', now()::text, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  SELECT count(*) INTO n FROM analytics.mv_bde_checks;
  UPDATE analytics.refresh_log SET finished_at = clock_timestamp(), ok = true, row_count = n WHERE id = log_id;
  RETURN how;
END $function$;

-- check (read-only, a few seconds): for the week from 14 to 7 days ago the new query gives exactly the rows of the live table; expect 0 and 0
-- (a lead's phone or a backdated touch changed today can show as a handful of rows: the 06:00 full rebuild had not seen them)
WITH a AS (SELECT * FROM analytics.bde_checks_src(date_trunc('day', now()) - interval '14 days') WHERE at < date_trunc('day', now()) - interval '7 days'),
     b AS (SELECT * FROM analytics.mv_bde_checks WHERE at >= date_trunc('day', now()) - interval '14 days' AND at < date_trunc('day', now()) - interval '7 days')
SELECT (SELECT count(*) FROM a) AS rows_new, (SELECT count(*) FROM b) AS rows_live,
       (SELECT count(*) FROM (SELECT * FROM a EXCEPT SELECT * FROM b) x) AS only_new, (SELECT count(*) FROM (SELECT * FROM b EXCEPT SELECT * FROM a) y) AS only_live;
