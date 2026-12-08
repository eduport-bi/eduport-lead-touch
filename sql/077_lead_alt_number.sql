-- =====================================================================
-- 077_lead_alt_number.sql (2026-12-08): payments are matched to a lead through BOTH of its Salesforce numbers (Mobile_Number__c and
-- Alternative_Mobile_Number__c), against both numbers of the paying account (own phone, alternative number; unchanged since sql/025).
-- Found on the Mission 49 campaign: 15 of DM's 16 extra conversions paid from the lead's second number (83 -> 98 paying leads).
-- One payment still counts ONCE per lead (dedup on payment id) and ONCE per account on the Converted page (mv_payer keeps one row per user).
--
-- PART A (light, any time; run BEFORE the sync code that reads the field is pushed):
--   the column, the lead -> numbers view and its small materialized copy. Nothing the site reads changes.
-- PART B (heavy, AFTER HOURS only; with "deploy"): v_lead_payment on both numbers; the five materialized views rebuilt as *_new and
--   swapped in by rename in one short transaction (lock_timeout 10 s); mv_lead_phone added to refresh_all. mv_touch_flat (converted,
--   revenue, courses) takes the new numbers at the next refresh_all (06:00).
-- Rollback: sql/077_rollback.sql holds the definitions live before PART B; rebuild them as *_new and run the same swap.
--   The column and mv_lead_phone can stay.
-- Generated from the live definitions (pg_get_viewdef, 8 Dec 2026) with checked one-place edits.
-- =====================================================================

-- ---------------------------------------------------------------- PART A
SET lock_timeout = '10s';
ALTER TABLE salesforce.lead_master__c ADD COLUMN IF NOT EXISTS alternative_mobile_number__c text;
RESET lock_timeout;
@@
-- every number of a lead that can match a payment: the main one exactly as before (sql/025 used phone_key(mobile) unconditionally),
-- the second one only when it is a valid number different from the main one
CREATE OR REPLACE VIEW analytics.v_lead_phone AS
SELECT l.id AS lead_id, analytics.phone_key(l.mobile_number__c) AS phone_key, false AS is_alt, analytics.phone_key_valid(l.mobile_number__c) AS valid
FROM salesforce.lead_master__c l WHERE analytics.phone_key(l.mobile_number__c) IS NOT NULL
UNION ALL
SELECT l.id, analytics.phone_key(l.alternative_mobile_number__c), true, true
FROM salesforce.lead_master__c l
WHERE analytics.phone_key_valid(l.alternative_mobile_number__c)
  AND analytics.phone_key(l.alternative_mobile_number__c) IS DISTINCT FROM analytics.phone_key(l.mobile_number__c);
@@
-- the valid numbers only (what the site's lookups use: mv_lead_lite.phone_valid before); by lead and by number
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_lead_phone AS
SELECT lead_id, phone_key, is_alt FROM analytics.v_lead_phone WHERE valid WITH DATA;
CREATE UNIQUE INDEX IF NOT EXISTS mv_lead_phone_pk ON analytics.mv_lead_phone (lead_id, phone_key);
CREATE INDEX IF NOT EXISTS mv_lead_phone_phone ON analytics.mv_lead_phone (phone_key, lead_id);
@@
-- ---------------------------------------------------------------- PART B (after hours)
-- the lead's payments: through either number; one row per payment (an account whose own and alternative numbers are the lead's two
-- numbers would otherwise count each payment twice). Same columns as sql/041.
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
      FROM analytics.v_lead_phone k
      JOIN analytics.v_valid_payment_x x ON x.phone_key = k.phone_key
      ORDER BY k.lead_id, x.source, x.payment_id, k.is_alt) vp
LEFT JOIN app.core_batch b ON b.id = vp.batch_id
GROUP BY vp.lead_id;
@@
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_first_touch_new; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_new;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_user_lead_new; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_lead_class_pay_new; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_lead_credit_touch_new;
@@
CREATE MATERIALIZED VIEW analytics.mv_user_lead_new AS
SELECT DISTINCT up.user_id,
    m.lead_id
   FROM analytics.mv_user_phone up
     JOIN analytics.mv_lead_phone m ON m.phone_key = up.phone_key
WITH DATA;
CREATE UNIQUE INDEX mv_user_lead_new_pk ON analytics.mv_user_lead_new (user_id, lead_id);
CREATE INDEX mv_user_lead_new_lead ON analytics.mv_user_lead_new (lead_id, user_id);   -- new: the lead lists look accounts up by lead
@@
CREATE MATERIALIZED VIEW analytics.mv_lead_class_pay_new AS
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
     JOIN analytics.mv_lead_phone ll ON ll.phone_key = up.phone_key
  WHERE p.payment_method = 0 AND p.deleted = false AND p.is_success = true AND p.payment_success = true AND p.payment_date IS NOT NULL
WITH DATA;
CREATE UNIQUE INDEX mv_lead_class_pay_new_pk ON analytics.mv_lead_class_pay_new (lead_id, purchased_class, payment_date);
CREATE INDEX mv_lead_class_pay_new_class ON analytics.mv_lead_class_pay_new (purchased_class, payment_date, lead_id);
@@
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
             JOIN ( SELECT l.lead_id, min(pp_1.first_pay) AS first_pay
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
     LEFT JOIN payt y ON y.lead_id::text = a.lead_id::text
WITH DATA;
CREATE UNIQUE INDEX mv_lead_credit_touch_new_pk ON analytics.mv_lead_credit_touch_new (lead_id);
@@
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
            c.created_at
            , lk.phone_key AS match_key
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
            l.created_at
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
     LEFT JOIN ntb ON ntb.user_id = p.user_id
WITH DATA;
CREATE UNIQUE INDEX mv_payer_new_pk ON analytics.mv_payer_new (user_id);
CREATE INDEX mv_payer_new_last_pay ON analytics.mv_payer_new (last_payment_date);
CREATE INDEX mv_payer_new_phone ON analytics.mv_payer_new (phone_key);
@@
-- built on mv_payer_new, so after the rename it reads the new mv_payer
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
   FROM analytics.mv_payer_new p
     LEFT JOIN x ON x.user_id = p.user_id
     LEFT JOIN pv ON pv.user_id = p.user_id
WITH DATA;
CREATE UNIQUE INDEX mv_payer_first_touch_new_pk ON analytics.mv_payer_first_touch_new (user_id);
@@
-- the swap: one short transaction; a long-running reader holding a lock makes it fail after 10 s instead of queueing the site behind it
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch RENAME TO mv_payer_first_touch_old;
ALTER MATERIALIZED VIEW analytics.mv_payer RENAME TO mv_payer_old;
ALTER MATERIALIZED VIEW analytics.mv_user_lead RENAME TO mv_user_lead_old;
ALTER MATERIALIZED VIEW analytics.mv_lead_class_pay RENAME TO mv_lead_class_pay_old;
ALTER MATERIALIZED VIEW analytics.mv_lead_credit_touch RENAME TO mv_lead_credit_touch_old;
ALTER MATERIALIZED VIEW analytics.mv_payer_new RENAME TO mv_payer;
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch_new RENAME TO mv_payer_first_touch;
ALTER MATERIALIZED VIEW analytics.mv_user_lead_new RENAME TO mv_user_lead;
ALTER MATERIALIZED VIEW analytics.mv_lead_class_pay_new RENAME TO mv_lead_class_pay;
ALTER MATERIALIZED VIEW analytics.mv_lead_credit_touch_new RENAME TO mv_lead_credit_touch;
ALTER INDEX analytics.mv_payer_pk RENAME TO mv_payer_old_pk; ALTER INDEX analytics.mv_payer_new_pk RENAME TO mv_payer_pk;
ALTER INDEX analytics.mv_payer_last_pay RENAME TO mv_payer_old_last_pay; ALTER INDEX analytics.mv_payer_new_last_pay RENAME TO mv_payer_last_pay;
ALTER INDEX analytics.mv_payer_phone RENAME TO mv_payer_old_phone; ALTER INDEX analytics.mv_payer_new_phone RENAME TO mv_payer_phone;
ALTER INDEX analytics.mv_payer_first_touch_pk RENAME TO mv_payer_first_touch_old_pk; ALTER INDEX analytics.mv_payer_first_touch_new_pk RENAME TO mv_payer_first_touch_pk;
ALTER INDEX analytics.mv_user_lead_pk RENAME TO mv_user_lead_old_pk; ALTER INDEX analytics.mv_user_lead_new_pk RENAME TO mv_user_lead_pk;
ALTER INDEX analytics.mv_user_lead_new_lead RENAME TO mv_user_lead_lead;
ALTER INDEX analytics.mv_lead_class_pay_pk RENAME TO mv_lead_class_pay_old_pk; ALTER INDEX analytics.mv_lead_class_pay_new_pk RENAME TO mv_lead_class_pay_pk;
ALTER INDEX analytics.mv_lead_class_pay_class RENAME TO mv_lead_class_pay_old_class; ALTER INDEX analytics.mv_lead_class_pay_new_class RENAME TO mv_lead_class_pay_class;
ALTER INDEX analytics.mv_lead_credit_touch_pk RENAME TO mv_lead_credit_touch_old_pk; ALTER INDEX analytics.mv_lead_credit_touch_new_pk RENAME TO mv_lead_credit_touch_pk;
COMMIT;
@@
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_first_touch_old; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_old;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_user_lead_old; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_lead_class_pay_old; DROP MATERIALIZED VIEW IF EXISTS analytics.mv_lead_credit_touch_old;
@@
-- refresh_all: mv_lead_phone right after mv_lead_lite (before mv_user_lead, which reads it); exactly once
DO $$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('analytics.refresh_all(boolean)'::regprocedure);
  IF position('analytics.mv_lead_phone' IN d) = 0 THEN
    IF (length(d) - length(replace(d, '''analytics.mv_lead_lite'',', ''))) / length('''analytics.mv_lead_lite'',') <> 1 THEN
      RAISE EXCEPTION 'refresh_all: mv_lead_lite not listed exactly once'; END IF;
    d := replace(d, '''analytics.mv_lead_lite'',', '''analytics.mv_lead_lite'', ''analytics.mv_lead_phone'',');
    EXECUTE d;
  END IF;
END $$;
