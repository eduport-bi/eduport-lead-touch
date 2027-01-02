import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { AppEnv } from '../env';
import type { Role } from '../env';
import { handle, pct, intParam, csvStream, maskName, maskPhone } from '../http';
import { paymentPeriod, todayIST, parseFilters, resolvePeriods, LIST_KEYS, type Filters, type Periods, type Frag } from '../filters';
import { newLeadWhere, newLeadWhereDated, andTouchMatch } from './new_leads';

/**
 * GET /api/calls - Lead Call Analytics (2026-11-30). Callyzer calls of SALES staff only (sql/059), matched to Salesforce leads on the
 * last ten digits of the number (analytics.mv_lead_lite.phone_key).
 *
 * cbasis=lead (default): the leads are Total leads of the filters (Created basis: created in the dates; Touch basis: created in the dates
 *   or touched in them). A lead "comes in" at its creation (Created basis), or at the earlier of its creation in the dates and its first
 *   touch in the dates (Touch basis). Its calls = Sales calls to its number from that moment to now.
 * cbasis=call: every Sales call dated in the range, matched to its lead (one lead per number: the latest created); the lead comes in at
 *   its first call in the range, and its calls are its calls in the range. With a touch filter (touch point, campaign, ...) the lead must
 *   also be created in the range or have a matching touch in it; a matching touch before the range does not count (2026-12-08).
 * Converted = the lead's first valid payment (analytics.mv_phone_pay) on or after the day it came in; with the payment-date window on,
 *   that payment must also be inside it.
 * Call filters: by=owner (only calls by the lead's owner: Salesforce User.EmployeeNumber = Callyzer employee_code, sql/060),
 *   ctype=outgoing|incoming|missed, min_talk (seconds), called=called|not_called|connected (which leads count).
 * Enough effort (the viewer picks the rule, 2026-11-30): eff_calls = N calls made (default 3), OR a connected call (eff_conn = any | 30 | 120
 *   seconds of talk at least | off = connecting does not count). Default = connected at least once, or 3+ calls.
 *
 * ONE statement: the lead set and its calls are built once and every card is counted from them (no per-card rescans).
 */
export const calls = new Hono<AppEnv>();

// touch point / medium / campaign = the lead's CREDIT touch (ft below); a lead whose only app touch lost the credit to a Sales call = its fallback
const TP = 'COALESCE(ft.touch_point, ft.fallback)', MD = 'COALESCE(ft.medium, ft.fallback)', CP = 'COALESCE(ft.campaign, ft.fallback)';
// class (user, 2027-01-02): the Class on the lead, as on the Calls by class card; a lead with no class = (no class)
const DIMS: Record<string, string> = { touch_point: TP, medium: MD, campaign: CP, lead_source: 'p.lead_source', class: "COALESCE(p.class_group, '(no class)')" };
const CMP: Record<string, string> = {
  touch_point: TP, medium: MD, campaign: CP, lead_source: 'p.lead_source', class: 'p.class_group', owner: 'p.owner_name',
  month: "to_char(p.came_in AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')", week: "to_char(date_trunc('week', p.came_in AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD')",
  date: "to_char(p.came_in AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')",
};

/** every measure of a group of leads (alias p = per-lead rows) */
/** a rate with just enough decimals (1 to 4) that base × rate, rounded, gives back the count: 45 of 42,417 = 0.106%, not 0.11% (= 46.7) */
const pctFit = (n: number | null | undefined, d: number | null | undefined): number | null => {
  if (!d) return null;
  const p = (100 * (n ?? 0)) / d;
  for (let dp = 1; dp <= 4; dp++) { const r = Math.round(p * 10 ** dp) / 10 ** dp; if (Math.round((r * d) / 100) === (n ?? 0)) return r; }
  return Math.round(p * 10000) / 10000;
};
const measures = (sql: Sql, convConnected = true) => sql`
  count(*)::int AS leads,
  count(*) FILTER (WHERE p.calls > 0)::int AS called,
  COALESCE(sum(p.calls), 0)::int AS calls,
  count(*) FILTER (WHERE p.conn > 0)::int AS connected,
  round(COALESCE(sum(p.talk), 0) / 3600.0, 1)::float8 AS talk_h,
  count(*) FILTER (WHERE p.effort)::int AS effort,
  count(*) FILTER (WHERE p.converted)::int AS converted,
  -- CONNECTED Sales calls on the payment day and the 10 days before it, any date (user, 2026-12-04, was 7 days; was: up to the payment day, inside the page's calls)
  COALESCE(sum(p.conn_10d) FILTER (WHERE p.converted), 0)::int AS calls_before,
  COALESCE(sum(p.missed_nocb), 0)::int AS missed_nocb,
  COALESCE(sum(p.conn_calls), 0)::int AS conn_calls,
  COALESCE(sum(p.conn_conv), 0)::int AS conn_conv,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM p.first_call - p.came_in) / 3600.0) FILTER (WHERE p.first_call IS NOT NULL)::float8 AS first_call_h,
  COALESCE(sum(p.missed), 0)::int AS missed,
  COALESCE(sum(p.out_calls), 0)::int AS out_calls,
  COALESCE(sum(p.out_conn), 0)::int AS out_conn,
  -- a lead once in each split: out only / in only / both (2026-11-30)
  count(*) FILTER (WHERE p.out_calls > 0 AND p.in_calls = 0)::int AS called_out_only,
  count(*) FILTER (WHERE p.out_calls = 0 AND p.in_calls > 0)::int AS called_in_only,
  count(*) FILTER (WHERE p.out_calls > 0 AND p.in_calls > 0)::int AS called_both,
  count(*) FILTER (WHERE p.out_conn > 0 AND p.in_conn = 0)::int AS conn_out_only,
  count(*) FILTER (WHERE p.out_conn = 0 AND p.in_conn > 0)::int AS conn_in_only,
  count(*) FILTER (WHERE p.out_conn > 0 AND p.in_conn > 0)::int AS conn_both,
  count(*) FILTER (WHERE p.never_reached)::int AS never_reached,
  count(*) FILTER (WHERE p.never_reached AND p.out_calls > 0 AND p.in_calls = 0)::int AS never_out_only,
  count(*) FILTER (WHERE p.never_reached AND p.out_calls = 0 AND p.in_calls > 0)::int AS never_in_only,
  count(*) FILTER (WHERE p.never_reached AND p.out_calls > 0 AND p.in_calls > 0)::int AS never_both,
  ${convConnected ? sql`count(*) FILTER (WHERE p.conn > 0)` : sql`count(*)`}::int AS conv_base`;

type M = { leads: number; called: number; calls: number; connected: number; talk_h: number; effort: number; converted: number; calls_before: number; conn_calls: number; conn_conv: number; first_call_h: number | null; missed: number; out_calls: number; out_conn: number; conv_base: number };
/** the page's columns from a measure row */
const shape = (r: M & { key?: string; sub?: string | null }) => ({
  ...r,
  called_pct: pct(r.called, r.leads), calls_per_lead: r.called ? Math.round((r.calls / r.called) * 10) / 10 : null,
  connected_pct: pct(r.connected, r.called), effort_pct: pct(r.effort, r.leads), conv_pct: pctFit(r.converted, r.conv_base),   // #9: of the connected leads by default
  calls_before_avg: r.converted ? Math.round((r.calls_before / r.converted) * 10) / 10 : null,
  avg_talk_min: r.conn_conv ? Math.round((r.talk_h * 60 / r.conn_conv) * 10) / 10 : null,
  not_answered_pct: pct(r.out_calls - r.out_conn, r.out_calls),
  first_call_h: r.first_call_h == null ? null : Math.round(r.first_call_h * 10) / 10,
});

/** dr = null: the page's numbers; dr = { limit, offset }: a page of the LEADS behind one number (cm = tile metric, cdim / cval = the bar,
 *  row or cell), from the same CTEs, so the list always holds exactly the leads the number counts (user, 2026-11-30) */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runCalls(sql: Sql, f: Filters, periods: Periods, q: Record<string, string>, dr: { limit: number; offset: number } | null): Promise<any> {
    const p = periods.current;
    const callBasis = q.cbasis === 'call';
    const touch = f.basis !== 'created';
    const pp = paymentPeriod(f);
    const fromTs = sql`((${p.from}::date)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
    const toTs = sql`((${p.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
    // the Calls by filter was removed (user, 2026-11-30): every Sales call counts
    const ctype = q.ctype === 'outgoing' ? 'OUTGOING' : q.ctype === 'incoming' ? 'INCOMING' : q.ctype === 'missed' ? 'MISSED' : null;
    const minTalk = Math.max(0, Math.min(3600, Number.parseInt(q.min_talk ?? '0', 10) || 0));
    // the effort rule (filter pane): N calls made, or a connected call of at least S seconds (off = connecting does not count)
    // eff_calls=off: the number of calls does not count (e.g. only a connected call of 2 min+); both off = any connected call
    let effCalls: number | null = q.eff_calls === 'off' ? null : Math.max(1, Math.min(20, Number.parseInt(q.eff_calls ?? '3', 10) || 3));
    let effConn: number | null = q.eff_conn === 'off' ? null : Math.max(0, Math.min(3600, Number.parseInt(q.eff_conn ?? '0', 10) || 0));
    if (effCalls === null && effConn === null) effConn = 0;
    const effRule = sql`(${effConn === null ? sql`false` : sql`COALESCE(ca.conn_eff, 0) > 0`} OR ${effCalls === null ? sql`false` : sql`COALESCE(ca.calls, 0) >= ${effCalls}`})`;
    const called = q.called === 'called' || q.called === 'not_called' || q.called === 'connected' ? q.called : 'all';
    const dimBy = DIMS[q.dim_by ?? ''] ? q.dim_by! : 'touch_point';
    const dimSplit = q.dim_split && DIMS[q.dim_split] && q.dim_split !== dimBy ? q.dim_split : null;
    const cmpBy = CMP[q.cmp_by ?? ''] ? q.cmp_by! : 'touch_point';
    const today = todayIST();
    // #6 conversion counted on connected leads by default (conv_on=all: every lead in the selection)
    const convConnected = q.conv_on !== 'all';
    // Talk time card (user, 2026-12-03): converted leads only, their Sales calls in the last N days before paying (N up to 14, default 14),
    // looked up on the number whatever the page's dates
    const talkDays = [3, 7, 10, 14].includes(Number(q.talk_days)) ? Number(q.talk_days) : 14;
    // #7 "recent days" of the paid-without-connecting card
    const recentDays = [3, 7, 14, 30].includes(Number(q.recent_days)) ? Number(q.recent_days) : 7;
    const windowEnd = callBasis ? toTs : sql`now()`;

    // the leads and the moment each came in
    // no lead filter at all (newLeadWhere adds only is_duplicate = false): the latest lead per number comes from the nightly lookup
    // (analytics.mv_phone_latest_lead, sql/067, 2026-12-02); with any filter the latest lead AMONG THE FILTERED ones is still found live
    const plainLeads = f.dups !== '1' && !f.paid && !f.repeat && f.class_match !== '1' && f.foundation !== '1' && !f.converted && !f.pre_existing && !f.paid_touch
      && LIST_KEYS.every((k) => !(f[k] as string[] | undefined)?.length);
    // (2026-12-15, sql/081) the Call basis reads the Sales calls in date order (analytics.mv_sales_call: callyzer.calls is kept in number
    // order, so a date range read pages all over it). With no lead filter, each row already carries its number's latest lead and that
    // lead's first payment, so the 914k-row lead lookup and the per-lead payment lookups are gone.
    const plainCall = callBasis && plainLeads;
    const leadSet = plainCall
      ? sql`
        SELECT s.lead_id, s.phone_key, s.lead_source, s.class_raw, s.class_group, s.owner_id, s.owner_name, s.lead_stage, min(s.started_at) AS came_in, s.first_pay AS first_pay0
        FROM analytics.mv_sales_call s
        WHERE s.started_at >= ${fromTs} AND s.started_at < ${toTs} AND s.lead_id IS NOT NULL
        GROUP BY s.phone_key, s.lead_id, s.lead_source, s.class_raw, s.class_group, s.owner_id, s.owner_name, s.lead_stage, s.first_pay`
      : callBasis
      ? sql`
        SELECT DISTINCT ON (l.phone_key) l.lead_id, l.phone_key, l.lead_source, l.class_raw, l.class_group, l.owner_id, l.owner_name, l.lead_stage, fc.first_call AS came_in
        FROM (SELECT s.phone_key, min(s.started_at) AS first_call FROM analytics.mv_sales_call s
              WHERE s.started_at >= ${fromTs} AND s.started_at < ${toTs} GROUP BY 1) fc
        JOIN analytics.mv_lead_lite l ON l.phone_key = fc.phone_key AND l.phone_valid
        WHERE ${newLeadWhereDated(sql, f, p)}
        ORDER BY l.phone_key, l.created_at DESC, l.lead_id DESC`
      : sql`
        SELECT l.lead_id, CASE WHEN l.phone_valid THEN l.phone_key END AS phone_key, l.lead_source, l.class_raw, l.class_group, l.owner_id, l.owner_name, l.lead_stage,
               ${touch
                 ? sql`LEAST(CASE WHEN l.created_at >= ${fromTs} AND l.created_at < ${toTs} THEN l.created_at END, ft.first_touch)`
                 : sql`l.created_at`} AS came_in
        FROM analytics.mv_lead_lite l
        ${touch ? sql`LEFT JOIN (SELECT t.lead_id, min(t.touch_at) AS first_touch FROM analytics.mv_touch_flat t WHERE t.touch_date BETWEEN ${p.from} AND ${p.to}${andTouchMatch(sql, f)} GROUP BY 1) ft ON ft.lead_id = l.lead_id` : sql``}
        WHERE ${newLeadWhere(sql, f, p, touch ? { scope: 'union' } : {})}`;
    // the Sales calls that count for a lead
    // (sql/081) Call basis: mv_sales_call holds only Sales calls; Lead basis: callyzer.calls by number (its stored order)
    const callCond = sql`${callBasis ? sql`true` : sql`c.is_sales`}
      ${callBasis ? sql`AND c.started_at >= ${fromTs} AND c.started_at < ${toTs}` : sql`AND c.started_at >= l.came_in`}
      ${ctype ? sql`AND c.call_type = ${ctype}` : sql``}
      ${minTalk ? sql`AND c.duration_sec >= ${minTalk}` : sql``}`;
    const payCond = pp ? sql`AND pp.first_pay BETWEEN ${pp.from} AND ${pp.to}` : sql``;
    // Call date basis: a lead is in only when at least one call the filters keep (Calls by, Call type) reached it (user, 2026-11-30)
    const calledCond = called === 'called' ? sql`p.calls > 0` : called === 'not_called' ? sql`p.calls = 0` : called === 'connected' ? sql`p.conn > 0` : callBasis ? sql`p.calls > 0` : sql`true`;
    const dimExpr = (e: string) => sql.unsafe(`COALESCE(${e}::text, '(no touch)')`);
    const K = {
      reasons: sql`CASE WHEN p.calls = 0 THEN 'Never called' WHEN NOT p.effort THEN 'Called, not enough effort'
                       WHEN p.conn = 0 THEN 'Enough effort, never connected' ELSE 'Enough effort, connected' END`,
      by_calls: sql`CASE WHEN p.calls = 0 THEN '0 calls' WHEN p.calls <= 2 THEN '1–2 calls' WHEN p.calls <= 5 THEN '3–5 calls' WHEN p.calls <= 10 THEN '6–10 calls' ELSE '11+ calls' END`,
      by_connected: sql`CASE WHEN p.conn = 0 THEN '0 connected' WHEN p.conn = 1 THEN '1 connected' WHEN p.conn <= 3 THEN '2–3 connected' ELSE '4+ connected' END`,
      first_call: sql`CASE WHEN p.first_call IS NULL THEN 'Never called' WHEN p.first_call - p.came_in < interval '1 hour' THEN 'Within 1 h'
                       WHEN p.first_call - p.came_in < interval '6 hours' THEN '1–6 h' WHEN p.first_call - p.came_in < interval '24 hours' THEN '6–24 h'
                       WHEN p.first_call - p.came_in < interval '3 days' THEN '1–3 days' ELSE '3+ days' END`,
      attempts: sql`CASE WHEN p.first_conn_n = 1 THEN '1st call' WHEN p.first_conn_n = 2 THEN '2nd call' WHEN p.first_conn_n = 3 THEN '3rd call'
                       WHEN p.first_conn_n <= 5 THEN '4–5 calls' ELSE '6+ calls' END`,
      talk: sql`CASE WHEN p.tw_n = 0 THEN 'No calls in those days' WHEN p.tw_conn = 0 THEN 'Called, none connected' WHEN p.tw_talk < 120 THEN 'Under 2 min'
                 WHEN p.tw_talk < 600 THEN '2–10 min' WHEN p.tw_talk < 1800 THEN '10–30 min' ELSE '30 min +' END`,
      pnc: sql`CASE WHEN p.connected_before THEN 'Connected before these dates' WHEN p.calls = 0 THEN 'Never called' WHEN p.last_before_pay IS NULL THEN 'Called only after paying'
                WHEN p.last_before_pay >= ((p.first_pay - ${recentDays}::int)::timestamp AT TIME ZONE 'Asia/Kolkata') THEN 'Called in the last ' || ${recentDays}::text || ' days, never connected'
                ELSE 'No call in the ' || ${recentDays}::text || ' days before paying' END`,
    };
    const MISSED_T = sql`('MISSED', 'REJECTED', 'BLOCKED')`;
    const METRIC_KEYS = new Set(['leads', 'called', 'not_called', 'connected', 'effort', 'converted', 'paid', 'never_reached', 'missed', 'missed_nocb', 'talk', 'paid_no_connect', 'outgoing']);
    // the next outgoing Sales call after a missed one, precomputed nightly (analytics.mv_call_next_out, sql/065)
    const callBack = sql`LEFT JOIN (SELECT n.call_id, n.next_out AS next FROM analytics.mv_call_next_out n) cb ON cb.call_id = m.call_id`;
    const missedKey = sql`CASE WHEN cb.next IS NULL THEN 'Never called back' WHEN cb.next - m.started_at < interval '1 hour' THEN 'Called back within 1 h'
                       WHEN cb.next - m.started_at < interval '24 hours' THEN 'Called back in 1–24 h' ELSE 'Called back after 24 h' END`;
    const resultKey = sql`CASE WHEN pc.call_type = 'OUTGOING' AND pc.is_connected THEN 'Outgoing · connected' WHEN pc.call_type = 'OUTGOING' THEN 'Outgoing · not connected'
                       WHEN pc.call_type = 'INCOMING' THEN 'Incoming' ELSE 'Missed' END`;
    const neverFixed = sql`((pc.call_type = 'OUTGOING' AND NOT pc.is_connected AND p.conn = 0)   -- not one connected call in the page's dates (user, 2026-12-04)
                       OR (pc.call_type IN ${MISSED_T} AND (lc.last_out IS NULL OR lc.last_out < pc.started_at)))`;
    // Which leads one tile, bar, row or cell stands for. T = where to look for the lead's calls: pc (the page's leads) for the lead lists,
    // c (all the calls of the lead set, before the page's leads are picked) for the page picks below.
    const metricOf = (T: Frag): Record<string, Frag> => ({
        leads: sql`true`, called: sql`p.calls > 0`, not_called: sql`p.calls = 0`, connected: sql`p.conn > 0`, effort: sql`p.effort`, converted: sql`p.converted`,
        paid: sql`p.paid`, never_reached: sql`p.never_reached`, missed: sql`p.missed > 0`, missed_nocb: sql`p.missed_nocb > 0`, talk: sql`p.talk > 0`, paid_no_connect: sql`p.paid AND p.conn = 0`,
        outgoing: sql`p.out_calls > 0`, incoming: sql`p.lead_id IN (SELECT pc.lead_id FROM ${T} pc WHERE pc.call_type = 'INCOMING')`,
        called_out_only: sql`p.out_calls > 0 AND p.in_calls = 0`, called_in_only: sql`p.out_calls = 0 AND p.in_calls > 0`, called_both: sql`p.out_calls > 0 AND p.in_calls > 0`,
        conn_out_only: sql`p.out_conn > 0 AND p.in_conn = 0`, conn_in_only: sql`p.out_conn = 0 AND p.in_conn > 0`, conn_both: sql`p.out_conn > 0 AND p.in_conn > 0`,
        never_out_only: sql`p.never_reached AND p.out_calls > 0 AND p.in_calls = 0`, never_in_only: sql`p.never_reached AND p.out_calls = 0 AND p.in_calls > 0`,
        never_both: sql`p.never_reached AND p.out_calls > 0 AND p.in_calls > 0`,
    });
    // one bar / row / cell (dd = which chart, dv = which bar); metric = a funnel bar. Call-level bars test `lead_id IN (one pass over the calls)`.
    // No join of lc onto p / sel here: the planner's CTE estimates (billions of rows) split such a join into 500,000+ batches on disk (33 s for
    // 2,519 leads, 2026-12-01); last_conn comes from p0, which already holds lc.
    const condOf = (T: Frag, dd: string, dv: string): Frag => {
      const named = /^(dim|cmp):(.+)$/.exec(dd);
      return dd === 'reasons' ? sql`NOT p.paid AND ${K.reasons} = ${dv}`
        : dd === 'by_calls' || dd === 'by_connected' || dd === 'first_call' ? sql`${K[dd]} = ${dv}`
        : dd === 'attempts' ? sql`p.first_conn_n IS NOT NULL AND ${K.attempts} = ${dv}`
        : dd === 'talk' ? sql`p.converted AND ${K.talk} = ${dv}`
        : dd === 'pnc' ? sql`p.paid AND p.conn = 0 AND ${K.pnc} = ${dv}`
        : dd === 'class' ? sql`COALESCE(p.class_group, '(no class)') = ${dv}`
        : named && named[1] === 'dim' && DIMS[named[2]!] ? sql`${dimExpr(DIMS[named[2]!]!)} = ${dv}`
        : named && named[1] === 'cmp' && CMP[named[2]!] ? sql`${dimExpr(CMP[named[2]!]!)} = ${dv}`
        : dd === 'unanswered' ? sql`${dimExpr(TP)} = ${dv} AND p.lead_id IN (SELECT pc.lead_id FROM ${T} pc LEFT JOIN lc ON lc.phone_key = pc.phone_key WHERE ${neverFixed})`
        : dd === 'missed' ? sql`p.lead_id IN (SELECT m.lead_id FROM ${T} m ${callBack} WHERE m.call_type IN ${MISSED_T} AND ${missedKey} = ${dv})`
        : dd === 'results' ? sql`p.lead_id IN (SELECT pc.lead_id FROM ${T} pc WHERE ${resultKey} = ${dv})`
        : dd === 'heat' && /^[1-7]\|\d{1,2}$/.test(dv) ? sql`p.lead_id IN (SELECT pc.lead_id FROM ${T} pc WHERE pc.call_type = 'OUTGOING'
              AND extract(isodow FROM pc.started_at AT TIME ZONE 'Asia/Kolkata') = ${Number(dv.split('|')[0])} AND extract(hour FROM pc.started_at AT TIME ZONE 'Asia/Kolkata') = ${Number(dv.split('|')[1])})`
        : dd === 'metric' && METRIC_KEYS.has(dv) ? metricOf(T)[dv]!
        : sql`true`;
    };
    // Page picks (user, 2026-12-01): bars / rows the viewer clicked narrow the WHOLE page (they combine); focus = JSON [[chart, bar], ...]
    let focus: [string, string][] = [];
    try { const v: unknown = JSON.parse(q.focus || '[]'); if (Array.isArray(v)) focus = v.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string').slice(0, 8); } catch { focus = []; }
    const focusCond = focus.reduce<Frag>((acc, [d, v]) => sql`${acc} AND ${condOf(sql`c`, d, v)}`, sql`true`);
    // the charts that need the credited touch (ft)
    const touchy = (d: string) => d === 'unanswered' || /^(dim|cmp):(touch_point|medium|campaign)$/.test(d);
    // the lead list: which leads (a tile), narrowed to one bar / row / cell
    let drillSel: Frag | null = null;
    if (dr) {
      const METRIC = metricOf(sql`pc`);
      const cm = Object.prototype.hasOwnProperty.call(METRIC, q.cm ?? '') ? q.cm! : 'leads';
      // a sub-row adds a second one (cdim2 / cval2)
      const dimCond = sql`${condOf(sql`pc`, q.cdim ?? '', q.cval ?? '')} AND ${condOf(sql`pc`, q.cdim2 ?? '', q.cval2 ?? '')}`;
      const needFt = touchy(q.cdim ?? '') || touchy(q.cdim2 ?? '');
      const SORT: Record<string, string> = { calls: 's.calls', conn: 's.conn', talk_min: 's.talk_min', first_call: 's.first_call', last_conn: 's.last_conn', came_in: 's.came_in', first_pay: 's.first_pay', lead_name: 'l.name', owner_name: 's.owner_name' };
      const sortCol = SORT[q.sort ?? ''] ?? 's.calls';
      const dir = q.dir === 'asc' ? 'ASC' : 'DESC';
      const term = (q.q ?? '').trim();
      const like = `%${term}%`;
      drillSel = sql`, sel AS MATERIALIZED (
        SELECT p.lead_id, p.calls, p.conn, round(p.talk / 60.0, 1)::float8 AS talk_min, p.first_call, p.came_in, p.first_pay::text AS first_pay, p.paid, p.converted,
               p.owner_name, p.lead_stage, p.class_group, p.lead_source, ${needFt ? sql`COALESCE(ft.touch_point, '(no touch)')` : sql`NULL::text`} AS touch_point,
               p.last_conn   -- the latest Sales call that got through, ANY date (user, 2026-12-01: shows why a lead is 'connected before these dates')
        FROM p ${needFt ? sql`LEFT JOIN ft ON ft.lead_id = p.lead_id` : sql``}
        WHERE ${METRIC[cm]!} AND ${dimCond})
      SELECT s.*, COALESCE(l.name, s.lead_id) AS lead_name, l.first_name__c AS first_name, l.last_name__c AS last_name, l.mobile_number__c AS mobile, count(*) OVER ()::int AS total_rows
      FROM sel s LEFT JOIN salesforce.lead_master__c l ON l.id = s.lead_id
      ${term ? sql`WHERE (l.name ILIKE ${like} OR l.mobile_number__c ILIKE ${like} OR concat_ws(' ', l.first_name__c, l.last_name__c) ILIKE ${like})` : sql``}
      ORDER BY ${sql.unsafe(sortCol)} ${sql.unsafe(dir)} NULLS LAST, s.lead_id LIMIT ${dr.limit} OFFSET ${dr.offset}`;
    }

    // the credited touch is costly (every touch of every lead): it moves before the page's leads only when a page pick needs it
    const focusFt = focus.some(([d]) => touchy(d));
    const ftSrc = focusFt ? sql`p0` : sql`p`;
    // Credit touch, every basis (user, 2026-12-03; was the last touch in the selection): the lead's last touch at or before its last counted
    // Sales call (p.credit_at), any date, so a touch before the page's dates counts too. An Eduport App touch gets no credit when a
    // Sales call (in or out) connected with the lead in the 5 days BEFORE the install (sql/085, was outgoing only in sql/068); the touch before it gets the credit. No touch
    // left = '(no touch)'. The 30-minute-before-payment rule was dropped on this page (user, 2026-12-03); Overview keeps it.
    const ftCtes = sql`
      ftc AS MATERIALIZED (
        SELECT t.lead_id, t.touch_point, t.medium, t.campaign, t.touch_at, t.touch_id,
               -- precomputed nightly (analytics.mv_app_touch_called, sql/065): the same test, once per touch instead of per view
               (t.touch_point = 'Eduport App' AND p.phone_key IS NOT NULL AND EXISTS (SELECT 1 FROM analytics.mv_app_touch_called a WHERE a.touch_id = t.touch_id)) AS called_before
        -- (2026-12-15) a page pick on a touch runs this over EVERY lead of the page (p0): the join must stay one hash join over the touches.
        -- With the smaller lead estimate of sql/081 the planner read all 837k touches in lead order instead (22 s of random reads, was 2 s);
        -- the expression on t keeps it off that path. Same rows.
        FROM analytics.mv_touch_flat t JOIN ${ftSrc} p ON p.lead_id = ${focusFt ? sql`(t.lead_id || '')` : sql`t.lead_id`}
        -- (2026-12-09) with touch filters on (campaign, touch point, medium ...), only a matching touch can take the credit: a lead counted
        -- for campaign X showed under another campaign when a later, non-matching touch came before its last call
        WHERE t.touch_at <= p.credit_at${andTouchMatch(sql, f)}),
      ft AS MATERIALIZED (
        SELECT p.lead_id, k.touch_point, k.medium, k.campaign,
               NULL::text AS fallback   -- no touch left: (no touch), whichever rule removed it (user, 2026-11-30)
        FROM ${ftSrc} p LEFT JOIN (SELECT DISTINCT ON (ftc.lead_id) ftc.* FROM ftc WHERE NOT ftc.called_before ORDER BY ftc.lead_id, ftc.touch_at DESC, ftc.touch_id DESC) k
          ON k.lead_id = p.lead_id),
`;
    const pCte = sql`
      p AS MATERIALIZED (SELECT p.* FROM p0 p ${focusFt ? sql`LEFT JOIN ft ON ft.lead_id = p.lead_id` : sql``}
        WHERE ${calledCond} AND ${focusCond}),
`;
    // (2026-12-02) the page asks in parts: top = the first screen, rest = the cards further down (loaded when scrolled to), compare =
    // only the Compare rows (that card used to run the whole calculation twice, once per period). No part = everything (lists, exports).
    const PARTS: Record<string, string[]> = {
      top: ['kpis', 'reasons', 'by_calls', 'by_connected', 'first_call', 'attempts', 'results', 'by_class', 'call_types'],
      rest: ['dims', 'talk', 'missed', 'unanswered', 'heat', 'daily'],   // paid_no_connect: card removed (user, 2026-12-03)
      compare: ['compare', 'kpis'],   // kpis: the card's Total row
    };
    const part = PARTS[q.part ?? ''] ? q.part! : null;
    const want = (k: string) => !part || PARTS[part]!.includes(k);
    const mainQ = sql<Record<string, unknown>[]>`
      -- (2026-12-02) the lead's first payment rides on the lead step: a separate pa CTE joined back twice made the planner expect 20 million
      -- leads (130k in fact) and pick disk-heavy sorts for every card
      -- (2026-12-15, sql/081) no payment-date window: the first payment comes from the nightly lookup (mv_lead_first_pay, or the row of
      -- mv_sales_call with no lead filter), the same min over the lead's numbers; with a window it is still looked up lead by lead
      WITH l AS MATERIALIZED (
        SELECT l0.lead_id, l0.phone_key, l0.lead_source, l0.class_raw, l0.class_group, l0.owner_id, l0.owner_name, l0.lead_stage, l0.came_in,
               ${pp ? sql`(SELECT min(pp.first_pay) FROM analytics.mv_lead_phone lp JOIN analytics.mv_phone_pay pp ON pp.phone_key = lp.phone_key WHERE lp.lead_id = l0.lead_id ${payCond})`
                 : plainCall ? sql`l0.first_pay0` : sql`fp.first_pay`} AS first_pay
        FROM (${leadSet}) l0 ${!pp && !plainCall ? sql`LEFT JOIN analytics.mv_lead_first_pay fp ON fp.lead_id = l0.lead_id` : sql``}),
      c AS MATERIALIZED (
        SELECT l.lead_id, l.phone_key, l.came_in, l.first_pay, c.call_id, c.started_at, c.duration_sec, c.call_type, c.is_connected, c.employee_code
        FROM l JOIN ${callBasis ? sql`analytics.mv_sales_call c ON c.phone_key = l.phone_key` : sql`callyzer.calls c ON c.number_last10 = l.phone_key`} AND ${callCond}
        WHERE l.phone_key IS NOT NULL),
      -- (2026-12-02) each lead's first connected call; its place among the lead's calls is counted below (was a row_number over every call: a
      -- sort of ~410k calls, ~4 s)
      fcc AS MATERIALIZED (SELECT DISTINCT ON (c.lead_id) c.lead_id, c.started_at AS fc_at, c.call_id AS fc_id FROM c WHERE c.is_connected ORDER BY c.lead_id, c.started_at, c.call_id),
      -- each lead's calls added up first, then ONE hash join to the leads (a nested loop of leads x calls took > 80 s)
      ca AS MATERIALIZED (
        SELECT c.lead_id, count(*)::int AS calls, count(c.lead_id) FILTER (WHERE c.is_connected)::int AS conn,
               count(c.lead_id) FILTER (WHERE c.is_connected)::int AS conn_calls,
               count(c.lead_id) FILTER (WHERE c.is_connected AND c.duration_sec >= ${effConn ?? 0})::int AS conn_eff,
               COALESCE(sum(c.duration_sec), 0)::bigint AS talk, max(c.duration_sec) AS longest,
               min(c.started_at) AS first_call, NULLIF(count(*) FILTER (WHERE (c.started_at, c.call_id) <= (fcc.fc_at, fcc.fc_id)), 0)::int AS first_conn_n,
               count(c.lead_id) FILTER (WHERE c.call_type IN ('MISSED', 'REJECTED', 'BLOCKED'))::int AS missed,   -- rejected / blocked = missed (user, 2026-11-30)
               -- missed calls with no outgoing Sales call after them (sql/065 lookup), for the Missed tile (user, 2026-12-03)
               count(c.lead_id) FILTER (WHERE c.call_type IN ('MISSED', 'REJECTED', 'BLOCKED') AND nx.next_out IS NULL)::int AS missed_nocb,
               max(c.started_at) AS last_call,
               count(c.lead_id) FILTER (WHERE c.call_type = 'OUTGOING')::int AS out_calls,
               count(c.lead_id) FILTER (WHERE c.call_type = 'OUTGOING' AND c.is_connected)::int AS out_conn,
               count(c.lead_id) FILTER (WHERE c.first_pay IS NOT NULL AND c.started_at < ((c.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'))::int AS calls_before_pay,
               COALESCE(sum(c.duration_sec) FILTER (WHERE c.first_pay IS NOT NULL AND c.started_at < ((c.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')), 0)::bigint AS talk_before_pay,
               -- connected calls up to the payment day: what the conversion rule needs (user, 2026-11-30; a connect AFTER paying did not bring the sale)
               count(c.lead_id) FILTER (WHERE c.is_connected AND c.first_pay IS NOT NULL AND c.started_at < ((c.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'))::int AS conn_before_pay,
               count(c.lead_id) FILTER (WHERE c.call_type <> 'OUTGOING')::int AS in_calls,
               count(c.lead_id) FILTER (WHERE c.call_type <> 'OUTGOING' AND c.is_connected)::int AS in_conn,
               max(c.started_at) FILTER (WHERE c.first_pay IS NOT NULL AND c.started_at < ((c.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')) AS last_before_pay,
               -- talk time (tiles, tables): stops at the payment day for a converted lead (user, 2026-11-30)
               COALESCE(sum(c.duration_sec) FILTER (WHERE c.started_at < we.t), 0)::bigint AS talk_conv,
               count(c.lead_id) FILTER (WHERE c.is_connected AND c.started_at < we.t)::int AS conn_conv
        FROM c LEFT JOIN fcc ON fcc.lead_id = c.lead_id
        LEFT JOIN analytics.mv_call_next_out nx ON nx.call_id = c.call_id AND c.call_type IN ('MISSED', 'REJECTED', 'BLOCKED')
        CROSS JOIN LATERAL (SELECT CASE WHEN (c.first_pay IS NOT NULL AND c.first_pay >= (c.came_in AT TIME ZONE 'Asia/Kolkata')::date) THEN ((c.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') ELSE ${windowEnd} END AS t) we
        GROUP BY c.lead_id),
      -- every Sales call to these numbers, any date: the first and last connected call and the last outgoing call (callbacks, #5 #7 #13)
      -- (2026-12-02) the nightly history (analytics.mv_phone_call_hist, sql/067) plus the calls made after it was built: the same answer
      -- without reading every Sales call to these numbers on each view
      lc AS MATERIALIZED (
        SELECT x.phone_key, min(x.first_conn) AS first_conn, max(x.last_conn) AS last_conn, max(x.last_out) AS last_out
        FROM (
          SELECT h.phone_key, h.first_conn, h.last_conn, h.last_out FROM analytics.mv_phone_call_hist h
          WHERE h.phone_key IN (SELECT l.phone_key FROM l WHERE l.phone_key IS NOT NULL)
          UNION ALL
          SELECT c7.number_last10, min(c7.started_at) FILTER (WHERE c7.is_connected), max(c7.started_at) FILTER (WHERE c7.is_connected),
                 max(c7.started_at) FILTER (WHERE c7.call_type = 'OUTGOING')
          FROM callyzer.calls c7
          WHERE c7.started_at > COALESCE((SELECT u.upto FROM analytics.mv_phone_call_hist_upto u), '-infinity'::timestamptz)
            AND c7.number_last10 IN (SELECT l.phone_key FROM l WHERE l.phone_key IS NOT NULL)
            AND c7.is_sales
          GROUP BY 1) x
        GROUP BY 1),
      p0 AS MATERIALIZED (
        SELECT l.lead_id, l.phone_key, l.lead_source, l.class_raw, l.class_group, l.owner_id, l.owner_name, l.lead_stage, l.came_in,
               ${effRule} AS effort,
               COALESCE(ca.calls, 0) AS calls, COALESCE(ca.conn, 0) AS conn, COALESCE(ca.conn_calls, 0) AS conn_calls, COALESCE(ca.talk_conv, 0) AS talk, COALESCE(ca.conn_conv, 0) AS conn_conv, ca.longest,
               ca.first_call, ca.first_conn_n, COALESCE(ca.missed, 0) AS missed, COALESCE(ca.out_calls, 0) AS out_calls, COALESCE(ca.out_conn, 0) AS out_conn,
               (l.first_pay IS NOT NULL AND l.first_pay >= (l.came_in AT TIME ZONE 'Asia/Kolkata')::date) AS paid,
               -- #6: converted = paid, and (by default) a connected call by the end of the payment day (2026-12-03: was any connected call,
               -- after paying too, which counted 122 of 944 paid leads of Nov whose only connect came after the payment)
               (l.first_pay IS NOT NULL AND l.first_pay >= (l.came_in AT TIME ZONE 'Asia/Kolkata')::date ${convConnected ? sql`AND COALESCE(ca.conn_before_pay, 0) > 0` : sql``}) AS converted,
               COALESCE(ca.in_calls, 0) AS in_calls, COALESCE(ca.in_conn, 0) AS in_conn, ca.last_before_pay, COALESCE(ca.missed_nocb, 0) AS missed_nocb,
               -- the credited touch is the last touch up to this moment (user, 2026-12-03): the lead's last counted Sales call (a converted lead: its
               -- last one up to the payment day). No such call = NULL = no touch (user, 2026-12-03: "those with no call get no touch")
               CASE WHEN l.first_pay IS NOT NULL AND l.first_pay >= (l.came_in AT TIME ZONE 'Asia/Kolkata')::date
                    THEN ca.last_before_pay ELSE ca.last_call END AS credit_at,
               -- paid leads (user, 2026-12-03): Sales calls to the number in the 14 days before the payment day and on it, ANY date (not only the page's
               -- dates): connected calls in the last 10 days (Avg connected calls before conversion) and the talk card's last N days
               COALESCE(pw.conn_10d, 0) AS conn_10d, COALESCE(pw.tw_n, 0) AS tw_n, COALESCE(pw.tw_conn, 0) AS tw_conn, COALESCE(pw.tw_talk, 0) AS tw_talk,
               -- #5 never reached: called, no call connected, and no connected Sales call after it either (no callback that got through)
               (COALESCE(ca.calls, 0) > 0 AND COALESCE(ca.conn, 0) = 0 AND (lc.last_conn IS NULL OR lc.last_conn < ca.first_call)) AS never_reached,
               (lc.first_conn IS NOT NULL AND lc.first_conn < l.came_in) AS connected_before, lc.last_conn,
               COALESCE(ca.calls_before_pay, 0) AS calls_before_pay, COALESCE(ca.conn_before_pay, 0) AS conn_before_pay, COALESCE(ca.talk_before_pay, 0) AS talk_before_pay, l.first_pay
        FROM l LEFT JOIN ca ON ca.lead_id = l.lead_id LEFT JOIN lc ON lc.phone_key = l.phone_key
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (WHERE x.is_connected AND x.started_at >= ((l.first_pay - 10)::timestamp AT TIME ZONE 'Asia/Kolkata'))::int AS conn_10d,
                 count(*) FILTER (WHERE x.started_at >= ((l.first_pay - ${talkDays}::int)::timestamp AT TIME ZONE 'Asia/Kolkata'))::int AS tw_n,
                 count(*) FILTER (WHERE x.is_connected AND x.started_at >= ((l.first_pay - ${talkDays}::int)::timestamp AT TIME ZONE 'Asia/Kolkata'))::int AS tw_conn,
                 COALESCE(sum(x.duration_sec) FILTER (WHERE x.started_at >= ((l.first_pay - ${talkDays}::int)::timestamp AT TIME ZONE 'Asia/Kolkata')), 0)::bigint AS tw_talk
          FROM callyzer.calls x
          WHERE l.phone_key IS NOT NULL AND l.first_pay IS NOT NULL AND l.first_pay >= (l.came_in AT TIME ZONE 'Asia/Kolkata')::date
            AND x.number_last10 = l.phone_key AND x.is_sales
            AND x.started_at >= ((l.first_pay - 14)::timestamp AT TIME ZONE 'Asia/Kolkata') AND x.started_at < ((l.first_pay + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')) pw ON true),
      ${focusFt ? sql`${ftCtes}${pCte}` : sql`${pCte}${ftCtes}`}
      pc AS MATERIALIZED (SELECT c.* FROM c WHERE c.lead_id IN (SELECT p.lead_id FROM p)),
      -- Talk time (user, 2026-11-30): the SAME calls as the rest of the page (the filters, the basis), for a converted lead only up to its
      -- payment day. Was a separate 7-90 day window and owner switch, which put called leads under No calls.
      -- Converted = the page's rule (paid + a connected call at any time). The bands use only the calls up to the payment, so a lead reached
      -- only after paying sits in 'Called, never connected' as a conversion (user, 2026-11-30: that is wanted).
      tk AS (SELECT p.lead_id FROM p)
      ${drillSel ?? sql`SELECT
        ${want('kpis') ? sql`(SELECT row_to_json(x) FROM (SELECT ${measures(sql, convConnected)}, count(*) FILTER (WHERE p.phone_key IS NULL)::int AS no_phone,
                                           (SELECT count(*) FROM (SELECT DISTINCT pc.employee_code FROM pc) z)::int AS callers FROM p) x)` : sql`NULL::json`} AS kpis,
        ${want('reasons') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.reasons} AS key, count(*)::int AS value,
                  round(avg(p.calls)::numeric, 1)::float8 AS avg_calls
           FROM p WHERE NOT p.paid GROUP BY 1) x)` : sql`NULL::json`} AS reasons,
        ${want('by_calls') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.by_calls} AS key,
                  count(*)::int AS value, count(*) FILTER (WHERE p.converted)::int AS converted, count(*) FILTER (WHERE p.conn > 0)::int AS base FROM p GROUP BY 1) x)` : sql`NULL::json`} AS by_calls,
        ${want('by_connected') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.by_connected} AS key,
                  count(*)::int AS value, count(*) FILTER (WHERE p.converted)::int AS converted, count(*) FILTER (WHERE p.conn > 0)::int AS base FROM p GROUP BY 1) x)` : sql`NULL::json`} AS by_connected,
        ${want('first_call') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.first_call} AS key,
                  count(*)::int AS value, count(*) FILTER (WHERE p.converted)::int AS converted, count(*) FILTER (WHERE p.conn > 0)::int AS base FROM p GROUP BY 1) x)` : sql`NULL::json`} AS first_call,
        ${want('attempts') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.attempts} AS key, count(*)::int AS value
           FROM p WHERE p.first_conn_n IS NOT NULL GROUP BY 1) x)` : sql`NULL::json`} AS attempts,
        ${want('dims') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${dimExpr(DIMS[dimBy]!)} AS key, ${dimSplit ? dimExpr(DIMS[dimSplit]!) : sql`NULL::text`} AS sub, ${measures(sql, convConnected)}
           FROM p LEFT JOIN ft ON ft.lead_id = p.lead_id
           GROUP BY GROUPING SETS ((${dimExpr(DIMS[dimBy]!)})${dimSplit ? sql`, (${dimExpr(DIMS[dimBy]!)}, ${dimExpr(DIMS[dimSplit]!)})` : sql``})) x)` : sql`NULL::json`} AS dims,
        ${want('compare') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${dimExpr(CMP[cmpBy]!)} AS key, ${measures(sql, convConnected)} FROM p LEFT JOIN ft ON ft.lead_id = p.lead_id GROUP BY 1) x)` : sql`NULL::json`} AS compare,
        ${want('talk') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.talk} AS key,
                  count(*)::int AS value, count(*)::int AS converted, (sum(p.tw_talk) / 3600.0)::float8 AS hours FROM p WHERE p.converted GROUP BY 1) x)` : sql`NULL::json`} AS talk,
        ${want('missed') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${missedKey} AS key, count(*)::int AS value
           FROM pc m ${callBack}
           WHERE m.call_type IN ${MISSED_T} GROUP BY 1) x)` : sql`NULL::json`} AS missed,
        ${want('unanswered') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           -- only what was never put right (user, 2026-11-30): an unanswered outgoing call with no connected call after it; a missed / rejected
           -- call from the lead with no outgoing call after it (the called-back ones are in Missed calls from leads)
           -- (2026-12-02) counted per lead first (one row per called lead), then grouped by the credited touch: was every call joined to it (4 s)
           SELECT ${dimExpr(TP)} AS key,
                  count(*) FILTER (WHERE p.never_reached)::int AS never_reached,
                  count(*) FILTER (WHERE u.na > 0 AND p.conn = 0)::int AS not_answered,   -- leads, not calls (user, 2026-12-04): an unanswered outgoing call and not one connected call in the page's dates
                  count(*) FILTER (WHERE u.ms > 0)::int AS missed   -- leads, not calls (user, 2026-12-04): a missed call from the lead with no outgoing call after it
           FROM (SELECT pc.lead_id,
                        count(*) FILTER (WHERE pc.call_type = 'OUTGOING' AND NOT pc.is_connected) AS na,
                        count(*) FILTER (WHERE pc.call_type IN ('MISSED', 'REJECTED', 'BLOCKED') AND (lc.last_out IS NULL OR lc.last_out < pc.started_at)) AS ms
                 FROM pc LEFT JOIN lc ON lc.phone_key = pc.phone_key GROUP BY pc.lead_id) u
           JOIN p ON p.lead_id = u.lead_id LEFT JOIN ft ON ft.lead_id = u.lead_id GROUP BY 1) x)` : sql`NULL::json`} AS unanswered,
        ${want('heat') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT extract(isodow FROM pc.started_at AT TIME ZONE 'Asia/Kolkata')::int AS dow, extract(hour FROM pc.started_at AT TIME ZONE 'Asia/Kolkata')::int AS hour,
                  count(*)::int AS calls, count(*) FILTER (WHERE pc.is_connected)::int AS connected
           FROM pc WHERE pc.call_type = 'OUTGOING' GROUP BY 1, 2) x)` : sql`NULL::json`} AS heat,
        ${want('daily') ? sql`(SELECT COALESCE(json_agg(x ORDER BY x.d), '[]') FROM (
           SELECT gs.day::date::text AS d, COALESCE(cc.calls, 0)::int AS calls, COALESCE(cc.connected, 0)::int AS connected, COALESCE(cv.conversions, 0)::int AS conversions, COALESCE(ng.leads, 0)::int AS leads
           FROM generate_series(${p.from}::date, LEAST(${p.to}::date, ${today}::date), interval '1 day') AS gs(day)
           LEFT JOIN (SELECT (pc.started_at AT TIME ZONE 'Asia/Kolkata')::date AS d, count(*) AS calls, count(*) FILTER (WHERE pc.is_connected) AS connected FROM pc GROUP BY 1) cc ON cc.d = gs.day::date
           LEFT JOIN (SELECT p.first_pay AS d, count(*) AS conversions FROM p WHERE p.converted GROUP BY 1) cv ON cv.d = gs.day::date
           -- leads generated, touch basis (user, 2026-12-04): leads created OR touched that day, each lead once a day, under the page's
           -- lead filters, whatever the page's date basis
           LEFT JOIN (SELECT x.d, count(*) AS leads FROM (
                        SELECT m.lead_id, (m.created_at AT TIME ZONE 'Asia/Kolkata')::date AS d FROM analytics.mv_lead_lite m
                         WHERE m.created_at >= ${fromTs} AND m.created_at < ${toTs}
                        UNION SELECT t.lead_id, t.touch_date FROM analytics.mv_touch_flat t WHERE t.touch_date BETWEEN ${p.from} AND ${p.to}${andTouchMatch(sql, f)}) x
                      JOIN analytics.mv_lead_lite l ON l.lead_id = x.lead_id
                      WHERE ${newLeadWhere(sql, f, null)} GROUP BY 1) ng ON ng.d = gs.day::date) x)` : sql`NULL::json`} AS daily,
        ${want('results') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${resultKey} AS key,
                  count(*)::int AS value FROM pc GROUP BY 1) x)` : sql`NULL::json`} AS results,
        ${want('by_class') ? sql`(SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT COALESCE(p.class_group, '(no class)') AS key, COALESCE(sum(p.calls), 0)::int AS value, COALESCE(sum(p.conn_calls), 0)::int AS connected,
                  -- split by type (user, 2026-12-03): outgoing, answered incoming, missed (rejected / blocked included)
                  COALESCE(sum(p.out_calls), 0)::int AS outgoing, COALESCE(sum(p.in_calls - p.missed), 0)::int AS incoming, COALESCE(sum(p.missed), 0)::int AS missed
           FROM p GROUP BY 1) x)` : sql`NULL::json`} AS by_class,
        ${want('call_types') ? sql`-- #3 calls by type
        (SELECT row_to_json(x) FROM (SELECT count(*) FILTER (WHERE pc.call_type = 'OUTGOING')::int AS outgoing, count(*) FILTER (WHERE pc.call_type = 'INCOMING')::int AS incoming,
                                            count(*) FILTER (WHERE pc.call_type IN ('MISSED', 'REJECTED', 'BLOCKED'))::int AS missed FROM pc) x)` : sql`NULL::json`} AS call_types,
        ${want('paid_no_connect') ? sql`-- #7 leads that paid without a connected call
        (SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${K.pnc} AS key, count(*)::int AS value
           FROM p WHERE p.paid AND p.conn = 0 GROUP BY 1) x)` : sql`NULL::json`} AS paid_no_connect`}`;
    // diagnosis on the preview only (SEQ_TIMING=1 build): ?explain=1 returns the plan instead of the answer
    if (q.explain === '1' && (globalThis as { __seqTiming?: boolean }).__seqTiming) {
      const plan = await sql<{ "QUERY PLAN": string }[]>`EXPLAIN (ANALYZE, FORMAT TEXT) ${mainQ}`;
      return { plan: plan.map((r) => r["QUERY PLAN"]) };
    }
    if (dr) return await mainQ;
    const [row] = await mainQ;

    // base = connected leads of the band (talk card: all its leads)
    type B = { key: string; value: number; converted?: number; base?: number };
    const conv = (rows: B[]) => rows.map((r) => ({ ...r, base: r.base ?? r.value, secondary: r.converted !== undefined ? pctFit(r.converted, r.base ?? r.value) : undefined }));
    const has = (v: unknown) => v !== null && v !== undefined;
    const k = has(row!.kpis) ? shape(row!.kpis as M) : null;
    const dims = has(row!.dims) ? (row!.dims as (M & { key: string; sub: string | null })[]).map(shape) : null;
    return {
      period: p, basis: callBasis ? 'call' : touch ? 'touch' : 'created', payment_period: pp, part: part ?? 'all',
      kpis: k ? { ...k, no_phone: (row!.kpis as { no_phone: number }).no_phone, callers: (row!.kpis as { callers: number }).callers } : undefined,
      reasons: row!.reasons ?? undefined,
      by_calls: has(row!.by_calls) ? conv(row!.by_calls as B[]) : undefined, by_connected: has(row!.by_connected) ? conv(row!.by_connected as B[]) : undefined,
      first_call: has(row!.first_call) ? conv(row!.first_call as B[]) : undefined,
      attempts: row!.attempts ?? undefined, talk: has(row!.talk) ? conv(row!.talk as B[]) : undefined, missed: row!.missed ?? undefined, results: row!.results ?? undefined,
      by_class: has(row!.by_class) ? (row!.by_class as { key: string; value: number; connected: number }[]).map((r) => ({ ...r, secondary: pct(r.connected, r.value) })) : undefined,
      unanswered: has(row!.unanswered) ? (row!.unanswered as { key: string; calls: number; not_answered: number; missed: number }[]).map((r) => ({ ...r, not_answered_pct: pct(r.not_answered, r.calls) })) : undefined,
      heat: row!.heat ?? undefined, daily: row!.daily ?? undefined,
      dims: dims ? { by: dimBy, split: dimSplit, rows: dims!.filter((r) => r.sub === null).map((r) => ({ ...r, children: dims!.filter((x) => x.sub !== null && x.key === r.key).map((x) => ({ ...x, key: x.sub! })) })) } : undefined,
      compare: has(row!.compare) ? { by: cmpBy, rows: (row!.compare as (M & { key: string })[]).map(shape) } : undefined,
      effort_rule: { calls: effCalls, connected: effConn }, conv_on: convConnected ? 'connected' : 'all', talk_days: talkDays, recent_days: recentDays,
      call_types: row!.call_types ?? undefined, paid_no_connect: row!.paid_no_connect ?? undefined,
      definitions: {
        // (user, 2026-12-03: "word it properly") one plain sentence per rule
        calls: callBasis
          ? 'Calls = Sales calls made or received in the chosen dates, matched to a lead by the last 10 digits of the number. A number with several leads counts once, as its newest lead.'
          : touch
          ? 'Calls = Sales calls with the lead from the moment it came in until today. It came in at its first touch in the dates, or when it was created if that was earlier and in the dates.'
          : 'Calls = Sales calls with the lead from the moment it was created until today.',
        // (user, 2026-12-03: "connected = converted" read as one thing) two conditions, said plainly
        converted: convConnected
          ? 'Converted = the lead\'s first payment came on or after the day it came in, and a Sales call connected on or before the payment day. Conv % = converted ÷ connected leads.'
          : 'Converted = the lead\'s first payment came on or after the day it came in. Conv % = converted ÷ leads.',
        // the viewer's own rule from the filter pane; there is no standard one (user, 2026-12-03)
        effort: `Enough effort = ${[effCalls === null ? null : `${effCalls} or more calls made`, effConn === null ? null : effConn ? `a connected call of ${effConn >= 60 ? `${effConn / 60} min` : `${effConn} s`} or more` : 'any connected call'].filter(Boolean).join(', or ')}. You set this rule in the filter pane.`,
        connected: 'Connected = a call that Callyzer marks as connected. Never connected = called at least once, but no call connected either way.',
        sales_only: 'Only calls by Callyzer Sales staff count. Callyzer history starts on 16 Oct 2026.',
      },
    };
}

// (2026-12-28, tested on the live data in rolled-back transactions) 16 MB of work_mem for the Calls statements, inside their own
// transaction (SET LOCAL: this connection only, gone at COMMIT). The default 5 MB made every Calls view sort and group on disk: the
// default Call-basis view wrote 814 MB of temp files (508 MB at 16 MB), the Lead-basis views about 220 MB (about 105 MB). Same answers
// at every setting. Not more: the Call-basis view holds up to ~310 MB at 16 MB and the Small instance has 2 GB.
const CALLS_WORK_MEM = '16MB';
calls.get('/calls', (c) => handle(c, ({ sql, f, periods, q }) => sql.begin(async (tx) => { await tx.unsafe(`SET LOCAL work_mem = '${CALLS_WORK_MEM}'`); return runCalls(tx as unknown as Sql, f, periods, q, null); })));

// the leads behind any number of the page (GET /api/calls/leads: page, limit, sort, dir, q = search; cm, cdim, cval = which number)
const CALL_LEAD_COLS = ['lead_name', 'first_name', 'last_name', 'mobile', 'lead_stage', 'class_group', 'lead_source', 'owner_name', 'touch_point',
  'came_in', 'calls', 'conn', 'talk_min', 'first_call', 'last_conn', 'paid', 'first_pay', 'converted'] as const;
const maskLead = (r: Record<string, unknown>, role: Role): Record<string, unknown> => ({ ...r, mobile: maskPhone(r.mobile as string | null, role),
  first_name: maskName(r.first_name as string | null, role), last_name: maskName(r.last_name as string | null, role) });
calls.get('/calls/leads', (c) =>
  handle(c, async ({ sql, f, periods, q, role }) => {
    const page = intParam(q, 'page', 1, 1, 100000); const limit = intParam(q, 'limit', 50, 10, 500);
    // a cold 30-day list runs the page's whole chain (about 20 s on the Micro database): its own, longer time limit
    const rows = (await sql.begin(async (tx) => { await tx`SET LOCAL statement_timeout = '120s'`; await tx.unsafe(`SET LOCAL work_mem = '${CALLS_WORK_MEM}'`); return runCalls(tx as unknown as Sql, f, periods, q, { limit, offset: (page - 1) * limit }); })) as Record<string, unknown>[];
    const total = Number(rows[0]?.total_rows ?? 0);
    return { page, limit, total, rows: rows.map((r) => { const { total_rows: _t, ...rest } = maskLead(r, role); return rest; }), masked: role === 'viewer', columns: CALL_LEAD_COLS };
  }));
calls.get('/calls/leads.csv', (c) => {
  const q = c.req.query(); const f = parseFilters(q); const periods = resolvePeriods(f); const role = c.get('user').role;
  const cap = Number.parseInt(c.env.EXPORT_ROW_CAP ?? '50000', 10) || 50000;
  return csvStream(c, { cols: CALL_LEAD_COLS, cap, pageSize: cap, filename: `call_leads_${periods.current.from}_${periods.current.to}.csv`, mask: (r) => maskLead(r, role),
    fetchPage: async (sql, limit, offset) => (await sql.begin(async (tx) => { await tx`SET LOCAL statement_timeout = '300s'`; await tx.unsafe(`SET LOCAL work_mem = '${CALLS_WORK_MEM}'`); return runCalls(tx as unknown as Sql, f, periods, q, { limit, offset }); })) as Record<string, unknown>[] });
});

/** GET /api/calls/bdms - the BDM picker of the activity check (user, 2026-12-07): every Callyzer "reports to" with Sales staff under
 *  them. Its own small request, so the list is there before the slow activity check answers. */
calls.get('/calls/bdms', (c) =>
  handle(c, async ({ sql }) => ({
    bdms: await sql<{ code: string; name: string; bdes: number }[]>`
      SELECT upper(btrim(m.employee_code)) AS code, max(m.name) AS name, count(DISTINCT e.employee_code)::int AS bdes
      FROM callyzer.employees e JOIN callyzer.employees m ON upper(btrim(m.employee_code)) = upper(btrim(e.reports_to_code))
      WHERE e.department = 'Sales' GROUP BY 1 ORDER BY 2`,
  })),
);

/**
 * GET /api/calls/activity - BDE activity check (2026-11-30, rules agreed with the user): every Salesforce action in the dates that should
 * come with a call (salesforce.bde_events, sql/061), checked against Callyzer: a call to the lead's number BY THE BDE WHO ACTED (Salesforce
 * User.EmployeeNumber = Callyzer employee_code) on the same day (IST), any time BEFORE the action (user, 2026-11-30; a call after it never counts).
 *   needs a dial (an outgoing call):  stage New -> Not Connected; a follow-up task with a DNP-type reason
 *   needs a connected call:           any other stage change (Converted, set by payments, is left out); IC status set to Not Interested,
 *                                     Follow Up, May Buy Later or Ready To Pay; a follow-up task with any other reason
 * Left out: tasks with no reason, IC statuses set by payments (Enrolled ...), actions by people who are not Callyzer Sales staff (counted
 * apart as "not on Callyzer"), leads with no valid phone number. The lead filters of the pane apply; the dates are the action dates.
 */
// the dial / connect rules live in analytics.mv_bde_checks (sql/062)
calls.get('/calls/activity', (c) =>
  handle(c, async ({ sql, f, periods, q }) => {
    const p = periods.current;
    const fromTs = sql`((${p.from}::date)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
    const toTs = sql`((${p.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
    // compare the checks by (user, 2026-11-30): the action (default), the lead's touch point at the time, its source, class or stage
    const ACT_BY: Record<string, Frag> = {
      action: sql`CASE WHEN r.kind = 'stage' THEN 'Stage ' || COALESCE(r.old_value, '?') || ' → ' || COALESCE(r.new_value, '?') WHEN r.kind = 'ic' THEN 'IC status ' || r.new_value ELSE 'Task: ' || r.new_value END`,
      touch_point: sql`r.touch_point`, lead_source: sql`COALESCE(r.lead_source, '(blank)')`, class: sql`COALESCE(r.class_group, '(no class)')`, lead_stage: sql`COALESCE(r.lead_stage, '(blank)')`,
    };
    const actBy = Object.prototype.hasOwnProperty.call(ACT_BY, q.act_by ?? '') ? q.act_by! : 'action';
    // BDM filter (user, 2026-12-07): BDM = the Callyzer "reports to" of the BDE; only that BDM's team counts, in both checks.
    // Actions by people not on Callyzer cannot be placed in a team, so they drop out while a BDM is picked.
    const bdm = (q.bdm ?? '').trim().toUpperCase().slice(0, 40);
    const inTeam = (col: Frag) => (bdm ? sql`upper(btrim(${col})) IN (SELECT upper(btrim(employee_code)) FROM callyzer.employees WHERE department = 'Sales' AND upper(btrim(reports_to_code)) = ${bdm})` : sql`true`);
    // the checks are worked out in the nightly refresh (analytics.mv_bde_checks / mv_bde_call_days, sql/062); this only adds them up
    const [row] = await sql<Record<string, unknown>[]>`
      WITH s AS MATERIALIZED (SELECT upper(btrim(employee_code)) AS code, max(name) AS name FROM callyzer.employees WHERE department = 'Sales' GROUP BY 1),
      ev AS MATERIALIZED (
        SELECT b.*, l.lead_source, l.class_group, l.lead_stage FROM analytics.mv_bde_checks b JOIN analytics.mv_lead_lite l ON l.lead_id = b.lead_id
        WHERE b.at >= ${fromTs} AND b.at < ${toTs} AND ${inTeam(sql`b.code`)} AND ${newLeadWhereDated(sql, f, p)}),
      r AS (SELECT ev.*, CASE WHEN ev.need = 'dial' THEN ev.dialed ELSE ev.connected END AS ok, s.name AS bde
            FROM ev LEFT JOIN s ON s.code = ev.code WHERE ev.linked AND ev.phone_key IS NOT NULL),
      cmpd AS MATERIALIZED (
        -- check 2 = the reverse of check 1 (user, 2026-12-04, sql/076): outgoing calls, counted ONCE per lead, per BDE, per day ("count calls,
        -- but once per lead on any day"). Logged = something logged after a call that day (= after the day's first call).
        SELECT d.code, d.phone_key, d.day, count(*)::int AS n_calls,
               bool_or(d.logged) AS logged, bool_or(d.logged_task) AS logged_task, bool_or(d.logged_stage) AS logged_stage, bool_or(d.logged_ic) AS logged_ic,
               bool_or(d.connected) AS connected, bool_or(d.logged_before) AS logged_before,
               (bool_or(d.logged) AND NOT bool_and(d.logged)) AS later_not_logged   -- logged after an earlier call, nothing after a later one
        FROM analytics.mv_bde_call_log d
        WHERE d.day BETWEEN ${p.from} AND ${p.to} AND ${inTeam(sql`d.code`)}
          AND EXISTS (SELECT 1 FROM analytics.mv_lead_lite l WHERE l.phone_key = d.phone_key AND l.phone_valid AND ${newLeadWhereDated(sql, f, p)})
        GROUP BY d.code, d.phone_key, d.day)
      SELECT
        (SELECT row_to_json(x) FROM (SELECT count(*)::int AS actions, count(*) FILTER (WHERE ok)::int AS ok,
                count(*) FILTER (WHERE need = 'dial')::int AS dial_needed, count(*) FILTER (WHERE need = 'dial' AND ok)::int AS dial_ok,
                count(*) FILTER (WHERE need = 'connect')::int AS connect_needed, count(*) FILTER (WHERE need = 'connect' AND ok)::int AS connect_ok,
                count(*) FILTER (WHERE need = 'connect' AND NOT ok AND dialed)::int AS dialed_not_connected,
                (SELECT count(*) FROM ev WHERE NOT ev.linked)::int AS not_on_callyzer,
                (SELECT count(*) FROM ev WHERE NOT ev.linked AND ev.is_admin)::int AS not_linked_admin,
                (SELECT count(*) FROM ev WHERE NOT ev.linked AND NOT ev.is_admin)::int AS not_linked_staff,
                (SELECT count(*) FROM ev WHERE ev.linked AND ev.phone_key IS NULL)::int AS no_phone,
                count(DISTINCT code)::int AS bdes,
                -- check 2: calls, once per lead per BDE per day (user, 2026-12-04)
                (SELECT row_to_json(y) FROM (SELECT count(*)::int AS calls, COALESCE(sum(n_calls), 0)::int AS all_calls, count(*) FILTER (WHERE logged)::int AS logged,
                        count(*) FILTER (WHERE later_not_logged)::int AS later_not_logged,
                        count(*) FILTER (WHERE NOT logged)::int AS not_logged, count(*) FILTER (WHERE NOT logged AND logged_before)::int AS before_only,
                        count(*) FILTER (WHERE logged_task)::int AS task, count(*) FILTER (WHERE logged_stage)::int AS stage, count(*) FILTER (WHERE logged_ic)::int AS ic,
                        count(*) FILTER (WHERE connected)::int AS conn, count(*) FILTER (WHERE connected AND NOT logged)::int AS conn_not_logged FROM cmpd) y) AS log
                FROM r) x) AS kpis,
        (SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT cmpd.code, max(s.name) AS bde, count(*)::int AS calls, count(*) FILTER (WHERE NOT logged)::int AS not_logged,
                  count(*) FILTER (WHERE connected)::int AS conn, count(*) FILTER (WHERE connected AND NOT logged)::int AS conn_not_logged
           FROM cmpd LEFT JOIN s ON s.code = cmpd.code GROUP BY 1) x) AS logging,
        (SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT kind, need, count(*)::int AS actions, count(*) FILTER (WHERE ok)::int AS ok FROM r GROUP BY 1, 2) x) AS by_kind,
        (SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT ${ACT_BY[actBy]!} AS key, count(*)::int AS actions, count(*) FILTER (WHERE ok)::int AS ok,
                  count(*) FILTER (WHERE need = 'dial')::int AS dial_needed, count(*) FILTER (WHERE need = 'dial' AND NOT ok)::int AS dial_missed,
                  count(*) FILTER (WHERE need = 'connect')::int AS connect_needed, count(*) FILTER (WHERE need = 'connect' AND NOT ok)::int AS connect_missed,
                  count(*) FILTER (WHERE need = 'connect' AND NOT ok AND dialed)::int AS dialed_only
           FROM r GROUP BY 1 ORDER BY actions DESC LIMIT 300) x) AS by_value,
        (SELECT COALESCE(json_agg(x), '[]') FROM (
           SELECT code, max(bde) AS bde, count(*)::int AS actions, count(*) FILTER (WHERE ok)::int AS ok,
                  count(*) FILTER (WHERE need = 'dial')::int AS dial_needed, count(*) FILTER (WHERE need = 'dial' AND NOT ok)::int AS dial_missed,
                  count(*) FILTER (WHERE need = 'connect')::int AS connect_needed, count(*) FILTER (WHERE need = 'connect' AND NOT ok)::int AS connect_missed,
                  count(*) FILTER (WHERE need = 'connect' AND NOT ok AND dialed)::int AS dialed_only
           FROM r GROUP BY 1) x) AS by_bde`;
    const k = row!.kpis as Record<string, number>;
    // missed % of what needed a dial, of what needed a connect (user, 2026-11-30)
    const withPct = <T extends { actions: number; ok: number; dial_needed?: number; dial_missed?: number; connect_needed?: number; connect_missed?: number }>(rows: T[]) => rows.map((x) => ({
      ...x, missing: x.actions - x.ok, ok_pct: pct(x.ok, x.actions), dial_missed_pct: pct(x.dial_missed ?? 0, x.dial_needed ?? 0), connect_missed_pct: pct(x.connect_missed ?? 0, x.connect_needed ?? 0) }));
    return {
      period: p,
      bdm: bdm || null,
      kpis: { ...k, missing: k.actions - k.ok, ok_pct: pct(k.ok, k.actions), dial_ok_pct: pct(k.dial_ok, k.dial_needed), connect_ok_pct: pct(k.connect_ok, k.connect_needed) },
      by_kind: withPct(row!.by_kind as { kind: string; need: string; actions: number; ok: number }[]),
      act_by: actBy,
      by_value: withPct(row!.by_value as { key: string; actions: number; ok: number; dial_needed: number; dial_missed: number; connect_needed: number; connect_missed: number; dialed_only: number }[]),
      by_bde: withPct(row!.by_bde as { code: string; bde: string; actions: number; ok: number }[]).sort((a, b) => b.missing - a.missing),
      logging: (row!.logging as { code: string; bde: string | null; calls: number; not_logged: number; conn: number; conn_not_logged: number }[])
        .map((x) => ({ ...x, logged_pct: pct(x.calls - x.not_logged, x.calls), conn_logged_pct: pct(x.conn - x.conn_not_logged, x.conn) }))
        .sort((a, b) => b.not_logged - a.not_logged),
      rules: {
        window: 'Counts = a call by the same BDE, to the lead, earlier the same day. A call after the action does not count.',
        logging: 'Calls count once per lead, per BDE, per day: four calls to one lead in a day = 1. A call = an outgoing Sales call, connected or not. Incoming calls are not logged, so they are left out. Logged = a task, a stage change or an IC status change by the same BDE on the lead, after a call that day. A log up to 1 minute before the call also counts, since the phone and Salesforce clocks differ slightly.',
        differ: 'The two checks count different things. The first counts actions, and only calls before them. The second counts task days, and any call that day.',
        dial: 'Needs a dial: stage New → Not Connected, or a DNP-type follow-up task.',
        connect: 'Needs a connect: any other stage change (not Converted), IC status Not Interested, Follow Up, May Buy Later or Ready To Pay, or any other follow-up task.',
      },
    };
  }),
);
