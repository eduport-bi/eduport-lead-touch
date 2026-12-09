-- =====================================================================
-- 079 (9 Dec 2026): the Converted page shows each payer under a lead that is NOT a duplicate
-- mv_payer attached the NEWEST lead on the account's numbers, which is usually the duplicate (a repeat enquiry): 4,791 payers showed a
-- duplicate lead's stage, class, source and owner, and the page could not apply the duplicates switch. Now: a lead that is not a
-- duplicate first, then the newest; still a duplicate -> its original lead (Parent_Lead_Master__c, one more step back for a duplicate of a
-- duplicate). New column lead_is_duplicate = no original found; the duplicates switch hides only those (api converted.ts).
-- Checked 9 Dec on the stored account-lead links: 4,560 move to another lead on the number, 7 to the original, 216 stay until the sync
-- fetches their originals (203 are older than the lead window; sync.ts now fetches and keeps them).
-- Run AFTER HOURS (mv_payer takes about a minute to build). Generated from the live definitions (pg_get_viewdef, 9 Dec 2026).
-- Rollback: sql/079_rollback.sql (the definitions live before this file, same build and swap).
-- The payment figures do not change: one row per paying account as before; only the attached lead's details do.
-- =====================================================================
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_first_touch_new;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_new;

SET statement_timeout = 0;
CREATE MATERIALIZED VIEW analytics.mv_payer_new AS
WITH pay AS (
         SELECT vp.user_id,
            (array_agg(vp.phone_key ORDER BY (vp.source = 'app'::text) DESC, vp.phone_key))[1] AS phone_key,
            min(vp.payment_date) AS first_payment_date,
            max(vp.payment_date) AS last_payment_date,
            max(
                CASE
                    WHEN (vp.payment_time IS NOT NULL) THEN vp.payment_time
                    WHEN (((vp.payment_created AT TIME ZONE 'Asia/Kolkata'::text))::date = vp.payment_date) THEN vp.payment_created
                    ELSE (((vp.payment_date + 1))::timestamp without time zone AT TIME ZONE 'Asia/Kolkata'::text)
                END) AS last_payment_at,
            (count(*))::integer AS payments,
            sum(vp.amount) AS revenue,
            (count(*) FILTER (WHERE (vp.payment_method = 0)))::integer AS payments_m0,
            (count(*) FILTER (WHERE (vp.payment_method <> 0)))::integer AS payments_m1,
            min(vp.payment_date) FILTER (WHERE (vp.payment_method = 0)) AS first_payment_date_m0,
            string_agg(DISTINCT COALESCE(b.title, vp.course_label, ('batch '::text || (vp.batch_id)::text)), ' | '::text) AS courses,
            string_agg(DISTINCT COALESCE(b.grade_title, vp.grade_label, 'No Grade On Batch'::text), ' | '::text) AS grades,
            bool_or((vp.source = 'ujra'::text)) AS has_ujra,
            bool_or((vp.source = 'app'::text)) AS has_app
           FROM (analytics.v_paid_any vp
             LEFT JOIN app.core_batch b ON ((b.id = vp.batch_id)))
          WHERE (vp.user_id IS NOT NULL)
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
           FROM (analytics.v_lead_conv c
             JOIN analytics.v_lead_phone lk ON (((lk.lead_id)::text = (c.lead_id)::text)))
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
           FROM ((pay p_1
             JOIN analytics.v_user_phone up ON ((up.user_id = p_1.user_id)))
             JOIN leads l ON ((l.match_key = up.phone_key)))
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
          -- 079 (9 Dec 2026): a lead that is not a duplicate first, then the newest (was: the newest, which is usually the duplicate)
          ORDER BY ul.user_id, ul.is_duplicate, ul.created_at DESC
        ), lead2 AS (
         -- 079: still a duplicate (no other lead on the account's numbers) -> its original lead (Parent_Lead_Master__c), one more step back
         -- when that one is a duplicate too; the sync fetches and keeps these originals (sync.ts syncMissingLeads / cleanup, 9 Dec 2026)
         SELECT l1.user_id,
            CASE WHEN o.lead_id IS NOT NULL THEN o.lead_id ELSE l1.lead_id END AS lead_id,
            CASE WHEN o.lead_id IS NOT NULL THEN o.lead_name ELSE l1.lead_name END AS lead_name,
            CASE WHEN o.lead_id IS NOT NULL THEN o.lead_stage ELSE l1.lead_stage END AS lead_stage,
            CASE WHEN o.lead_id IS NOT NULL THEN o.class_raw ELSE l1.class_raw END AS class_raw,
            CASE WHEN o.lead_id IS NOT NULL THEN o.class_group ELSE l1.class_group END AS class_group,
            CASE WHEN o.lead_id IS NOT NULL THEN o.lead_source ELSE l1.lead_source END AS lead_source,
            CASE WHEN o.lead_id IS NOT NULL THEN o.owner_name ELSE l1.owner_name END AS owner_name,
            (o.lead_id IS NULL AND l1.is_duplicate) AS lead_is_duplicate
           FROM lead1 l1
             LEFT JOIN analytics.v_lead_conv p1 ON l1.is_duplicate AND p1.lead_id = l1.parent_lead_id
             LEFT JOIN analytics.v_lead_conv p2 ON p1.is_duplicate AND p2.lead_id = p1.parent_lead_id
             LEFT JOIN analytics.v_lead_conv o ON o.lead_id = CASE WHEN NOT p1.is_duplicate THEN p1.lead_id WHEN NOT p2.is_duplicate THEN p2.lead_id END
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
           FROM (ul
             JOIN analytics.mv_touch_flat t ON (((t.lead_id)::text = (ul.lead_id)::text)))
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
                            WHEN ((x_1.touch_point = 'Eduport App'::text) AND (EXISTS ( SELECT 1
                               FROM analytics.mv_app_touch_called a
                              WHERE ((a.touch_id)::text = (x_1.touch_id)::text)))) THEN 1
                            ELSE 0
                        END AS rank_app
                   FROM (touches x_1
                     JOIN pay p_1 USING (user_id))
                  WHERE (x_1.touch_date <= p_1.last_payment_date)) x
          ORDER BY x.user_id, x.rank_app, x.touch_at DESC, x.touch_id DESC
        ), ntb AS (
         SELECT x.user_id,
            (count(*) FILTER (WHERE (x.touch_date <= p_1.last_payment_date)))::integer AS touches_on_before
           FROM (touches x
             JOIN pay p_1 USING (user_id))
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
    (lead2.lead_id IS NULL) AS no_lead,
    lt.touch_at AS last_touch_at,
    lt.touch_id AS last_touch_id,
    COALESCE(lt.touch_point, 'No Touch Before Payment'::text) AS last_touch_point,
    COALESCE(lt.source, 'No Touch Before Payment'::text) AS last_touch_source,
    COALESCE(lt.medium, 'No Touch Before Payment'::text) AS last_touch_medium,
    COALESCE(lt.campaign, 'No Touch Before Payment'::text) AS last_touch_campaign,
    COALESCE(lt.staff,
        CASE
            WHEN (lt.touch_id IS NULL) THEN 'No Touch Before Payment'::text
            ELSE '(Blank)'::text
        END) AS last_touch_staff,
    COALESCE(ntb.touches_on_before, 0) AS touches_before_payment,
    COALESCE(lead2.lead_is_duplicate, false) AS lead_is_duplicate
   FROM (((pay p
     LEFT JOIN lead2 USING (user_id))
     LEFT JOIN lt ON (((lt.user_id = p.user_id) AND (lt.rank_app = 0))))
     LEFT JOIN ntb ON ((ntb.user_id = p.user_id)));
CREATE UNIQUE INDEX mv_payer_new_pk ON analytics.mv_payer_new (user_id);
CREATE INDEX mv_payer_new_last_pay ON analytics.mv_payer_new (last_payment_date);
CREATE INDEX mv_payer_new_phone ON analytics.mv_payer_new (phone_key);

-- built on mv_payer_new, so after the rename it reads the new mv_payer
CREATE MATERIALIZED VIEW analytics.mv_payer_first_touch_new AS
WITH lk AS (
         SELECT DISTINCT p_1.user_id,
            ll.lead_id,
            p_1.last_payment_date,
            p_1.last_payment_at,
            p_1.last_touch_at
           FROM ((analytics.mv_payer_new p_1
             JOIN analytics.mv_user_phone k ON ((k.user_id = p_1.user_id)))
             JOIN analytics.mv_lead_phone ll ON ((ll.phone_key = k.phone_key)))
        ), x AS (
         SELECT DISTINCT ON (lk.user_id) lk.user_id,
            t.touch_id,
            t.touch_at,
            t.touch_point,
            t.source,
            t.medium,
            t.campaign,
            t.staff
           FROM (lk
             JOIN analytics.mv_touch_flat t ON (((t.lead_id)::text = (lk.lead_id)::text)))
          WHERE ((t.touch_date <= lk.last_payment_date) AND (NOT ((t.touch_point = 'Eduport App'::text) AND (EXISTS ( SELECT 1
                   FROM analytics.mv_app_touch_called a
                  WHERE ((a.touch_id)::text = (t.touch_id)::text))))))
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
           FROM (lk
             JOIN analytics.mv_touch_flat t ON (((t.lead_id)::text = (lk.lead_id)::text)))
          WHERE ((lk.last_touch_at IS NOT NULL) AND (t.touch_at < lk.last_touch_at) AND (t.touch_date <= lk.last_payment_date))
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
            WHEN (x.touch_id IS NULL) THEN 'No Touch Before Payment'::text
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
            WHEN (pv.touch_id IS NULL) THEN 'No Earlier Touch'::text
            ELSE '(Blank)'::text
        END) AS prev_touch_staff
   FROM ((analytics.mv_payer_new p
     LEFT JOIN x ON ((x.user_id = p.user_id)))
     LEFT JOIN pv ON ((pv.user_id = p.user_id)));
CREATE UNIQUE INDEX mv_payer_first_touch_new_pk ON analytics.mv_payer_first_touch_new (user_id);

-- same read access as the live tables (Metabase)
GRANT SELECT ON analytics.mv_payer_new, analytics.mv_payer_first_touch_new TO metabase_ro;

-- ---------------------------------------------------------------- swap (one short transaction)
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch RENAME TO mv_payer_first_touch_old;
ALTER MATERIALIZED VIEW analytics.mv_payer RENAME TO mv_payer_old;
ALTER MATERIALIZED VIEW analytics.mv_payer_new RENAME TO mv_payer;
ALTER MATERIALIZED VIEW analytics.mv_payer_first_touch_new RENAME TO mv_payer_first_touch;
ALTER INDEX analytics.mv_payer_pk RENAME TO mv_payer_old_pk;
ALTER INDEX analytics.mv_payer_new_pk RENAME TO mv_payer_pk;
ALTER INDEX analytics.mv_payer_last_pay RENAME TO mv_payer_old_last_pay;
ALTER INDEX analytics.mv_payer_new_last_pay RENAME TO mv_payer_last_pay;
ALTER INDEX analytics.mv_payer_phone RENAME TO mv_payer_old_phone;
ALTER INDEX analytics.mv_payer_new_phone RENAME TO mv_payer_phone;
ALTER INDEX analytics.mv_payer_first_touch_pk RENAME TO mv_payer_first_touch_old_pk;
ALTER INDEX analytics.mv_payer_first_touch_new_pk RENAME TO mv_payer_first_touch_pk;
COMMIT;

DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_first_touch_old;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_payer_old;

-- check: payers on a duplicate lead (expect about 216 until the sync fetches the originals, 0 duplicates shown with the switch off)
SELECT count(*) AS payers, count(*) FILTER (WHERE lead_is_duplicate) AS still_on_duplicate FROM analytics.mv_payer;
