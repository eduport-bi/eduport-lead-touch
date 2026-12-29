-- 085 (2026-12-29): the Eduport App 5-day rule counts ANY connected Sales call, incoming or outgoing (user, 29 Dec 2026:
-- "change it to any connected call within the 5 days"). Was (sql/068, 2 Dec): only an OUTGOING, connected Sales call.
-- An Eduport App touch gets no credit when a Sales BDE had a connected call with the lead's number in the 5 days before the touch
-- the touch before it gets the credit, or No Touch Before Payment when there is none. Missed and not-connected calls still do not count.
-- Built from the live definitions of 29 Dec 2026 (pg_get_viewdef); only the call_type filter is removed.
-- PART A builds the four views NEXT TO the live ones (*_new): nothing the site reads changes. PART B swaps them in.
-- Rollback: sql/085_rollback.sql (same steps, the outgoing-only rule).

-- ======================= PART A (safe at any time, but heavy: after 6 pm IST)

DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_first_touch_new, analytics.mv_payer_new, analytics.mv_lead_credit_touch_new, analytics.mv_app_touch_called_new;

CREATE MATERIALIZED VIEW analytics.mv_app_touch_called_new AS
SELECT t.touch_id
   FROM analytics.mv_touch_flat t
     JOIN analytics.mv_lead_lite l ON l.lead_id::text = t.lead_id::text AND l.phone_valid
  WHERE t.touch_point = 'Eduport App'::text AND (EXISTS ( SELECT 1
           FROM callyzer.calls c5
          WHERE c5.number_last10 = l.phone_key AND c5.started_at >= (t.touch_at - '5 days'::interval) AND c5.started_at < t.touch_at AND c5.is_connected AND (c5.employee_code IN ( SELECT e.employee_code
                   FROM callyzer.employees e
                  WHERE e.department = 'Sales'::text))));

CREATE UNIQUE INDEX mv_app_touch_called_new_pk ON analytics.mv_app_touch_called_new (touch_id);

CREATE MATERIALIZED VIEW analytics.mv_payer_new AS
WITH pay AS (
         SELECT vp.user_id,
            (array_agg(vp.phone_key ORDER BY (vp.source = 'app'::text) DESC, vp.phone_key))[1] AS phone_key,
            min(vp.payment_date) AS first_payment_date,
            max(vp.payment_date) AS last_payment_date,
            max(
                CASE
                    WHEN vp.payment_time IS NOT NULL THEN vp.payment_time
                    WHEN (vp.payment_created AT TIME ZONE 'Asia/Kolkata'::text)::date = vp.payment_date THEN vp.payment_created
                    ELSE ((vp.payment_date + 1)::timestamp without time zone AT TIME ZONE 'Asia/Kolkata'::text)
                END) AS last_payment_at,
            count(*)::integer AS payments,
            sum(vp.amount) AS revenue,
            count(*) FILTER (WHERE vp.payment_method = 0)::integer AS payments_m0,
            count(*) FILTER (WHERE vp.payment_method <> 0)::integer AS payments_m1,
            min(vp.payment_date) FILTER (WHERE vp.payment_method = 0) AS first_payment_date_m0,
            string_agg(DISTINCT COALESCE(b.title, vp.course_label, 'batch '::text || vp.batch_id::text), ' | '::text) AS courses,
            string_agg(DISTINCT COALESCE(b.grade_title, vp.grade_label, 'No Grade On Batch'::text), ' | '::text) AS grades,
            bool_or(vp.source = 'ujra'::text) AS has_ujra,
            bool_or(vp.source = 'app'::text) AS has_app
           FROM analytics.v_paid_any vp
             LEFT JOIN app.core_batch b ON b.id = vp.batch_id
          WHERE vp.user_id IS NOT NULL
          GROUP BY vp.user_id
        ), leads AS (
         SELECT c.lead_id,
            c.phone_key,
            c.lead_name,
            c.lead_stage,
            c.class_raw,
            c.class_group,
            c.lead_source,
            c.owner_name,
            c.created_at,
            c.is_duplicate,
            c.parent_lead_id,
            lk.phone_key AS match_key
           FROM analytics.v_lead_conv c
             JOIN analytics.v_lead_phone lk ON lk.lead_id::text = c.lead_id::text
        ), ul AS (
         SELECT DISTINCT p_1.user_id,
            l.lead_id,
            l.phone_key,
            l.lead_name,
            l.lead_stage,
            l.class_raw,
            l.class_group,
            l.lead_source,
            l.owner_name,
            l.created_at,
            l.is_duplicate,
            l.parent_lead_id
           FROM pay p_1
             JOIN analytics.v_user_phone up ON up.user_id = p_1.user_id
             JOIN leads l ON l.match_key = up.phone_key
        ), lead1 AS (
         SELECT DISTINCT ON (ul.user_id) ul.user_id,
            ul.lead_id,
            ul.phone_key,
            ul.lead_name,
            ul.lead_stage,
            ul.class_raw,
            ul.class_group,
            ul.lead_source,
            ul.owner_name,
            ul.created_at,
            ul.is_duplicate,
            ul.parent_lead_id
           FROM ul
          ORDER BY ul.user_id, ul.is_duplicate, ul.created_at DESC
        ), lead2 AS (
         SELECT l1.user_id,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.lead_id
                    ELSE l1.lead_id
                END AS lead_id,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.lead_name
                    ELSE l1.lead_name
                END AS lead_name,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.lead_stage
                    ELSE l1.lead_stage
                END AS lead_stage,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.class_raw
                    ELSE l1.class_raw
                END AS class_raw,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.class_group
                    ELSE l1.class_group
                END AS class_group,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.lead_source
                    ELSE l1.lead_source
                END AS lead_source,
                CASE
                    WHEN o.lead_id IS NOT NULL THEN o.owner_name
                    ELSE l1.owner_name
                END AS owner_name,
            o.lead_id IS NULL AND l1.is_duplicate AS lead_is_duplicate
           FROM lead1 l1
             LEFT JOIN analytics.v_lead_conv p1 ON l1.is_duplicate AND p1.lead_id::text = l1.parent_lead_id::text
             LEFT JOIN analytics.v_lead_conv p2 ON p1.is_duplicate AND p2.lead_id::text = p1.parent_lead_id::text
             LEFT JOIN analytics.v_lead_conv o ON o.lead_id::text =
                CASE
                    WHEN NOT p1.is_duplicate THEN p1.lead_id
                    WHEN NOT p2.is_duplicate THEN p2.lead_id
                    ELSE NULL::character varying
                END::text
        ), touches AS (
         SELECT ul.user_id,
            t.touch_id,
            t.touch_at,
            t.touch_date,
            t.touch_point,
            t.source,
            t.medium,
            t.campaign,
            t.staff,
            t.lead_id
           FROM ul
             JOIN analytics.mv_touch_flat t ON t.lead_id::text = ul.lead_id::text
        ), lt AS (
         SELECT DISTINCT ON (x.user_id) x.user_id,
            x.touch_id,
            x.touch_at,
            x.touch_date,
            x.touch_point,
            x.source,
            x.medium,
            x.campaign,
            x.staff,
            x.lead_id,
            x.rank_app
           FROM ( SELECT x_1.user_id,
                    x_1.touch_id,
                    x_1.touch_at,
                    x_1.touch_date,
                    x_1.touch_point,
                    x_1.source,
                    x_1.medium,
                    x_1.campaign,
                    x_1.staff,
                    x_1.lead_id,
                        CASE
                            WHEN x_1.touch_point = 'Eduport App'::text AND (EXISTS ( SELECT 1
                               FROM analytics.mv_app_touch_called_new a
                              WHERE a.touch_id::text = x_1.touch_id::text)) THEN 1
                            ELSE 0
                        END AS rank_app
                   FROM touches x_1
                     JOIN pay p_1 USING (user_id)
                  WHERE x_1.touch_date <= p_1.last_payment_date) x
          ORDER BY x.user_id, x.rank_app, x.touch_at DESC, x.touch_id DESC
        ), ntb AS (
         SELECT x.user_id,
            count(*) FILTER (WHERE x.touch_date <= p_1.last_payment_date)::integer AS touches_on_before
           FROM touches x
             JOIN pay p_1 USING (user_id)
          GROUP BY x.user_id
        )
 SELECT p.user_id,
    p.phone_key,
    p.first_payment_date,
    p.last_payment_date,
    p.last_payment_at,
    p.payments,
    p.revenue,
    p.courses,
    p.grades,
    p.has_ujra,
    p.has_app,
    p.payments_m0,
    p.payments_m1,
    p.first_payment_date_m0,
    lead2.lead_id,
    lead2.lead_name,
    lead2.lead_stage,
    lead2.class_raw,
    lead2.class_group,
    lead2.lead_source,
    lead2.owner_name,
    lead2.lead_id IS NULL AS no_lead,
    lt.touch_at AS last_touch_at,
    lt.touch_id AS last_touch_id,
    COALESCE(lt.touch_point, 'No Touch Before Payment'::text) AS last_touch_point,
    COALESCE(lt.source, 'No Touch Before Payment'::text) AS last_touch_source,
    COALESCE(lt.medium, 'No Touch Before Payment'::text) AS last_touch_medium,
    COALESCE(lt.campaign, 'No Touch Before Payment'::text) AS last_touch_campaign,
    COALESCE(lt.staff,
        CASE
            WHEN lt.touch_id IS NULL THEN 'No Touch Before Payment'::text
            ELSE '(Blank)'::text
        END) AS last_touch_staff,
    COALESCE(ntb.touches_on_before, 0) AS touches_before_payment,
    COALESCE(lead2.lead_is_duplicate, false) AS lead_is_duplicate
   FROM pay p
     LEFT JOIN lead2 USING (user_id)
     LEFT JOIN lt ON lt.user_id = p.user_id AND lt.rank_app = 0
     LEFT JOIN ntb ON ntb.user_id = p.user_id;

CREATE UNIQUE INDEX mv_payer_new_pk ON analytics.mv_payer_new (user_id);

CREATE INDEX mv_payer_new_last_pay ON analytics.mv_payer_new (last_payment_date);

CREATE INDEX mv_payer_new_phone ON analytics.mv_payer_new (phone_key);

CREATE MATERIALIZED VIEW analytics.mv_payer_first_touch_new AS
WITH lk AS (
         SELECT DISTINCT p_1.user_id,
            ll.lead_id,
            p_1.last_payment_date,
            p_1.last_payment_at,
            p_1.last_touch_at
           FROM analytics.mv_payer_new p_1
             JOIN analytics.mv_user_phone k ON k.user_id = p_1.user_id
             JOIN analytics.mv_lead_phone ll ON ll.phone_key = k.phone_key
        ), x AS (
         SELECT DISTINCT ON (lk.user_id) lk.user_id,
            t.touch_id,
            t.touch_at,
            t.touch_point,
            t.source,
            t.medium,
            t.campaign,
            t.staff
           FROM lk
             JOIN analytics.mv_touch_flat t ON t.lead_id::text = lk.lead_id::text
          WHERE t.touch_date <= lk.last_payment_date AND NOT (t.touch_point = 'Eduport App'::text AND (EXISTS ( SELECT 1
                   FROM analytics.mv_app_touch_called_new a
                  WHERE a.touch_id::text = t.touch_id::text)))
          ORDER BY lk.user_id, t.touch_at, t.touch_id
        ), pv AS (
         SELECT DISTINCT ON (lk.user_id) lk.user_id,
            t.touch_id,
            t.touch_at,
            t.touch_point,
            t.source,
            t.medium,
            t.campaign,
            t.staff
           FROM lk
             JOIN analytics.mv_touch_flat t ON t.lead_id::text = lk.lead_id::text
          WHERE lk.last_touch_at IS NOT NULL AND t.touch_at < lk.last_touch_at AND t.touch_date <= lk.last_payment_date
          ORDER BY lk.user_id, t.touch_at DESC, t.touch_id DESC
        )
 SELECT p.user_id,
    x.touch_id AS first_touch_id,
    x.touch_at AS first_touch_at,
    COALESCE(x.touch_point, 'No Touch Before Payment'::text) AS first_touch_point,
    COALESCE(x.source, 'No Touch Before Payment'::text) AS first_touch_source,
    COALESCE(x.medium, 'No Touch Before Payment'::text) AS first_touch_medium,
    COALESCE(x.campaign, 'No Touch Before Payment'::text) AS first_touch_campaign,
    COALESCE(x.staff,
        CASE
            WHEN x.touch_id IS NULL THEN 'No Touch Before Payment'::text
            ELSE '(Blank)'::text
        END) AS first_touch_staff,
    pv.touch_id AS prev_touch_id,
    pv.touch_at AS prev_touch_at,
    COALESCE(pv.touch_point, 'No Earlier Touch'::text) AS prev_touch_point,
    COALESCE(pv.source, 'No Earlier Touch'::text) AS prev_touch_source,
    COALESCE(pv.medium, 'No Earlier Touch'::text) AS prev_touch_medium,
    COALESCE(pv.campaign, 'No Earlier Touch'::text) AS prev_touch_campaign,
    COALESCE(pv.staff,
        CASE
            WHEN pv.touch_id IS NULL THEN 'No Earlier Touch'::text
            ELSE '(Blank)'::text
        END) AS prev_touch_staff
   FROM analytics.mv_payer_new p
     LEFT JOIN x ON x.user_id = p.user_id
     LEFT JOIN pv ON pv.user_id = p.user_id;

CREATE UNIQUE INDEX mv_payer_first_touch_new_pk ON analytics.mv_payer_first_touch_new (user_id);

CREATE MATERIALIZED VIEW analytics.mv_lead_credit_touch_new AS
WITH e AS (
         SELECT t.lead_id,
            t.touch_point,
            t.medium,
            t.campaign,
            t.touch_at,
            t.touch_id
           FROM analytics.mv_touch_flat t
          WHERE NOT (t.touch_point = 'Eduport App'::text AND (EXISTS ( SELECT 1
                   FROM analytics.mv_app_touch_called_new a_1
                  WHERE a_1.touch_id::text = t.touch_id::text)))
        ), anyt AS (
         SELECT DISTINCT ON (e.lead_id) e.lead_id,
            e.touch_point,
            e.medium,
            e.campaign
           FROM e
          ORDER BY e.lead_id, e.touch_at DESC, e.touch_id DESC
        ), payt AS (
         SELECT DISTINCT ON (e.lead_id) e.lead_id,
            e.touch_point,
            e.medium,
            e.campaign
           FROM e
             JOIN ( SELECT l.lead_id,
                    min(pp_1.first_pay) AS first_pay
                   FROM analytics.mv_lead_phone l
                     JOIN analytics.mv_phone_pay pp_1 ON pp_1.phone_key = l.phone_key
                  GROUP BY l.lead_id) pp ON pp.lead_id::text = e.lead_id::text
          WHERE e.touch_at < ((pp.first_pay + 1)::timestamp without time zone AT TIME ZONE 'Asia/Kolkata'::text)
          ORDER BY e.lead_id, e.touch_at DESC, e.touch_id DESC
        )
 SELECT a.lead_id,
    a.touch_point AS any_tp,
    a.medium AS any_medium,
    a.campaign AS any_campaign,
    y.touch_point AS pay_tp,
    y.medium AS pay_medium,
    y.campaign AS pay_campaign
   FROM anyt a
     LEFT JOIN payt y ON y.lead_id::text = a.lead_id::text;

CREATE UNIQUE INDEX mv_lead_credit_touch_new_pk ON analytics.mv_lead_credit_touch_new (lead_id);

-- ======================= PART B (only with "deploy"): ONE transaction
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch RENAME TO mv_payer_first_touch_old;
ALTER MATERIALIZED VIEW analytics.mv_payer RENAME TO mv_payer_old;
ALTER MATERIALIZED VIEW analytics.mv_lead_credit_touch RENAME TO mv_lead_credit_touch_old;
ALTER MATERIALIZED VIEW analytics.mv_app_touch_called RENAME TO mv_app_touch_called_old;
ALTER MATERIALIZED VIEW analytics.mv_app_touch_called_new RENAME TO mv_app_touch_called;
ALTER MATERIALIZED VIEW analytics.mv_payer_new RENAME TO mv_payer;
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch_new RENAME TO mv_payer_first_touch;
ALTER MATERIALIZED VIEW analytics.mv_lead_credit_touch_new RENAME TO mv_lead_credit_touch;
DROP MATERIALIZED VIEW analytics.mv_payer_first_touch_old;
DROP MATERIALIZED VIEW analytics.mv_payer_old;
DROP MATERIALIZED VIEW analytics.mv_lead_credit_touch_old;
DROP MATERIALIZED VIEW analytics.mv_app_touch_called_old;
ALTER INDEX analytics.mv_app_touch_called_new_pk RENAME TO mv_app_touch_called_pk;
ALTER INDEX analytics.mv_payer_new_pk RENAME TO mv_payer_pk;
ALTER INDEX analytics.mv_payer_new_last_pay RENAME TO mv_payer_last_pay;
ALTER INDEX analytics.mv_payer_new_phone RENAME TO mv_payer_phone;
ALTER INDEX analytics.mv_payer_first_touch_new_pk RENAME TO mv_payer_first_touch_pk;
ALTER INDEX analytics.mv_lead_credit_touch_new_pk RENAME TO mv_lead_credit_touch_pk;
GRANT SELECT ON analytics.mv_app_touch_called, analytics.mv_payer, analytics.mv_payer_first_touch, analytics.mv_lead_credit_touch TO metabase_ro;
COMMIT;
-- refresh_all lists the views by name, so its order stays as it is.
-- Stored answers keep the old credit until the data version changes (next refresh_all or sync); a deploy also resets the cache.
