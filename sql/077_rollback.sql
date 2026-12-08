-- 077 ROLLBACK: the definitions live on 8 Dec 2026 before sql/077 PART B. Run after hours: v_lead_payment back, then rebuild the five views
-- as *_new from these and swap them in with the same rename block as sql/077 (mv_payer_first_touch_new must read mv_payer_new).

CREATE OR REPLACE VIEW analytics.v_lead_payment AS
SELECT l.id AS lead_id,
       min(vp.payment_date) AS converted_at,
       min(vp.payment_time) AS first_payment_time,
       count(*)             AS payment_count,
       sum(vp.amount)       AS revenue,   -- amount, not total: gateway-2 payment-link rows carry the money in amount/fee and leave total = 0
       sum(COALESCE(vp.refund_amount, 0)) AS refunds,
       min(vp.user_id)      AS app_user_id,
       max(vp.payment_date) AS last_payment_date,
       max(vp.payment_date) FILTER (WHERE vp.amount > 0) AS last_paid_payment_date,   -- kept for compatibility (view columns cannot be dropped in place); unused
       string_agg(DISTINCT COALESCE(b.title, vp.course_label, 'batch ' || vp.batch_id::text), ' | ') AS courses,
       -- moment of the last valid payment: payment_time if recorded, else the record's creation time when it is on the payment day,
       -- else the end of the payment day (IST) so that any touch on that day counts as "before the payment"
       max(CASE WHEN vp.payment_time IS NOT NULL THEN vp.payment_time
                WHEN (vp.payment_created AT TIME ZONE 'Asia/Kolkata')::date = vp.payment_date THEN vp.payment_created
                ELSE ((vp.payment_date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') END) AS last_payment_at
FROM salesforce.lead_master__c l
-- 025: the paying account's own phone OR its alternative number (v_valid_payment_x has one row per payment and phone key)
JOIN analytics.v_valid_payment_x vp ON vp.phone_key = analytics.phone_key(l.mobile_number__c)
LEFT JOIN app.core_batch b ON b.id = vp.batch_id
GROUP BY l.id;

-- mv_user_lead
SELECT DISTINCT up.user_id,
    m.lead_id
   FROM analytics.mv_user_phone up
     JOIN analytics.mv_lead_lite m ON m.phone_key = up.phone_key AND m.phone_valid;

-- mv_lead_class_pay
WITH b AS (
         SELECT cb.id,
            analytics.purchase_class(cb.grade_title, cb.course_title) AS purchased_class
           FROM app.core_batch cb
          WHERE cb.grade_title IS NOT NULL OR cb.course_title IS NOT NULL
        )
 SELECT DISTINCT ll.lead_id,
    b.purchased_class,
    COALESCE("substring"(b.purchased_class, '^Class [0-9]+'::text), b.purchased_class) AS base_class,
    p.payment_date
   FROM app.home_payment p
     JOIN b ON b.id = COALESCE(p.enrollment_batch_id, p.batch_id)
     JOIN analytics.mv_user_phone up ON up.user_id = p.user_id
     JOIN analytics.mv_lead_lite ll ON ll.phone_key = up.phone_key AND ll.phone_valid
  WHERE p.payment_method = 0 AND p.deleted = false AND p.is_success = true AND p.payment_success = true AND p.payment_date IS NOT NULL;

-- mv_lead_credit_touch
WITH e AS (
         SELECT t.lead_id,
            t.touch_point,
            t.medium,
            t.campaign,
            t.touch_at,
            t.touch_id
           FROM analytics.mv_touch_flat t
          WHERE NOT (t.touch_point = 'Eduport App'::text AND (EXISTS ( SELECT 1
                   FROM analytics.mv_app_touch_called a_1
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
             JOIN analytics.mv_lead_lite l ON l.lead_id::text = e.lead_id::text AND l.phone_valid
             JOIN analytics.mv_phone_pay pp ON pp.phone_key = l.phone_key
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

-- mv_payer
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
            c.created_at
           FROM analytics.v_lead_conv c
          WHERE c.phone_key IS NOT NULL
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
            l.created_at
           FROM pay p_1
             JOIN analytics.v_user_phone up ON up.user_id = p_1.user_id
             JOIN leads l ON l.phone_key = up.phone_key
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
            ul.created_at
           FROM ul
          ORDER BY ul.user_id, ul.created_at DESC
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
                               FROM analytics.mv_app_touch_called a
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
    lead1.lead_id,
    lead1.lead_name,
    lead1.lead_stage,
    lead1.class_raw,
    lead1.class_group,
    lead1.lead_source,
    lead1.owner_name,
    lead1.lead_id IS NULL AS no_lead,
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
    COALESCE(ntb.touches_on_before, 0) AS touches_before_payment
   FROM pay p
     LEFT JOIN lead1 USING (user_id)
     LEFT JOIN lt ON lt.user_id = p.user_id AND lt.rank_app = 0
     LEFT JOIN ntb ON ntb.user_id = p.user_id;

-- mv_payer_first_touch
WITH lk AS (
         SELECT DISTINCT p_1.user_id,
            ll.lead_id,
            p_1.last_payment_date,
            p_1.last_payment_at,
            p_1.last_touch_at
           FROM analytics.mv_payer p_1
             JOIN analytics.mv_user_phone k ON k.user_id = p_1.user_id
             JOIN analytics.mv_lead_lite ll ON ll.phone_key = k.phone_key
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
                   FROM analytics.mv_app_touch_called a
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
   FROM analytics.mv_payer p
     LEFT JOIN x ON x.user_id = p.user_id
     LEFT JOIN pv ON pv.user_id = p.user_id;
