-- Rollback of sql/080: the BDE checks refresh exactly as live on 9 Dec 2026 before 080 (sql/071): a full DELETE + INSERT every 06:00 run.
-- The sync step that calls swap_bde_checks logs a harmless error after this; remove it from sync.ts too.
-- If a side copy was waiting it is dropped; the live table analytics.mv_bde_checks is kept (after a swap it is the rebuilt copy, same columns and indexes).

CREATE OR REPLACE FUNCTION analytics.refresh_bde_checks(p_full boolean DEFAULT true, days integer DEFAULT 7, target text DEFAULT 'analytics.mv_bde_checks'::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'analytics', 'public'
AS $function$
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
END $function$;

DROP FUNCTION IF EXISTS analytics.swap_bde_checks();
DROP FUNCTION IF EXISTS analytics.bde_checks_src(timestamptz);
DROP FUNCTION IF EXISTS analytics.bde_checks_sql(timestamptz, text);
DROP FUNCTION IF EXISTS analytics.bde_mapping_sig();
DROP TABLE IF EXISTS analytics.bde_checks_build;
DROP TABLE IF EXISTS analytics.bde_checks_old;
DROP TABLE IF EXISTS analytics.bde_checks_state;
