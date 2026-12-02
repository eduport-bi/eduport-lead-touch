-- 069 (2026-12-02): the lead lists' "Calls" and "Last call" come from Callyzer, the calls actually made, not the Salesforce Tasks the BDEs
-- log (user, 2 Dec 2026: "change this call time to the actual called date from callyzer"). analytics.mv_phone_call_hist (sql/067) gains
-- each number's count of Sales calls and its first and last Sales call, any date. Callyzer history starts 16 Oct 2026; Sales staff only;
-- matched on the lead's phone number. Before Callyzer's first call (16 Oct 2026) the lists use the calls logged in Salesforce
-- (salesforce.lead_calls; a lead also called later is counted by call day there, since that summary keeps dates, not counts per date).
-- "Last call reason" stays Salesforce (Callyzer has no reason). mv_phone_call_hist_upto gains since = Callyzer's first call.
-- Built next to the live view, then swapped in one short transaction (lock_timeout 10 s), so Lead Call Analytics never misses it.

CREATE MATERIALIZED VIEW analytics.mv_phone_call_hist_new AS
SELECT c.number_last10 AS phone_key,
       min(c.started_at) FILTER (WHERE c.is_connected) AS first_conn,
       max(c.started_at) FILTER (WHERE c.is_connected) AS last_conn,
       max(c.started_at) FILTER (WHERE c.call_type = 'OUTGOING') AS last_out,
       count(*)::int AS calls,
       min(c.started_at) AS first_call,
       max(c.started_at) AS last_call
FROM callyzer.calls c
WHERE c.number_last10 IS NOT NULL
  AND c.employee_code IN (SELECT e.employee_code FROM callyzer.employees e WHERE e.department = 'Sales')
GROUP BY 1;
@@
CREATE UNIQUE INDEX mv_phone_call_hist_new_pk ON analytics.mv_phone_call_hist_new (phone_key);
@@
CREATE MATERIALIZED VIEW analytics.mv_phone_call_hist_upto_new AS
SELECT 1 AS k, max(c.started_at) AS upto, min(c.started_at) AS since FROM callyzer.calls c;
@@
CREATE UNIQUE INDEX mv_phone_call_hist_upto_new_pk ON analytics.mv_phone_call_hist_upto_new (k);
@@
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER MATERIALIZED VIEW analytics.mv_phone_call_hist RENAME TO mv_phone_call_hist_old;
ALTER MATERIALIZED VIEW analytics.mv_phone_call_hist_new RENAME TO mv_phone_call_hist;
DROP MATERIALIZED VIEW analytics.mv_phone_call_hist_old;
ALTER INDEX analytics.mv_phone_call_hist_new_pk RENAME TO mv_phone_call_hist_pk;
ALTER MATERIALIZED VIEW analytics.mv_phone_call_hist_upto RENAME TO mv_phone_call_hist_upto_old;
ALTER MATERIALIZED VIEW analytics.mv_phone_call_hist_upto_new RENAME TO mv_phone_call_hist_upto;
DROP MATERIALIZED VIEW analytics.mv_phone_call_hist_upto_old;
ALTER INDEX analytics.mv_phone_call_hist_upto_new_pk RENAME TO mv_phone_call_hist_upto_pk;
GRANT SELECT ON analytics.mv_phone_call_hist, analytics.mv_phone_call_hist_upto TO metabase_ro;
COMMIT;
