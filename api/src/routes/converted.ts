import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { AppEnv, Role } from '../env';
import { handle, intParam, maskEmail, maskName, maskPhone, pct, csvStream, timedAll, sortAnyColumn } from '../http';
import { LIST_KEYS, icCourseIn, parseFilters, resolvePeriods, sameClass, noStreamCovered, foundationCond, type Filters, type Frag, type Period } from '../filters';
import { shapeTat, tatBucket, type TatRow } from './overview';

/**
 * "Converted" page = Tableau workbook "Converted", dashboard "Lead Touch - Converted".
 *   grain   : paying app user with a valid payment whose PAYMENT DATE is in the window (the page's date range is the payment date)
 *   credit  : the user's last touch on/before its last valid payment date (same day included), across all leads on the same phone;
 *             users with no touch before the payment are shown as "No Touch Before Payment"
 *   class   : grade of the purchased course (core_grade.title) -> the in-page "Purchased grade" filter and table
 *   sheets  : CONVERTED (users), Lead stage distribution, Class wise conversion (purchased course), STAFF-WISE,
 *             Lead source / Touch point / Medium / Campaign / Staff by LAST touch, and the same five by FIRST touch (2026-11-05)
 * Reads analytics.mv_payer (one row per paying user) + app.home_payment/app.core_batch for per-payment course & grade.
 */
export const converted = new Hono<AppEnv>();

type Rec = Record<string, unknown>;
/** pm = all | m0 (Tableau rule, payment_method 0) | m1 (payment_method 1 = gateway EMI instalments) */
export type PayMethod = 'all' | 'm0' | 'm1';
export const payMethod = (q: Record<string, string>): PayMethod => (q.pm === 'm0' || q.pm === 'm1' ? q.pm : 'all');
const VALID = (sql: Sql, pm: PayMethod = 'all') => sql`hp.deleted = false AND hp.is_success = true AND hp.payment_success = true ${pm === 'm0' ? sql`AND hp.payment_method = 0` : pm === 'm1' ? sql`AND hp.payment_method <> 0` : sql``}`;

/** global filter chips that make sense on the payer grain */
const PAYER_COLS: Partial<Record<(typeof LIST_KEYS)[number], string>> = {
  lead_stage: 'lead_stage', lead_source: 'lead_source', class_raw: 'class_raw', class_group: 'class_group', owner: 'owner_name',
  medium: 'last_touch_medium', source: 'last_touch_source', touch_point: 'last_touch_point', campaign: 'last_touch_campaign', staff: 'last_touch_staff',
};
const DIMS: Record<string, string> = {
  last_touch_point: 'last_touch_point', last_touch_source: 'last_touch_source', last_touch_medium: 'last_touch_medium', last_touch_campaign: 'last_touch_campaign',
  last_touch_staff: 'last_touch_staff', lead_stage: 'lead_stage', lead_source: 'lead_source', class_raw: 'class_raw', owner_name: 'owner_name',
};

/**
 * First touch of a paying user (2026-11-05): the EARLIEST touch, across the Salesforce leads on the account's own phone or alternative number
 * (mv_user_phone, the same lead set mv_payer uses), dated on/before the user's last valid payment day; users whose touches all came after the
 * payment (or with no lead) are "No Touch Before Payment", like the last-touch credit. mv_payer stores the last touch only, so this is computed
 * precomputed in analytics.mv_payer_first_touch (sql/048, one row per payer, refreshed right after mv_payer): computed per request it cost
 * 8-28 s for a month of payers. A payer missing there (new since the last refresh) reads as "No Touch Before Payment" until the next refresh.
 * `w` = the payer selection; the rows carry user_id, the five first-touch values and the measures the cards sum.
 */
function firstTouchSet(sql: Sql, w: Frag, firstPay: Frag): Frag {
  return sql`
    SELECT m.user_id, m.touches_before_payment, m.revenue, ${firstPay} AS first_pay, ft.first_touch_at,
           COALESCE(ft.first_touch_point, 'No Touch Before Payment') AS first_touch_point, COALESCE(ft.first_touch_source, 'No Touch Before Payment') AS first_touch_source,
           COALESCE(ft.first_touch_medium, 'No Touch Before Payment') AS first_touch_medium, COALESCE(ft.first_touch_campaign, 'No Touch Before Payment') AS first_touch_campaign,
           COALESCE(ft.first_touch_staff, 'No Touch Before Payment') AS first_touch_staff
    FROM analytics.mv_payer m LEFT JOIN analytics.mv_payer_first_touch ft ON ft.user_id = m.user_id WHERE ${w}`;
}
const FIRST_DIMS = ['first_touch_point', 'first_touch_source', 'first_touch_medium', 'first_touch_campaign', 'first_touch_staff'] as const;
/** the touch before the credited last touch (sql/049): 'No Earlier Touch' when the credited one was the only touch, or there was none */
const PREV_SOURCE = (sql: Sql) => sql`COALESCE((SELECT ft.prev_touch_source FROM analytics.mv_payer_first_touch ft WHERE ft.user_id = m.user_id), 'No Earlier Touch')`;

/** payments-in-window semi-join (+ optional grade / course restriction) */
function payWindow(sql: Sql, p: Period, grades: string[], courses: string[], pm: PayMethod = 'all'): Frag {
  const gradeCond = grades.length ? sql`AND COALESCE(hp.grade_label, b.grade_title, 'No Grade On Batch') IN ${sql(grades)}` : sql``;
  const courseCond = courses.length ? sql`AND COALESCE(hp.course_label, analytics.course_label(b.title, b.course_title, COALESCE(hp.enrollment_batch_id, hp.batch_id))) IN ${sql(courses)}` : sql``;
  return sql`EXISTS (SELECT 1 FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
                     WHERE hp.user_id = m.user_id AND ${VALID(sql, pm)} AND hp.payment_date BETWEEN ${p.from} AND ${p.to} ${gradeCond} ${courseCond})`;
}

/** grade / course restriction on a payment row (hp + b aliases): the page selector and the grade / course drill */
function payRestrict(sql: Sql, q: Record<string, string>, skip?: string): Frag {
  // skip = 'grade' / 'course': the card of that dimension ignores its own selection, so more rows can be picked
  const grades = skip === 'grade' ? [] : (q.grade ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  const courses = skip === 'course' ? [] : (q.course ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  if (q.dim === 'grade' && q.value !== undefined) grades.push(q.value);
  if (q.dim === 'course' && q.value !== undefined) courses.push(q.value);
  const c: Frag[] = [];
  if (grades.length) c.push(sql`COALESCE(hp.grade_label, b.grade_title, 'No Grade On Batch') IN ${sql(grades)}`);
  if (courses.length) c.push(sql`COALESCE(hp.course_label, analytics.course_label(b.title, b.course_title, COALESCE(hp.enrollment_batch_id, hp.batch_id))) IN ${sql(courses)}`);
  return c.reduce((a, x) => sql`${a} AND ${x}`, sql`true`);
}

/**
 * Lead class vs purchased class (2026-11-23). Both sides are reduced to the base class ("Class 10", "Class 12", "Repeater" ...) so a
 * Salesforce "Class 10 Board" and a batch graded "Class 10" compare equal; Ujra bookings are "Integrated" (residential Plus One / Plus Two).
 * LEAD side = mv_payer.class_group (the Salesforce Class of the user's lead); BOUGHT side = the grade of the batch on the payment's enrollment.
 */
// Full names (heatmap, Purchased class filter, 2026-11-23): the lead's Class Group, and the purchased course named the same way from its
// grade + course title (analytics.purchase_class, sql/052: "Class 10 CBSE", "Class 12 Science" ...). The mismatch tile stays on the base class.
const LEAD_CLASS = (sql: Sql) => sql`(CASE WHEN m.no_lead THEN 'No Salesforce Lead' ELSE COALESCE(m.class_group, 'Unknown') END)`;
const BOUGHT_CLASS = (sql: Sql) => sql`(CASE WHEN hp.source = 'ujra' THEN 'Integrated' ELSE analytics.purchase_class(b.grade_title, b.course_title) END)`;
/** a user bought a class other than the lead's: FULL class names (filters.ts sameClass, user rules 2026-11-26: streams and Board / CBSE
 *  differ; a "(no stream)" lead matches any stream of its class number; crash courses match Class 12 / Plus Two Completed / Repeater leads).
 *  Users whose lead has no class, and Integrated (Ujra) bookings, are never counted. */
const MISMATCH = (sql: Sql) => sql`${LEAD_CLASS(sql)} NOT IN ('Unknown', 'No Salesforce Lead') AND ${BOUGHT_CLASS(sql)} <> 'Integrated'
  AND NOT ${sameClass(sql, LEAD_CLASS(sql), BOUGHT_CLASS(sql))}`;
/** rule 2's buyers: "Class 11/12 (no stream)" leads who bought that class number; not counted as different, reported in the tile's caption */
const NO_STREAM_COVERED = (sql: Sql) => sql`${BOUGHT_CLASS(sql)} <> 'Integrated' AND ${noStreamCovered(sql, LEAD_CLASS(sql), BOUGHT_CLASS(sql))}`;
/** payments of the user inside the window (payment method switch applied), with the batch for the grade: the base of the class-mix checks */
const userPayments = (sql: Sql, p: Period, pm: PayMethod) => sql`analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
  WHERE hp.user_id = m.user_id AND ${VALID(sql, pm)} AND hp.payment_date BETWEEN ${p.from} AND ${p.to}`;

/** The Class filter of this page = core grade titles of the batch bought (filter-bar list purchased_grade, 2026-11-25): merged into the
 *  page's grade selection (q.grade, pipe-separated), which keeps the users who paid for one of those grades in the window AND counts only
 *  those payments (revenue, courses, grade table, daily), like the former in-page Purchased grade picker. */
function withGrade(f: Filters, q: Record<string, string>): Record<string, string> {
  const picked = (f.purchased_grade ?? []).filter((v) => v !== '(null)');
  if (!picked.length) return q;
  const own = (q.grade ?? '').split('|').map((x) => x.trim()).filter(Boolean);
  return { ...q, grade: [...new Set([...own, ...picked])].join('|') };
}

/** lead-level filters for a payer's lead (alias l = analytics.mv_lead_lite) that mv_payer has no column for */
const PAYER_LEAD_COLS = { district: 'district', city: 'city', priority: 'priority', lead_type: 'lead_type', lm_reason: 'lm_reason' } as const;
function payerLeadConds(sql: Sql, f: Filters, skip?: string): Frag[] {
  const c: Frag[] = [];
  for (const [k, col] of Object.entries(PAYER_LEAD_COLS)) {
    const vals = f[k as keyof typeof PAYER_LEAD_COLS]; if (!vals?.length || k === skip) continue;
    const hasNull = vals.includes('(null)'); const real = vals.filter((v) => v !== '(null)'); const ref = sql`l.${sql(col)}`;
    c.push(hasNull && real.length ? sql`(${ref} IN ${sql(real)} OR ${ref} IS NULL)` : hasNull ? sql`${ref} IS NULL` : sql`${ref} IN ${sql(real)}`);
  }
  const ics = (skip === 'ic_status' ? [] : f.ic_status ?? []).filter((v) => v !== '(null)');
  if (ics.length) c.push(sql`l.lead_id IN (SELECT ic.lead_master__c FROM salesforce.interested_course__c ic WHERE NOT ic.isdeleted AND btrim(ic.status__c) IN ${sql(ics)})`);
  const icc = (skip === 'ic_course' ? [] : f.ic_course ?? []).filter((v) => v !== '(null)');
  if (icc.length) c.push(icCourseIn(sql, 'l', icc));
  const cr = skip === 'call_reason' ? [] : f.call_reason ?? [];
  if (cr.length) {
    const real = cr.filter((v) => v !== '(no call)' && v !== '(no reason recorded)' && v !== '(null)');
    const parts: Frag[] = [];
    if (real.length) parts.push(sql`l.lead_id IN (SELECT x.lead_id FROM salesforce.lead_calls x WHERE x.last_reason IN ${sql(real)})`);
    if (cr.includes('(no call)')) parts.push(sql`NOT EXISTS (SELECT 1 FROM salesforce.lead_calls x WHERE x.lead_id = l.lead_id)`);
    if (cr.includes('(no reason recorded)') || cr.includes('(null)')) parts.push(sql`EXISTS (SELECT 1 FROM salesforce.lead_calls x WHERE x.lead_id = l.lead_id AND x.last_reason IS NULL)`);
    if (parts.length) c.push(sql`(${parts.reduce((a, x) => sql`${a} OR ${x}`)})`);
  }
  if (f.paid) c.push(f.paid === 'paid' ? sql`l.is_paid_lead = true` : sql`l.is_paid_lead IS NOT TRUE`);
  return c;
}

function payerWhere(sql: Sql, f: Filters, p: Period, q: Record<string, string>, skip?: string): Frag {
  const grades = skip === 'grade' ? [] : (q.grade ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  const courses = skip === 'course' ? [] : (q.course ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  const pm = payMethod(q);
  const c: Frag[] = [payWindow(sql, p, grades, courses, pm)];
  // duplicates switch (2026-12-09, sql/079): a payer is shown under a lead that is not a duplicate (another lead on the account's numbers,
  // else the duplicate's original); only a payer left on a duplicate (original not found in Salesforce) is hidden while the switch is off
  // the switch never removes a payer: a payment is counted whatever its lead (totals stay equal to the payments); since sql/079 the
  // payer's lead is the main lead, so a duplicate shows only when Salesforce has no original for it
  if (f.dups !== '1') c.push(sql`true`);
  if (f.foundation === '1') c.push(foundationCond(sql, sql`m.lead_id`));   // a payer with no Salesforce lead is never a Foundation lead
  for (const k of LIST_KEYS) {
    const col = PAYER_COLS[k]; const vals = f[k];
    if (!col || !vals?.length || k === skip) continue;
    // the lead Class does not filter this page (2026-11-25): its Class filter is the purchased grade (filter purchased_grade, merged into
    // q.grade by withGrade), whatever the Lead class / Purchased class switch says on the other pages
    if (k === 'class_group') continue;
    const hasNull = vals.includes('(null)'); const real = vals.filter((v) => v !== '(null)');
    const ref = sql`m.${sql(col)}`;
    if (hasNull && real.length) c.push(sql`(${ref} IN ${sql(real)} OR ${ref} IS NULL)`);
    else if (hasNull) c.push(sql`${ref} IS NULL`);
    else c.push(sql`${ref} IN ${sql(real)}`);
  }
  // (2026-12-09) the lead-level filters the menu offers on this page but mv_payer does not carry: matched on the payer's Salesforce lead
  // (m.lead_id; a payer with no lead drops out while one of them is on). Was: silently ignored.
  const lc = payerLeadConds(sql, f, skip);
  if (lc.length) c.push(sql`EXISTS (SELECT 1 FROM analytics.mv_lead_lite l WHERE l.lead_id = m.lead_id AND ${lc.reduce((a, x) => sql`${a} AND ${x}`)})`);
  // drill-down dimension
  if (q.dim && q.value !== undefined) {
    if (q.dim === 'grade') c.push(payWindow(sql, p, [q.value], [], pm));
    else if (q.dim === 'course') c.push(payWindow(sql, p, [], [q.value], pm));
    // App Installed as the last touch, split by the source of the touch before it (the "what came before the install" card)
    else if (q.dim === 'app_prev_source') c.push(sql`m.last_touch_source = 'App Installed' AND ${PREV_SOURCE(sql)} = ${q.value}`);
    // class-mix matrix cell ("lead class||bought class") and the mismatch tile
    else if (q.dim === 'class_mix') {
      const [lead, bought] = q.value.split('||');
      c.push(sql`${LEAD_CLASS(sql)} = ${lead ?? ''} AND EXISTS (SELECT 1 FROM ${userPayments(sql, p, pm)} AND ${BOUGHT_CLASS(sql)} = ${bought ?? ''})`);
    }
    else if (q.dim === 'class_mismatch') c.push(sql`EXISTS (SELECT 1 FROM ${userPayments(sql, p, pm)} AND ${MISMATCH(sql)})`);
    else if (q.dim === 'new_customer') c.push(sql`${pm === 'm0' ? sql`m.first_payment_date_m0` : sql`m.first_payment_date`} BETWEEN ${p.from} AND ${p.to}`);
    else if ((FIRST_DIMS as readonly string[]).includes(q.dim)) {
      c.push(q.value === 'No Touch Before Payment'
        ? sql`COALESCE((SELECT ft.${sql(q.dim)} FROM analytics.mv_payer_first_touch ft WHERE ft.user_id = m.user_id), 'No Touch Before Payment') = 'No Touch Before Payment'`
        : sql`m.user_id IN (SELECT ft.user_id FROM analytics.mv_payer_first_touch ft WHERE ft.${sql(q.dim)}::text = ${q.value})`);
    }
    else {
      const col = DIMS[q.dim];
      if (!col) throw Object.assign(new Error(`unknown dim ${q.dim}`), { status: 400 });
      c.push(q.value === '(null)' ? sql`m.${sql(col)} IS NULL` : sql`m.${sql(col)}::text = ${q.value}`);
    }
  }
  return c.reduce((a, x) => sql`${a} AND ${x}`, sql`true`);
}

export interface PayerDim { key: string; users: number; touches: number; revenue: number; new_users: number; share_pct: number | null }
// firstPay = the first-payment column of the payment switch (2026-12-09; was always first_payment_date, so with "First payment" picked the
// column did not add up to the New users KPI)
async function byDim(sql: Sql, w: Frag, col: string, p: Period, firstPay: Frag, limit = 2000): Promise<PayerDim[]> {
  const rows = await sql<Omit<PayerDim, 'share_pct'>[]>`
    SELECT COALESCE(m.${sql(col)}::text, '(null)') AS key, count(*)::int AS users, COALESCE(sum(m.touches_before_payment), 0)::int AS touches,
           COALESCE(sum(m.revenue), 0)::float8 AS revenue, count(*) FILTER (WHERE ${firstPay} BETWEEN ${p.from} AND ${p.to})::int AS new_users
    FROM analytics.mv_payer m WHERE ${w} GROUP BY 1 ORDER BY users DESC LIMIT ${limit}`;
  const tot = rows.reduce((s, r) => s + r.users, 0);
  return rows.map((r) => ({ ...r, share_pct: pct(r.users, tot) }));
}

converted.get('/converted', (c) =>
  handle(c, async ({ sql, f, periods, q: q0 }) => {
    const q = withGrade(f, q0);
    const p = periods.current;
    const w = payerWhere(sql, f, p, q);
    const wx = (skip: string) => payerWhere(sql, f, p, q, skip);   // a card never filters itself
    const pm = payMethod(q);
    const V = VALID(sql, pm);
    const R = payRestrict(sql, q);   // payments / revenue / course / grade / daily count only payments matching the grade or course selection
    const firstPay = pm === 'm0' ? sql`m.first_payment_date_m0` : sql`m.first_payment_date`;
    // first-touch cards (one statement for the five dims; they drill, they do not filter, so no self-skip is needed)
    const firstP = sql<{ dim: string; key: string; users: number; touches: number; revenue: number; new_users: number }[]>`
      WITH ft AS (${firstTouchSet(sql, w, firstPay)})
      SELECT d.dim, d.key, count(*)::int AS users, COALESCE(sum(ft.touches_before_payment), 0)::int AS touches, COALESCE(sum(ft.revenue), 0)::float8 AS revenue,
             count(*) FILTER (WHERE ft.first_pay BETWEEN ${p.from} AND ${p.to})::int AS new_users
      FROM ft CROSS JOIN LATERAL (VALUES ('first_touch_point', ft.first_touch_point), ('first_touch_source', ft.first_touch_source), ('first_touch_medium', ft.first_touch_medium),
                                         ('first_touch_campaign', ft.first_touch_campaign), ('first_touch_staff', ft.first_touch_staff)) AS d(dim, key)
      GROUP BY 1, 2`;
    // users credited to an App Installed last touch, by the source of the touch BEFORE it (sql/049 prev_touch_source)
    const appPrevP = sql<Omit<PayerDim, 'share_pct'>[]>`
      SELECT COALESCE(ft.prev_touch_source, 'No Earlier Touch') AS key, count(*)::int AS users, COALESCE(sum(m.touches_before_payment), 0)::int AS touches,
             COALESCE(sum(m.revenue), 0)::float8 AS revenue, count(*) FILTER (WHERE ${firstPay} BETWEEN ${p.from} AND ${p.to})::int AS new_users
      FROM analytics.mv_payer m LEFT JOIN analytics.mv_payer_first_touch ft ON ft.user_id = m.user_id
      WHERE ${wx('source')} AND m.last_touch_source = 'App Installed'
      GROUP BY 1 ORDER BY users DESC LIMIT 2000`;
    // lead class vs purchased class: one row per (user, lead base class, bought base class) for the payments inside the window
    // Speed (2026-11-28): the class of a batch is worked out once per batch bought in the window (a few hundred) instead of once per
    // payment (~7k regex-heavy purchase_class calls, ~1 s), and the grid and the mismatch tile read these rows from ONE statement
    // (they were two statements building the same rows, ~3 s each). Same values as BOUGHT_CLASS / MISMATCH / NO_STREAM_COVERED: a payment
    // without a batch is purchase_class(NULL, NULL), Ujra bookings are Integrated.
    const yl = sql`y.lead_class`, yb = sql`y.bought_class`;
    const mixRows = sql`
      WITH pay AS (
        SELECT m.user_id, ${LEAD_CLASS(sql)} AS lead_class, hp.source, b.id AS bid
        FROM analytics.mv_payer m JOIN analytics.v_payment_all hp ON hp.user_id = m.user_id LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
        WHERE ${w} AND ${V} AND ${R} AND hp.payment_date BETWEEN ${p.from} AND ${p.to}),
      bc AS MATERIALIZED (SELECT b.id, analytics.purchase_class(b.grade_title, b.course_title) AS pc FROM app.core_batch b WHERE b.id IN (SELECT bid FROM pay)),
      y AS (SELECT DISTINCT pay.user_id, pay.lead_class,
                   CASE WHEN pay.source = 'ujra' THEN 'Integrated' ELSE COALESCE(bc.pc, analytics.purchase_class(NULL, NULL)) END AS bought_class
            FROM pay LEFT JOIN bc ON bc.id = pay.bid)
      SELECT y.user_id, y.lead_class, y.bought_class,
             (${yl} NOT IN ('Unknown', 'No Salesforce Lead') AND ${yb} <> 'Integrated' AND NOT ${sameClass(sql, yl, yb)}) AS mismatch,
             (${yb} <> 'Integrated' AND ${noStreamCovered(sql, yl, yb)}) AS no_stream
      FROM y`;
    const mixAll = sql<{ kind: string; lead_class: string; bought_class: string; users: number; mismatch_users: number; with_class_users: number; no_class_users: number; no_stream_users: number }[]>`
      WITH x AS MATERIALIZED (${mixRows})
      SELECT 'mix' AS kind, lead_class, bought_class, count(DISTINCT user_id)::int AS users, 0 AS mismatch_users, 0 AS with_class_users, 0 AS no_class_users, 0 AS no_stream_users
      FROM x GROUP BY 2, 3
      UNION ALL
      SELECT 'kpi', NULL, NULL, 0,
             count(DISTINCT user_id) FILTER (WHERE mismatch)::int, count(DISTINCT user_id) FILTER (WHERE lead_class NOT IN ('Unknown', 'No Salesforce Lead'))::int,
             count(DISTINCT user_id) FILTER (WHERE lead_class = 'Unknown')::int, count(DISTINCT user_id) FILTER (WHERE no_stream AND NOT mismatch)::int
      FROM x`;
    // part=main | slow (2026-11-30): Turnaround (~10 s on a cold view: a per-payer lookup of the lead's creation day and last touch) and the
    // first-touch views (shown only when a card's switch is on First touch) come in a second request, so the other cards do not wait for
    // them. No part = everything (exports, older pages).
    const part = q.part === 'main' || q.part === 'slow' ? q.part : null;
    const CNAMES = ['kpis', 'payments', 'stage', 'touch_point', 'source', 'medium', 'campaign', 'staff', 'course', 'grade', 'daily', 'grades', 'tat', 'first_touch', 'app_prev', 'class_mix'];
    const SLOW_PARTS = new Set(['tat', 'first_touch']);
    const wantPart = (n: string) => !part || (part === 'slow') === SLOW_PARTS.has(n);
    const only = <T extends readonly unknown[]>(qs: T): T => qs.map((x, i) => (wantPart(CNAMES[i]!) ? x : Promise.resolve([]))) as unknown as T;
    const [[k], [pk], byStage, byPoint, bySource, byMedium, byCampaign, byStaff, byCourse, byGrade, daily, grades, tatRows, firstRows, appPrevRows, mixAllRows] = await timedAll(
      CNAMES, only([
      sql<{ users: number; new_users: number; no_touch: number; no_lead: number; revenue: number; touches: number }[]>`
        SELECT count(*)::int AS users, count(*) FILTER (WHERE ${pm === 'm0' ? sql`m.first_payment_date_m0` : sql`m.first_payment_date`} BETWEEN ${p.from} AND ${p.to})::int AS new_users,
               count(*) FILTER (WHERE m.last_touch_id IS NULL)::int AS no_touch, count(*) FILTER (WHERE m.no_lead)::int AS no_lead,
               COALESCE(sum(m.revenue), 0)::float8 AS revenue, COALESCE(sum(m.touches_before_payment), 0)::int AS touches
        FROM analytics.mv_payer m WHERE ${w}`,
      // sales = courses paid for: one per enrollment (app) / booking (Ujra, enrollment_id = -booking_id) with a payment in the window; a payment
      // without an enrollment counts as its own sale. With "First payment" this is the Metabase "Total Sales - 1st payment" unit (first payments only).
      sql<{ payments_all: number; revenue_all: number; sales: number; sales_app: number; sales_ujra: number }[]>`
        SELECT count(*)::int AS payments_all, COALESCE(sum(hp.amount), 0)::float8 AS revenue_all,
               count(DISTINCT COALESCE(hp.enrollment_id::text, 'p' || hp.id::text))::int AS sales,
               count(DISTINCT COALESCE(hp.enrollment_id::text, 'p' || hp.id::text)) FILTER (WHERE hp.source = 'app')::int AS sales_app,
               count(DISTINCT COALESCE(hp.enrollment_id::text, 'p' || hp.id::text)) FILTER (WHERE hp.source = 'ujra')::int AS sales_ujra
        FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id) WHERE ${V} AND ${R} AND hp.payment_date BETWEEN ${p.from} AND ${p.to}
          AND hp.user_id IN (SELECT m.user_id FROM analytics.mv_payer m WHERE ${w})`,
      byDim(sql, wx('lead_stage'), 'lead_stage', p, firstPay), byDim(sql, wx('touch_point'), 'last_touch_point', p, firstPay), byDim(sql, wx('source'), 'last_touch_source', p, firstPay), byDim(sql, wx('medium'), 'last_touch_medium', p, firstPay),
      byDim(sql, wx('campaign'), 'last_touch_campaign', p, firstPay), byDim(sql, wx('staff'), 'last_touch_staff', p, firstPay),
      sql<PayerDim[]>`
        SELECT COALESCE(hp.course_label, analytics.course_label(b.title, b.course_title, COALESCE(hp.enrollment_batch_id, hp.batch_id))) AS key, count(DISTINCT hp.user_id)::int AS users, count(*)::int AS touches,
               COALESCE(sum(hp.amount), 0)::float8 AS revenue, 0::int AS new_users, NULL::float8 AS share_pct
        FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
        WHERE ${V} AND ${payRestrict(sql, q, 'course')} AND hp.payment_date BETWEEN ${p.from} AND ${p.to} AND hp.user_id IN (SELECT m.user_id FROM analytics.mv_payer m WHERE ${wx('course')})
        GROUP BY 1 ORDER BY users DESC LIMIT 2000`,
      sql<PayerDim[]>`
        SELECT COALESCE(hp.grade_label, b.grade_title, 'No Grade On Batch') AS key, count(DISTINCT hp.user_id)::int AS users, count(*)::int AS touches,
               COALESCE(sum(hp.amount), 0)::float8 AS revenue, 0::int AS new_users, NULL::float8 AS share_pct
        FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
        WHERE ${V} AND ${payRestrict(sql, q, 'grade')} AND hp.payment_date BETWEEN ${p.from} AND ${p.to} AND hp.user_id IN (SELECT m.user_id FROM analytics.mv_payer m WHERE ${wx('grade')})
        GROUP BY 1 ORDER BY users DESC`,
      sql<{ d: string; users: number; payments: number; revenue: number }[]>`
        SELECT hp.payment_date::text AS d, count(DISTINCT hp.user_id)::int AS users, count(*)::int AS payments, COALESCE(sum(hp.amount), 0)::float8 AS revenue
        FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id) WHERE ${V} AND ${R} AND hp.payment_date BETWEEN ${p.from} AND ${p.to} AND hp.user_id IN (SELECT m.user_id FROM analytics.mv_payer m WHERE ${w})
        GROUP BY 1 ORDER BY 1`,
      sql<{ key: string }[]>`SELECT DISTINCT COALESCE(grade_title, 'No Grade On Batch') AS key FROM app.core_batch ORDER BY 1`,
      // Turnaround time of the paying users in the selection: lead created -> the user's first valid payment day, and the latest touch
      // on/before that day -> that day (same bands as the Overview card). "created" needs a Salesforce lead on the phone.
      sql<TatRow[]>`
        WITH c AS (
          SELECT m.user_id, ${firstPay} AS paid, ll.created_date AS created,
                 (SELECT max(t.touch_date) FROM analytics.mv_touch_flat t WHERE t.lead_id = m.lead_id AND t.touch_date <= ${firstPay}) AS last_touch
          FROM analytics.mv_payer m LEFT JOIN analytics.mv_lead_lite ll ON ll.lead_id = m.lead_id
          WHERE ${w} AND ${firstPay} IS NOT NULL),
        d AS (SELECT 'created' AS kind, (paid - created)::int AS days FROM c WHERE created IS NOT NULL
              UNION ALL SELECT 'touch', (paid - last_touch)::int FROM c)
        SELECT kind, ${tatBucket(sql, sql`days`)} AS key, count(*)::int AS leads, NULL::float8 AS avg_days, NULL::float8 AS median_days FROM d GROUP BY 1, 2
        UNION ALL
        SELECT kind, '_all', count(*)::int, avg(days)::float8, percentile_cont(0.5) WITHIN GROUP (ORDER BY days)::float8 FROM d GROUP BY 1`,
      firstP, appPrevP, mixAll,
    ] as const));
    const classMix = mixAllRows.filter((r) => r.kind === 'mix').map(({ lead_class, bought_class, users }) => ({ lead_class, bought_class, users }));
    const { mismatch_users, with_class_users, no_class_users, no_stream_users } = mixAllRows.find((r) => r.kind === 'kpi') ?? { mismatch_users: 0, with_class_users: 0, no_class_users: 0, no_stream_users: 0 };
    const classKpi = { mismatch_users, with_class_users, no_class_users, no_stream_users };
    const appPrevTot = appPrevRows.reduce((s, r) => s + r.users, 0);
    const byAppPrev: PayerDim[] = appPrevRows.map((r) => ({ ...r, share_pct: pct(r.users, appPrevTot) }));
    const byFirst = (dim: (typeof FIRST_DIMS)[number]): PayerDim[] => {
      const rows = firstRows.filter((r) => r.dim === dim).sort((a, b) => b.users - a.users);
      const tot = rows.reduce((s, r) => s + r.users, 0);
      return rows.map(({ dim: _d, ...r }) => ({ ...r, share_pct: pct(r.users, tot) }));
    };
    if (part === 'slow') return {
      period: p, pm, part,
      by_first_touch_point: byFirst('first_touch_point'), by_first_source: byFirst('first_touch_source'), by_first_medium: byFirst('first_touch_medium'),
      by_first_campaign: byFirst('first_touch_campaign'), by_first_staff: byFirst('first_touch_staff'),
      tat: { created: shapeTat(tatRows, 'created'), touch: shapeTat(tatRows, 'touch') },
    };
    return {
      period: p, pm,
      kpis: { ...k, ...pk, no_touch_pct: pct(k.no_touch, k.users), no_lead_pct: pct(k.no_lead, k.users) },
      by_stage: byStage, by_last_touch_point: byPoint, by_last_source: bySource, by_last_medium: byMedium, by_last_campaign: byCampaign, by_last_staff: byStaff,
      by_first_touch_point: byFirst('first_touch_point'), by_first_source: byFirst('first_touch_source'), by_first_medium: byFirst('first_touch_medium'),
      by_first_campaign: byFirst('first_touch_campaign'), by_first_staff: byFirst('first_touch_staff'),
      by_app_prev_source: byAppPrev,
      by_course: byCourse, by_grade: byGrade, daily, grades: grades.map((g) => g.key),
      class_mix: classMix, class_kpi: { ...classKpi, mismatch_pct: pct(classKpi.mismatch_users, classKpi.with_class_users) }, class_on: q.class_on === 'bought' ? 'bought' : 'lead',
      tat: { created: shapeTat(tatRows, 'created'), touch: shapeTat(tatRows, 'touch') },
      definitions: {
        users: pm === 'm0'
          ? 'App users with a first payment in the date range, including people with no Salesforce lead.'
          : pm === 'm1'
            ? 'App users with an EMI instalment in the date range.'
            : 'App users with any valid payment in the date range.',
        sales: pm === 'm0'
          ? 'Courses sold = courses whose first payment is in the date range. Two courses bought = two sales. Instalments do not count.'
          : pm === 'm1'
            ? 'Courses with an EMI instalment in the date range.'
            : 'Courses with any payment in the date range: new sales and instalments.',
        new_users: 'Users whose first ever payment is in the date range.',
        tat: 'Days to the user\'s first payment. Lead created → paid = from the lead\'s creation day. Last touch → paid = from the last touch before the payment. Median = half the users were faster.',
        no_touch: 'Users with no touch before their payment.',
        no_lead: 'Paying users whose phone matches no Salesforce lead.',
        credit: 'Each user is credited to one touch: the last touch before the payment. An Eduport App touch within 5 days after an outgoing Sales call got through is skipped. The touch before it gets the credit, and with none the user is No Touch Before Payment.',
        touches: 'Touches before the payment, for the users in the row.',
        app_prev: 'Users whose last touch is App Installed, split by the source of the touch before it. No Earlier Touch = the install was the only touch.',
        first_credit: 'Each user is credited to their first touch before the payment: the touch that brought them in.',
        course: 'Users by the course they bought. Two courses bought = listed under both.',
        grade: 'Grade of the course bought, not the class on the lead.',
        class_mix: 'Rows = class on the lead. Columns = class of the course bought. The diagonal = same class. Ujra bookings = Integrated.',
        class_mismatch: 'Users who bought a course of a different class than the one on their lead. Class 11 or 12 leads with no stream are not counted. % = of users whose lead has a class.',
        class_on: 'Class filter: Lead class = the class on the lead. Purchased = the class of the course bought.',
        stage: 'Lead stage of the user\'s latest Salesforce lead.',
        revenue: 'All payments of the users in the row, any date.',
        pm: 'All = every payment. First payment = the first payment of a course (as on Overview). Follow-up = EMI instalments.',
      },
    };
  }),
);

// ---------------------------------------------------------------- payer list (drill-down + CSV)
const SORTABLE: Record<string, string> = { last_payment_date: 'last_payment_date', first_payment_date: 'first_payment_date', revenue: 'revenue', payments: 'payments', touches_before_payment: 'touches_before_payment', last_touch_at: 'last_touch_at', last_call_at: 'last_call_at', lead_name: 'lead_name', lead_stage: 'lead_stage', class_raw: 'class_raw' };
const COLS = ['user_id', 'lead_name', 'first_name', 'last_name', 'mobile', 'email', 'lead_stage', 'class_raw', 'lead_source', 'owner_name', 'courses', 'grades', 'payments', 'first_payment_date', 'last_payment_date', 'revenue', 'payments_all_time', 'revenue_all_time', 'first_payment_ever',
  'last_touch_point', 'last_touch_source', 'last_touch_medium', 'last_touch_campaign', 'last_touch_staff', 'last_touch_at', 'first_touch_point', 'first_touch_source', 'first_touch_at', 'prev_touch_point', 'prev_touch_source', 'prev_touch_at', 'touches_before_payment', 'last_call_at', 'last_call_reason', 'calls', 'no_lead', 'lead_id'];

function maskRow(r: Rec, role: Role): Rec {
  return { ...r, mobile: maskPhone(r.mobile as string | null, role), phone_key: maskPhone(r.phone_key as string | null, role), email: maskEmail(r.email as string | null, role), first_name: maskName(r.first_name as string | null, role), last_name: maskName(r.last_name as string | null, role) };
}
function searchCond(sql: Sql, s: string): Frag {
  s = s.trim(); if (!s) return sql`true`;
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 5 && digits.length === s.length) return sql`(m.phone_key LIKE ${'%' + digits} OR m.user_id::text = ${digits})`;
  if (/^LM-\d+$/i.test(s)) return sql`upper(m.lead_name) = ${s.toUpperCase()}`;
  const like = `%${s.toLowerCase()}%`;
  return sql`(lower(l.first_name__c) LIKE ${like} OR lower(l.last_name__c) LIKE ${like} OR lower(l.email__c) LIKE ${like} OR lower(m.lead_name) LIKE ${like})`;
}
function listQuery(sql: Sql, f: Filters, p: Period, q: Record<string, string>, page: { limit: number; offset: number } | null) {
  const w = payerWhere(sql, f, p, q);
  const sortCol = SORTABLE[q.sort ?? ''] ?? 'last_payment_date';
  const dir = q.dir === 'asc' ? sql`ASC NULLS LAST` : sql`DESC NULLS LAST`;
  // courses / grades / payments / dates / revenue = the user's payments INSIDE the selected dates (payment method switch and purchased grade /
  // course selection applied); the *_all_time columns keep the lifetime figures, so a returning customer is still recognisable
  return sql<Rec[]>`
    SELECT x.user_id, x.lead_name, x.first_name, x.last_name, x.mobile, x.email, x.lead_stage, x.class_raw, x.lead_source, x.owner_name,
           x.courses, x.grades, x.payments, x.first_payment_date::text AS first_payment_date, x.last_payment_date::text AS last_payment_date, x.revenue,
           x.payments_all_time, x.revenue_all_time, x.first_payment_ever::text AS first_payment_ever,
           x.last_touch_point, x.last_touch_source, x.last_touch_medium, x.last_touch_campaign, x.last_touch_staff, x.last_touch_at::text AS last_touch_at,
           COALESCE(x.first_touch_point, 'No Touch Before Payment') AS first_touch_point, COALESCE(x.first_touch_source, 'No Touch Before Payment') AS first_touch_source, x.first_touch_at::text AS first_touch_at,
           COALESCE(x.prev_touch_point, 'No Earlier Touch') AS prev_touch_point, COALESCE(x.prev_touch_source, 'No Earlier Touch') AS prev_touch_source, x.prev_touch_at::text AS prev_touch_at,
           x.touches_before_payment, x.last_call_at::text AS last_call_at, x.last_call_reason, x.calls, x.no_lead, x.lead_id, count(*) OVER ()::int AS total_rows
    FROM (
      SELECT m.user_id, m.lead_name, l.first_name__c AS first_name, l.last_name__c AS last_name, u.phone AS mobile, l.email__c AS email,
             m.lead_stage, m.class_raw, m.lead_source, m.owner_name,
             pw.courses, pw.grades, pw.payments, pw.first_payment_date, pw.last_payment_date, pw.revenue,
             m.payments AS payments_all_time, m.revenue::float8 AS revenue_all_time, m.first_payment_date AS first_payment_ever,
             m.last_touch_point, m.last_touch_source, m.last_touch_medium, m.last_touch_campaign, m.last_touch_staff, m.last_touch_at,
             ft.first_touch_point, ft.first_touch_source, ft.first_touch_at, ft.prev_touch_point, ft.prev_touch_source, ft.prev_touch_at,
             m.touches_before_payment, m.no_lead, m.lead_id,
             lc.last_call_at, lc.last_reason AS last_call_reason, COALESCE(lc.calls, 0) AS calls   -- the lead's last call (salesforce.lead_calls), 2026-11-24
      FROM analytics.mv_payer m
      LEFT JOIN salesforce.lead_calls lc ON lc.lead_id = m.lead_id
      LEFT JOIN analytics.mv_payer_first_touch ft ON ft.user_id = m.user_id
      LEFT JOIN salesforce.lead_master__c l ON l.id = m.lead_id
      LEFT JOIN app.home_customuser u ON u.id = m.user_id
      LEFT JOIN LATERAL (
        SELECT string_agg(DISTINCT COALESCE(b.title, hp.course_label, 'batch ' || COALESCE(hp.enrollment_batch_id, hp.batch_id)::text), ' | ') AS courses,
               string_agg(DISTINCT COALESCE(hp.grade_label, b.grade_title, 'No Grade On Batch'), ' | ') AS grades,
               count(*)::int AS payments, min(hp.payment_date) AS first_payment_date, max(hp.payment_date) AS last_payment_date, sum(hp.amount)::float8 AS revenue
        FROM analytics.v_payment_all hp LEFT JOIN app.core_batch b ON b.id = COALESCE(hp.enrollment_batch_id, hp.batch_id)
        WHERE hp.user_id = m.user_id AND ${VALID(sql, payMethod(q))} AND hp.payment_date BETWEEN ${p.from} AND ${p.to} AND ${payRestrict(sql, q)}) pw ON true
      WHERE ${w} AND ${searchCond(sql, q.q ?? '')}
    ) x
    ORDER BY x.${sql(sortCol)} ${dir}, x.user_id
    ${page ? sql`LIMIT ${page.limit} OFFSET ${page.offset}` : sql``}`;
}

converted.get('/converted/users', (c) =>
  handle(c, async ({ sql, f, periods, q: q0, role }) => {
    const q = withGrade(f, q0);
    const limit = intParam(q, 'limit', 50, 1, 500);   // up to 500 a page (2026-11-27)
    const page = intParam(q, 'page', 1, 1, 100000);
    const rows = await sortAnyColumn(sql, q, COLS, SORTABLE, 'user_id', (qq, pg) => listQuery(sql, f, periods.current, qq, pg), { limit, offset: (page - 1) * limit });
    const total = rows.length ? (rows[0].total_rows as number) : 0;
    return { page, limit, total, rows: rows.map((r) => { const { total_rows: _t, ...rest } = maskRow(r, role); return rest; }), masked: role === 'viewer', columns: COLS };
  }, 0),
);

converted.get('/converted/users.csv', async (c) => {
  const q0 = c.req.query(); const f = parseFilters(q0); const q = withGrade(f, q0); const periods = resolvePeriods(f); const role = c.get('user').role;
  const cap = Number.parseInt(c.env.EXPORT_ROW_CAP ?? '50000', 10) || 50000;
  return csvStream(c, { cols: COLS, cap, filename: `converted_users_${periods.current.from}_${periods.current.to}.csv`, mask: (r) => maskRow(r, role),
    fetchPage: (sql, limit, offset) => listQuery(sql, f, periods.current, q, { limit, offset }) });
});
