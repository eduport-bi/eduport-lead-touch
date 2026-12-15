-- 081 rollback: deploy the API without the two views FIRST (it reads them), then run this.
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all(boolean)'::regprocedure);
  d := replace(d, ', ''analytics.mv_lead_first_pay'', ''analytics.mv_sales_call''', '');
  IF position('mv_sales_call' IN d) > 0 THEN RAISE EXCEPTION 'refresh_all: could not take the views out of the list'; END IF;
  EXECUTE d;
END $$;

DROP MATERIALIZED VIEW IF EXISTS analytics.mv_sales_call;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_lead_first_pay;
