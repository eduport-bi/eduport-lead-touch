-- 063 (2026-11-30): a Foundation class, on every tab (user, 2026-11-30).
--   Lead side   : a lead with an Interested Course whose course name STARTS WITH "Foundation" (Foundation Class 7/8/9 ..., Foundation SSLC)
--                 has the class group 'Foundation', whatever its own Class says (no lead's own Class says Foundation). The older tuition
--                 courses with Foundation inside the name ("Class 8 CBSE (Tuition+Foundation) 2025-26") are left out. A lead with a Foundation
--                 IC and another IC is Foundation too (24 leads on 30 Nov 2026, 17 of them with a placeholder "Update the Course" IC).
--   Bought side : a batch under the grade "Foundation Courses" is the purchased class 'Foundation' (was 'Class N CBSE'), so a Foundation
--                 lead buying Foundation is the same class (filters.ts sameClass: equal names).
-- The class group comes from two views (v_lead_lite -> mv_lead_lite, mv_touch_flat ...; v_lead_conv -> mv_payer ...); both are replaced
-- with the one expression changed, and every view built on them picks it up at the next refresh_all (the 06:00 nightly).

-- the Foundation ICs, looked up per lead
CREATE INDEX IF NOT EXISTS interested_course_foundation ON salesforce.interested_course__c (lead_master__c)
  WHERE NOT isdeleted AND course_name__c ILIKE 'Foundation%';
@@
CREATE OR REPLACE FUNCTION analytics.lead_class_group(lead_id varchar, class_raw text)
RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM salesforce.interested_course__c ic
                           WHERE ic.lead_master__c = lead_id AND NOT ic.isdeleted AND ic.course_name__c ILIKE 'Foundation%')
              THEN 'Foundation' ELSE analytics.class_group(class_raw) END
$$;
@@
-- the two views: same columns, only the class group expression changes
DO $$
DECLARE v text; d text; n int;
BEGIN
  FOREACH v IN ARRAY ARRAY['analytics.v_lead_lite', 'analytics.v_lead_conv'] LOOP
    d := pg_get_viewdef(v::regclass);
    n := (length(d) - length(replace(d, 'analytics.class_group(l.class__c) AS class_group', ''))) / length('analytics.class_group(l.class__c) AS class_group');
    IF n = 1 THEN
      EXECUTE format('CREATE OR REPLACE VIEW %s AS %s', v, replace(d, 'analytics.class_group(l.class__c) AS class_group', 'analytics.lead_class_group(l.id, l.class__c) AS class_group'));
    ELSIF position('lead_class_group(' IN d) = 0 THEN
      RAISE EXCEPTION '% : expected the class_group expression once, found %', v, n;
    END IF;
  END LOOP;
END $$;
@@
-- the purchased class: grade "Foundation Courses" -> Foundation (the rest as in sql/052)
CREATE OR REPLACE FUNCTION analytics.purchase_class(grade text, course text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT CASE
    WHEN x.t ~ 'excel|talent hunt|sample course|scholarship' OR x.g IN ('Training Module', 'Scholarship Exams') THEN 'Other'
    WHEN x.g IN ('Repeater', 'Former Programs') OR x.t ~ 'repeater|restart jee|jee \(?advanced|nts \(neet test' THEN 'Repeater'
    WHEN x.g = 'Foundation Courses' THEN 'Foundation'
    WHEN x.g = 'Crash' AND x.t ~ 'cuet' THEN 'Class 12 ' || coalesce(x.stream, '(no stream)')
    WHEN x.g = 'Crash' AND x.t ~ 'neet' THEN 'NEET Crash'
    WHEN x.g = 'Crash' THEN 'KEAM/JEE Crash'
    WHEN x.n BETWEEN 4 AND 6 THEN 'Class ' || x.n
    WHEN x.n BETWEEN 7 AND 10 AND x.t ~ 'cbse' THEN 'Class ' || x.n || ' CBSE'
    WHEN x.n BETWEEN 7 AND 10 AND x.t ~ 'english|malayalam|sslc|kerala|uss|lss|nmms|board|rapid revision' THEN 'Class ' || x.n || ' Board'
    WHEN x.n BETWEEN 7 AND 10 THEN 'Class ' || x.n
    WHEN x.n IN (11, 12) AND x.t ~ 'cbse' THEN 'Class ' || x.n || ' ' || coalesce(x.stream, 'Science') || ' CBSE'
    WHEN x.n IN (11, 12) THEN 'Class ' || x.n || ' ' || coalesce(x.stream, '(no stream)')
    ELSE 'Other' END
  FROM (
    SELECT y.g, y.t,
           coalesce(substring(y.g from '^Class (\d+)')::int, substring(y.t from 'class\s*(\d+)')::int,
             CASE WHEN y.t ~ 'sslc' THEN 10 WHEN y.t ~ 'plus one|\+1' THEN 11 WHEN y.t ~ 'plus two|\+2' THEN 12
                  WHEN y.t ~ 'lss' THEN 4 WHEN y.t ~ 'uss' THEN 7 WHEN y.t ~ 'nmms' THEN 8 END) AS n,
           coalesce(substring(y.g from '(Science|Commerce|Humanities)'),
             CASE WHEN y.t ~ 'commerce' THEN 'Commerce' WHEN y.t ~ 'humanities' THEN 'Humanities'
                  WHEN y.t ~ 'science|neet|jee|keam|cbse' THEN 'Science' END) AS stream
    FROM (SELECT grade AS g, lower(coalesce(course, '')) AS t) y) x
$fn$;
@@
-- Foundation sits right after Class 10 in every class list
CREATE OR REPLACE FUNCTION analytics.class_group_order(g text)
RETURNS int
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE g
    WHEN 'Class 4' THEN 40  WHEN 'Class 5' THEN 50  WHEN 'Class 6' THEN 60
    WHEN 'Class 7 Board'  THEN 70  WHEN 'Class 7 CBSE'  THEN 71  WHEN 'Class 7'  THEN 72
    WHEN 'Class 8 Board'  THEN 80  WHEN 'Class 8 CBSE'  THEN 81  WHEN 'Class 8'  THEN 82
    WHEN 'Class 9 Board'  THEN 90  WHEN 'Class 9 CBSE'  THEN 91  WHEN 'Class 9'  THEN 92
    WHEN 'Class 10 Board' THEN 100 WHEN 'Class 10 CBSE' THEN 101 WHEN 'Class 10' THEN 102
    WHEN 'Foundation' THEN 105
    WHEN 'Class 11 Science' THEN 110 WHEN 'Class 11 Science CBSE' THEN 111 WHEN 'Class 11 Commerce' THEN 112 WHEN 'Class 11 Humanities' THEN 113
    WHEN 'Class 11 (no stream)' THEN 114 WHEN 'Class 11 CBSE' THEN 115
    WHEN 'Class 12 Science' THEN 120 WHEN 'Class 12 Science CBSE' THEN 121 WHEN 'Class 12 Commerce' THEN 122 WHEN 'Class 12 Humanities' THEN 123
    WHEN 'Class 12 (no stream)' THEN 124 WHEN 'Class 12 CBSE' THEN 125
    WHEN 'Plus Two Completed' THEN 190 WHEN 'Repeater' THEN 200
    WHEN 'KEAM/JEE Crash' THEN 210 WHEN 'NEET Crash' THEN 220 WHEN 'NMMS' THEN 230
    WHEN 'Other' THEN 980 WHEN 'Unknown' THEN 990 ELSE 970 END
$$;
