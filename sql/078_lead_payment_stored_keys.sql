-- =====================================================================
-- 078 (8 Dec 2026): analytics.v_lead_payment reads the stored number list instead of recomputing it
-- sql/077 built it on analytics.v_lead_phone, which works out both numbers of every lead from the raw lead table on every read.
-- v_lead_conv (Lead Explorer lists) joins this view, and its revenue / conversion sorts went from about 3 s to 17-24 s.
-- Same keys as v_lead_phone: the valid numbers from mv_lead_phone, plus invalid main numbers from mv_lead_lite, which v_lead_phone
-- also carries (the pre-077 rule). Checked 8 Dec on main numbers: 142,066 payers and the same revenue to the paisa either way.
-- Both lists are refreshed by refresh_all ahead of the payer chain (mv_lead_lite, then mv_lead_phone), and the leads sync once a day,
-- so nothing is staler than before. Rollback: the v_lead_payment of sql/077 PART B.
-- =====================================================================
SET lock_timeout = '5s';
CREATE OR REPLACE VIEW analytics.v_lead_payment AS
SELECT vp.lead_id,
       min(vp.payment_date) AS converted_at,
       min(vp.payment_time) AS first_payment_time,
       count(*)             AS payment_count,
       sum(vp.amount)       AS revenue,
       sum(COALESCE(vp.refund_amount, 0)) AS refunds,
       min(vp.user_id)      AS app_user_id,
       max(vp.payment_date) AS last_payment_date,
       max(vp.payment_date) FILTER (WHERE vp.amount > 0) AS last_paid_payment_date,
       string_agg(DISTINCT COALESCE(b.title, vp.course_label, 'batch ' || vp.batch_id::text), ' | ') AS courses,
       max(CASE WHEN vp.payment_time IS NOT NULL THEN vp.payment_time
                WHEN (vp.payment_created AT TIME ZONE 'Asia/Kolkata')::date = vp.payment_date THEN vp.payment_created
                ELSE ((vp.payment_date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') END) AS last_payment_at
FROM (SELECT DISTINCT ON (k.lead_id, x.source, x.payment_id) k.lead_id, x.*
      FROM (SELECT lp.lead_id, lp.phone_key, lp.is_alt FROM analytics.mv_lead_phone lp
            UNION ALL
            SELECT ll.lead_id, ll.phone_key, false FROM analytics.mv_lead_lite ll WHERE NOT ll.phone_valid AND ll.phone_key IS NOT NULL) k
      JOIN analytics.v_valid_payment_x x ON x.phone_key = k.phone_key
      ORDER BY k.lead_id, x.source, x.payment_id, k.is_alt) vp
LEFT JOIN app.core_batch b ON b.id = vp.batch_id
GROUP BY vp.lead_id;
RESET lock_timeout;

-- check: same payer count as the 077 view on main numbers until the 06:00 refresh adds the second numbers
SELECT count(*) AS payers, sum(revenue) AS revenue FROM analytics.v_lead_payment;
