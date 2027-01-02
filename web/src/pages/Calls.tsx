import { useEffect, useMemo, useRef, useState } from 'react';
import { DRAFT_PAGES } from '../components/AppShell';
import { ChartCard } from '../components/ChartCard';
import { DataTable, type Col } from '../components/DataTable';
import { KpiTile } from '../components/KpiTile';
import { DailyLines, HBars, HStackBars, Heatmap } from '../charts';
import { CardSearch, Icon, Note, PageHeader, Segmented } from '../components/ui';
import { useApi } from '../lib/api';
import { toggleFocus, useCallFilters, useFocus } from '../lib/callFilters';
import { encodeListValue, useFilters, type ListDim } from '../lib/filters';
import { fmtDateTime, fmtInt, fmtPct } from '../lib/format';
import { DrillDrawer, type Drill } from '../components/DrillDrawer';

/**
 * Lead Call Analytics (2026-11-30): Callyzer calls of Sales staff matched to the leads in the filters (GET /api/calls, one statement per
 * view). Clicking a touch point, medium, campaign, lead source, class or owner sets that filter in the filter pane, so every card and page
 * follows; clicking a day narrows the dates to that day.
 */

type Band = { key: string; value: number; converted?: number; base?: number; secondary?: number | null };
type MRow = {
  key: string; leads: number; called: number; calls: number; connected: number; talk_h: number; effort: number; converted: number; calls_before: number;
  conn_calls: number; first_call_h: number | null; missed: number; out_calls: number; out_conn: number; called_pct: number | null; calls_per_lead: number | null;
  connected_pct: number | null; effort_pct: number | null; conv_pct: number | null; calls_before_avg: number | null; avg_talk_min: number | null;
  not_answered_pct: number | null; children?: MRow[]; conv_base?: number;
  called_out_only?: number; called_in_only?: number; called_both?: number; conn_out_only?: number; conn_in_only?: number; conn_both?: number;
  never_reached?: number; never_out_only?: number; never_in_only?: number; never_both?: number; [k: string]: unknown;
};
type CallsResponse = {
  basis: 'created' | 'touch' | 'call';
  kpis: MRow & { no_phone: number; callers: number };
  reasons: { key: string; value: number; avg_calls: number }[];
  by_calls: Band[]; by_connected: Band[]; first_call: Band[]; attempts: Band[]; talk: (Band & { hours: number })[]; missed: Band[]; results: Band[];
  by_class: (Band & { connected: number; outgoing?: number; incoming?: number; missed?: number })[];
  unanswered: { key: string; never_reached: number; not_answered: number; missed: number }[];
  heat: { dow: number; hour: number; calls: number; connected: number }[];
  daily: { d: string; calls: number; connected: number; conversions: number; leads?: number }[];
  dims: { by: string; split: string | null; rows: MRow[] };
  compare: { by: string; rows: MRow[] };
  definitions: Record<string, string>;
  call_types: { outgoing: number; incoming: number; missed: number };
  paid_no_connect: Band[];
};

/** fixed band orders (the API returns them unordered) */
const ORDER: Record<string, string[]> = {
  by_calls: ['0 calls', '1–2 calls', '3–5 calls', '6–10 calls', '11+ calls'],
  by_connected: ['0 connected', '1 connected', '2–3 connected', '4+ connected'],
  first_call: ['Within 1 h', '1–6 h', '6–24 h', '1–3 days', '3+ days', 'Never called'],
  attempts: ['1st call', '2nd call', '3rd call', '4–5 calls', '6+ calls'],
  talk: ['No calls in those days', 'Called, none connected', 'Under 2 min', '2–10 min', '10–30 min', '30 min +'],
  missed: ['Called back within 1 h', 'Called back in 1–24 h', 'Called back after 24 h', 'Never called back'],
  results: ['Outgoing · connected', 'Outgoing · not connected', 'Incoming', 'Missed'],
  reasons: ['Never called', 'Called, not enough effort', 'Enough effort, never connected', 'Enough effort, connected'],
  pnc: ['Connected before these dates', 'Called in the last 3 days, never connected', 'Called in the last 7 days, never connected', 'Called in the last 14 days, never connected', 'Called in the last 30 days, never connected', 'No call in the 3 days before paying', 'No call in the 7 days before paying', 'No call in the 14 days before paying', 'No call in the 30 days before paying', 'Called only after paying', 'Never called'],
};
const ordered = <T extends { key: string }>(name: string, rows: T[] | undefined): T[] => {
  const o = ORDER[name] ?? []; return [...(rows ?? [])].sort((a, b) => (o.indexOf(a.key) + 1 || 99) - (o.indexOf(b.key) + 1 || 99));
};
const REASON_TONE: Record<string, string> = { 'Never called': 'bg-red-500', 'Called, not enough effort': 'bg-orange-500', 'Enough effort, never connected': 'bg-amber-400', 'Enough effort, connected': 'bg-emerald-500' };
const REASON_NOTE: Record<string, string> = {
  'Never called': 'no Sales call since the lead came in',
  'Called, not enough effort': 'calling stopped before the effort rule was met',
  'Enough effort, never connected': 'enough tries · the lead did not pick up',
  'Enough effort, connected': 'the lead was reached · no payment yet',
};

const pctR = (v: unknown) => (v == null ? '–' : fmtPct(v as number, 0));
const pct1 = (v: unknown) => (v == null ? '–' : fmtPct(v as number));
const num1 = (v: unknown) => (v == null ? '–' : String(v));
/** small rates need two decimals (0.58 % shown as 0.6 % looked like 252 of 42,091 instead of 246) */
/** conversion rates come with just enough decimals that base × rate gives back the count (the API's pctFit): show them all */
const decs = (v: number) => Math.min(4, Math.max(1, (String(v).split('.')[1] ?? '').length));
const pct2 = (v: unknown) => (v == null ? '–' : fmtPct(v as number, decs(v as number)));
const pct2n = (v: number) => fmtPct(v, decs(v));
const NEVER_DEF = 'Never connected = called, but not one call connected, either way. Each lead once.';
const pill = (v: unknown) => { if (v == null) return '–'; const n = v as number; return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${n >= 50 ? 'bg-emerald-100 text-emerald-800' : n >= 30 ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-800'}`}>{fmtPct(n, 0)}</span>; };
/** every measure: label, how it shows, what it means, which way is better (the Compare table lists them all) */
// title = the column's note: one plain line, shown on hover (user, 2026-12-03)
const METRICS: { key: keyof MRow; header: string; render?: (v: unknown) => React.ReactNode; title: string; higherBetter: boolean }[] = [
  { key: 'leads', header: 'Leads', title: 'Leads in the filters. Each lead once.', higherBetter: true },
  { key: 'called_pct', header: 'Called %', render: pctR, title: 'Share of leads with at least one Sales call.', higherBetter: true },
  { key: 'calls', header: 'Calls', title: 'Sales calls with these leads, both ways.', higherBetter: true },
  { key: 'calls_per_lead', header: 'Calls per called lead', render: num1, title: 'Calls ÷ leads called.', higherBetter: true },
  { key: 'connected_pct', header: 'Connected %', render: pctR, title: 'Leads with a connected call ÷ leads called.', higherBetter: true },
  { key: 'talk_h', header: 'Talk time (h)', title: 'Connected time, added up. Converted leads: up to the payment day.', higherBetter: true },
  { key: 'avg_talk_min', header: 'Avg talk (min)', render: num1, title: 'Talk time ÷ connected calls.', higherBetter: true },
  { key: 'effort_pct', header: 'Enough effort %', render: pill, title: 'Share of leads that meet the Enough effort rule (filter pane).', higherBetter: true },
  { key: 'converted', header: 'Converted', title: 'Paid on or after the day the lead came in, with a connected call.', higherBetter: true },
  { key: 'conv_pct', header: 'Conv % of connected', render: pct2, title: 'Converted ÷ connected leads.', higherBetter: true },
  { key: 'calls_before_avg', header: 'Avg connected calls, 10 days before paying', render: num1, title: 'Connected calls on the payment day and the 10 days before it ÷ converted leads. Any date.', higherBetter: false },
  { key: 'first_call_h', header: 'Hours to first call', render: num1, title: 'Median wait from coming in to the first Sales call.', higherBetter: false },
  { key: 'missed', header: 'Missed calls', title: 'Calls from leads nobody picked up.', higherBetter: false },
  { key: 'not_answered_pct', header: 'Not answered %', render: pctR, title: 'Outgoing calls that did not connect.', higherBetter: false },
];
// Compare leaves out the missed and not-answered measures (user, 2026-12-03)
const CMP_METRICS = METRICS.filter((m) => m.key !== 'missed' && m.key !== 'not_answered_pct');
const nameCol = (header = '', tip?: string): Col<MRow> => ({ key: 'key', header, tip, render: (v) => <span className="block min-w-[8rem] max-w-[16rem] whitespace-normal leading-snug">{String(v)}</span> });
const colsFor = (keys: (keyof MRow)[], first = '', firstTip?: string): Col<MRow>[] => [
  nameCol(first, firstTip), ...keys.map((k, i) => { const m = METRICS.find((x) => x.key === k)!; return { key: k, header: m.header, bar: i === 0, render: m.render, tip: m.title } as Col<MRow>; }),
];
const UNANS_COLS: Col<CallsResponse['unanswered'][number]>[] = [
  { key: 'key', header: 'Touch point', tip: 'The lead\'s last touch before its last Sales call.' },
  { key: 'not_answered', header: 'Leads not answered, never connected', bar: true, tip: 'Leads with an outgoing call not picked up, and not one connected call in these dates. Each lead once.' },
  { key: 'missed', header: 'Leads missed, never called back', tip: 'Leads who called, nobody picked up, and no Sales call back after it. Each lead once.' },
];
const SPLIT_DIMS = ['touch_point', 'medium', 'campaign', 'lead_source', 'class'] as const;
type SplitDim = (typeof SPLIT_DIMS)[number];
const DIM_LABEL: Record<string, string> = {
  touch_point: 'Touch point', medium: 'Medium', campaign: 'Campaign', lead_source: 'Lead source', class: 'Class', owner: 'Lead owner',
  month: 'Month', week: 'Week', date: 'Date',
};
/** card dims -> the filter-pane list they set when clicked */
const FILTER_OF: Record<string, ListDim | undefined> = { touch_point: 'touch_point', medium: 'medium', campaign: 'campaign', lead_source: 'lead_source', class: 'class_group', owner: 'owner' };
const d0Classes = (d: CallsResponse | undefined) => (d?.by_class ?? []).map((r) => r.key);
const lists0 = (l: unknown) => l as Partial<Record<ListDim, string[]>>;
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** "2026-12-01" -> "12-01 Tue" (the chart draws the weekday under the date) (the date is a calendar day, so read it in UTC) */
const dowLabel = (iso: string) => `${iso.slice(5, 10)} ${DOW[(new Date(`${iso.slice(0, 10)}T00:00:00Z`).getUTCDay() + 6) % 7]}`;
const HOURS = ['9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20'];

// ---- BDE activity check (2026-11-30): Salesforce actions that need a call, checked against Callyzer (GET /api/calls/activity)
// both tables: of the actions that needed a dial, how many had none; of those that needed a connected call, how many had none (user, 2026-11-30)
type Split = { actions: number; ok: number; missing: number; ok_pct: number | null; dial_needed: number; dial_missed: number; dial_missed_pct: number | null; connect_needed: number; connect_missed: number; connect_missed_pct: number | null; dialed_only: number };
type ActRow = Split & { key: string };
type BdeRow = Split & { code: string; bde: string };
type ActivityResponse = {
  bdm: string | null;
  kpis: { actions: number; ok: number; missing: number; ok_pct: number | null; dial_needed: number; dial_ok: number; dial_ok_pct: number | null; connect_needed: number; connect_ok: number;
    connect_ok_pct: number | null; dialed_not_connected: number; not_on_callyzer: number; not_linked_admin: number; not_linked_staff: number; no_phone: number; bdes: number;
    log: { calls: number; all_calls: number; later_not_logged: number; logged: number; not_logged: number; before_only: number; task: number; stage: number; ic: number; conn: number; conn_not_logged: number } };
  act_by: string; by_value: ActRow[]; by_bde: BdeRow[]; logging: LogRow[]; rules: { window: string; dial: string; connect: string; logging: string; differ: string };
};
type LogRow = { code: string; bde: string | null; calls: number; not_logged: number; logged_pct: number | null; conn: number; conn_not_logged: number; conn_logged_pct: number | null; conn_nl_pct?: number | null };
const LOG_COLS: Col<LogRow>[] = [
  { key: 'bde', header: 'BDE', render: (v, r) => <span className="block min-w-[9rem] max-w-[14rem] whitespace-normal leading-snug">{String(v ?? r.code)}</span> },
  { key: 'code', header: 'Employee id' },
  // check 2 is the reverse of check 1, counted in calls (user, 2026-12-04)
  { key: 'calls', header: 'Calls', bar: true, tip: 'Outgoing calls by this BDE, connected or not. Each lead once per day.' },
  // calls, then the connected calls with nothing logged: the all-calls gap was dropped (user, 2026-12-04)
  { key: 'conn', header: 'Connected calls', tip: 'Calls that connected.' },
  { key: 'conn_not_logged', header: 'Connected, nothing logged', tip: 'The BDE spoke to the lead, but logged nothing on it later that day.' },
  { key: 'conn_nl_pct', header: 'Connected, nothing logged %', render: (v) => missPill(v), tip: 'Connected calls with nothing logged ÷ connected calls.' },
];
const KIND_LABEL: Record<string, string> = { stage: 'Lead stage', ic: 'IC status', task: 'Follow-up task' };
const missPill = (v: unknown) => { if (v == null) return '–'; const n = v as number; return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${n <= 10 ? 'bg-emerald-100 text-emerald-800' : n <= 30 ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-800'}`}>{fmtPct(n, 0)}</span>; };
// issues only (user, 2026-12-03): the count, then its share of the actions that needed it; the Needed columns were dropped
const SPLIT_COLS = [
  { key: 'actions', header: 'Actions', bar: true, tip: 'Salesforce actions that should come with a call.' },
  { key: 'dial_missed', header: 'No dial before', tip: 'Needed an outgoing call. None earlier that day.' },
  { key: 'dial_missed_pct', header: 'No dial %', render: missPill, tip: 'No dial before ÷ actions that needed a dial.' },
  { key: 'connect_missed', header: 'No connect before', tip: 'Needed a connected call. None earlier that day.' },
  { key: 'connect_missed_pct', header: 'No connect %', render: missPill, tip: 'No connect before ÷ actions that needed a connect.' },
  { key: 'dialed_only', header: 'Of these, dialed', tip: 'No connect before, but the BDE did dial the lead earlier that day.' },
];
const ACT_BY_LABEL: Record<string, string> = { action: 'Action', touch_point: 'Touch point', lead_source: 'Lead source', class: 'Class', lead_stage: 'Lead stage now' };
const actCols = (by: string): Col<ActRow>[] => [
  { key: 'key', header: ACT_BY_LABEL[by] ?? 'Action', render: (v) => <span className="block min-w-[10rem] max-w-[20rem] whitespace-normal leading-snug">{String(v ?? '')}</span> },
  ...(SPLIT_COLS as Col<ActRow>[]),
];
const BDE_COLS: Col<BdeRow>[] = [
  { key: 'bde', header: 'BDE', tip: 'Callyzer name of the Sales staff member.', render: (v) => <span className="block min-w-[9rem] max-w-[14rem] whitespace-normal leading-snug">{String(v ?? '')}</span> },
  { key: 'code', header: 'Employee id', tip: 'Callyzer employee code = Salesforce Employee Number.' }, ...(SPLIT_COLS as Col<BdeRow>[]),
];

// ---- Compare periods (user, 2026-11-30: as in the DM Leads Console compare tab)
type CmpKind = 'day' | 'month' | 'year' | 'range';
const CMP_KINDS: Record<CmpKind, string> = { day: 'Single day', month: 'Month', year: 'Year', range: 'Custom range' };
const todayIso = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const shiftIso = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** the default pair: last month against this month, yesterday against the day before, and so on */
function defaultPeriods(k: CmpKind): [string, string] {
  const t = todayIso();
  if (k === 'day') return [shiftIso(t, -2), shiftIso(t, -1)];
  if (k === 'month') { const y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)); return [m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`, t.slice(0, 7)]; }
  if (k === 'year') { const y = Number(t.slice(0, 4)); return [String(y - 1), String(y)]; }
  const e = shiftIso(t, -1); return [`${shiftIso(e, -13)}..${shiftIso(e, -7)}`, `${shiftIso(e, -6)}..${e}`];
}
/** a period's dates (never past today) and its label */
function periodRange(k: CmpKind, v: string): { from: string; to: string; label: string } | null {
  const t = todayIso(); const cap = (x: string) => (x > t ? t : x);
  if (k === 'day') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? { from: v, to: v, label: dayLabel(v) } : null;
  if (k === 'month') {
    if (!/^\d{4}-\d{2}$/.test(v)) return null;
    const y = Number(v.slice(0, 4)), m = Number(v.slice(5, 7));
    return { from: `${v}-01`, to: cap(new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)), label: new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }) };
  }
  if (k === 'year') return /^\d{4}$/.test(v) ? { from: `${v}-01-01`, to: cap(`${v}-12-31`), label: v } : null;
  const [a, b] = v.split('..'); if (!a || !b || a > b) return null;
  return { from: a, to: cap(b), label: `${dayLabel(a)} – ${dayLabel(b)}` };
}
/** the card controls' look (as the Rows-by drop-down beside the title): 28 px, 12 px text; First blue, Second orange */
const CMP_INPUT = 'input h-7 py-0 text-xs font-[inherit] [color-scheme:light] dark:[color-scheme:dark]';
function CmpCell({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="flex items-center gap-1.5 text-xs text-ink-2">{label}{children}</label>;
}
function PeriodPick({ label, tone, kind, value, onChange }: { label: string; tone: 'a' | 'b'; kind: CmpKind; value: string; onChange: (v: string) => void }) {
  const cls = `${CMP_INPUT} ${tone === 'a' ? '!border-sky-400' : '!border-orange-400'}`;
  const [a, b] = value.split('..');
  const y = Number(todayIso().slice(0, 4));
  return (
    <CmpCell label={label}>
      {kind === 'day' && <input type="date" className={cls} value={value} onChange={(e) => onChange(e.target.value)} />}
      {kind === 'month' && <input type="month" className={cls} value={value} onChange={(e) => onChange(e.target.value)} />}
      {kind === 'year' && <select className={cls} value={value} onChange={(e) => onChange(e.target.value)}>{[y - 1, y, y + 1].map((v) => <option key={v} value={String(v)}>{v}</option>)}</select>}
      {kind === 'range' && <span className="flex items-center gap-1">
        <input type="date" className={cls} value={a ?? ''} onChange={(e) => onChange(`${e.target.value}..${b ?? ''}`)} />
        <span className="text-ink-3">→</span>
        <input type="date" className={cls} value={b ?? ''} onChange={(e) => onChange(`${a ?? ''}..${e.target.value}`)} />
      </span>}
    </CmpCell>
  );
}
const cmpVal = (m: (typeof METRICS)[number], v: unknown) => (v == null ? '–' : m.render && m.key !== 'effort_pct' ? m.render(v) : m.key === 'effort_pct' ? pctR(v) : typeof v === 'number' ? (Number.isInteger(v) ? fmtInt(v) : v.toLocaleString('en-IN', { maximumFractionDigits: 1 })) : String(v));
/** a Second-period cell coloured by its change against the First: green = better for that measure, red = worse; the change in small type */
function ChgCell({ m, a, b }: { m: (typeof METRICS)[number]; a: unknown; b: unknown }) {
  const n = typeof a === 'number' && typeof b === 'number' && a ? Math.round(((b - a) / a) * 100) : null;
  const good = n == null ? null : m.higherBetter ? n > 0 : n < 0;
  const tone = n == null || n === 0 ? 'cmp-b' : good ? 'bg-emerald-500/15' : 'bg-red-500/15';
  return (
    <td className={`td !py-1 text-xs text-right ${tone}`} title={n == null ? 'no figure to compare with' : `${n > 0 ? '+' : ''}${n}% against the first period`}>
      {cmpVal(m, b)}{n != null && <span className={`ml-1 text-[10px] ${n === 0 ? 'text-ink-3' : good ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{n > 0 ? '+' : ''}{n}%</span>}
    </td>
  );
}

// ---- Compare sample figures (user, 2026-11-30): on the PREVIEW only, while the real month queries time out cold. Built from the page's
// own rows (the same values), scaled per value so the two periods differ. Never on the live site (DRAFT_PAGES = preview / localhost).
const SAMPLE_COUNTS = ['leads', 'called', 'calls', 'connected', 'talk_h', 'effort', 'converted', 'calls_before', 'missed', 'conn_calls', 'conn_conv', 'out_calls', 'out_conn', 'conv_base'];
const SAMPLE_RATES = ['called_pct', 'connected_pct', 'effort_pct', 'conv_pct', 'not_answered_pct', 'calls_per_lead', 'calls_before_avg', 'avg_talk_min', 'first_call_h'];
const wobble = (key: string, seed: number) => { let h = seed; for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 9973; return 0.75 + (h % 50) / 100; };
function sampleOf(d: CallsResponse, seed: number): CallsResponse {
  const scale = (r: MRow, f: number): MRow => {
    const o: MRow = { ...r };
    for (const k of SAMPLE_COUNTS) if (typeof o[k] === 'number') o[k] = k === 'talk_h' ? Math.round((o[k] as number) * f * 10) / 10 : Math.round((o[k] as number) * f);
    for (const k of SAMPLE_RATES) if (typeof o[k] === 'number') { const v = Math.round((o[k] as number) * (0.9 + (f - 0.75) / 2.5) * 10) / 10; o[k] = k.endsWith('_pct') ? Math.min(100, v) : v; }
    return o;
  };
  return { ...d, kpis: scale(d.kpis as unknown as MRow, seed === 1 ? 0.8 : 1) as unknown as CallsResponse['kpis'],
    compare: { ...d.compare, rows: d.compare.rows.map((r) => scale(r, wobble(r.key, seed))) } };
}

// ---- the leads behind any number of the page (user, 2026-11-30): click a tile, a split, a bar, a row or a cell
type LeadRow = Record<string, unknown>;
const yesNo = (v: unknown) => (v ? 'Yes' : 'No');
// the lead list's columns; First call depends on the date basis, so its hover text does too (user, 2026-12-01)
const callLeadCols = (isCall: boolean): Col<LeadRow>[] => [
  { key: 'lead_name', header: 'Lead ID' },
  { key: 'first_name', header: 'Name', render: (v, r) => `${v ?? ''} ${r.last_name ?? ''}`.trim() || '–' },
  { key: 'mobile', header: 'Phone' },
  { key: 'lead_stage', header: 'Stage' }, { key: 'class_group', header: 'Class' }, { key: 'lead_source', header: 'Source' },
  { key: 'touch_point', header: 'Credited touch', tip: 'The last touch before the lead\'s last Sales call, any date.' }, { key: 'owner_name', header: 'Owner' },
  { key: 'came_in', header: 'Came in', render: (v) => fmtDateTime(v as string) },
  { key: 'calls', header: 'Calls', align: 'right' }, { key: 'conn', header: 'Connected calls', align: 'right' }, { key: 'talk_min', header: 'Talk (min)', align: 'right' },
  { key: 'first_call', header: 'First call', render: (v) => fmtDateTime(v as string),
    tip: isCall ? 'First call = the first Sales call inside the dates.' : 'First call = the first Sales call since the lead came in.' },
  { key: 'last_conn', header: 'Last connected call', render: (v) => fmtDateTime(v as string),
    tip: 'Last connected call = the latest Sales call that got through, any date. Callyzer history starts 16 Oct 2026.' },
  { key: 'converted', header: 'Converted', render: yesNo }, { key: 'paid', header: 'Paid', render: yesNo }, { key: 'first_pay', header: 'First payment' },
];
const CALL_LEAD_SORTS: [string, string][] = [['calls', 'Calls'], ['conn', 'Connected calls'], ['talk_min', 'Talk'], ['first_call', 'First call'], ['last_conn', 'Last connected call'], ['came_in', 'Came in'], ['first_pay', 'First payment'], ['lead_name', 'Lead ID'], ['owner_name', 'Owner']];

export default function Calls() {
  const cf = useCallFilters();
  const { f, params, toggleValue, set } = useFilters();
  const isCall = cf.basis === 'call';

  const [bandBy, setBandBy] = useState<'calls' | 'connected'>('calls');
  const [srcBy, setSrcBy] = useState<SplitDim>('touch_point');
  const [srcSplit, setSrcSplit] = useState<SplitDim | 'none'>('none');
  const split = srcSplit === srcBy ? 'none' : srcSplit;
  const [cmpBy, setCmpBy] = useState<string>('touch_point');
  const [cmpKeys, setCmpKeys] = useState<(keyof MRow)[]>(['leads', 'called_pct', 'connected_pct', 'talk_h', 'effort_pct', 'converted', 'conv_pct']);
  // Compare (user, 2026-11-30, like the DM Leads Console): two periods of one kind, First (blue) and Second (orange), side by side
  const [cmpKind, setCmpKind] = useState<CmpKind>('month');
  const [cmpA, setCmpA] = useState<string>(() => defaultPeriods('month')[0]);
  const [cmpB, setCmpB] = useState<string>(() => defaultPeriods('month')[1]);
  // Talk time card (user, 2026-12-03): converted leads only, the last 3 to 14 days before paying, any date
  const [talkDays, setTalkDays] = useState<'3' | '7' | '10' | '14'>('14');
  const [cmpSearch, setCmpSearch] = useState('');
  // Compare's own class (user, 2026-12-07): '' = the page's class filter; a class here replaces it for the two periods only
  const [cmpClass, setCmpClass] = useState('');

  // bar / row picks narrow the whole page; the tiles then open the narrowed lists (user, 2026-12-01)
  const focus = useFocus();
  const pickBar = (label: string, dim: string, value: string) => toggleFocus({ dim, value, label });
  const callParams = {
    focus: focus.length ? JSON.stringify(focus.map((x) => [x.dim, x.value])) : '',
    ...params, cbasis: cf.basis, called: cf.called, ctype: cf.callType, conv_on: 'connected', talk_days: talkDays,
    eff_calls: cf.effCalls, eff_conn: cf.effConn === 'any' ? '0' : cf.effConn,
    dim_by: srcBy, dim_split: split === 'none' ? '' : split, cmp_by: cmpBy,
  };
  // (2026-12-02) the page's own numbers in one request (split into halves, the first screen came only ~2 s sooner: the shared base is ~11 s
  // of each). Compare and the BDE activity check start only once the page is scrolled near them (400 px ahead), and Compare asks only
  // for its own rows (part=compare, ~10 s per period instead of ~15 s).
  const q = useApi<CallsResponse>('/calls', callParams);
  const restRef = useRef<HTMLDivElement>(null);
  const [restNear, setRestNear] = useState(false);
  useEffect(() => {
    const el = restRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setRestNear(true); return; }
    const io = new IntersectionObserver(([e]) => { if (e && (e.isIntersecting || e.boundingClientRect.top < 0)) setRestNear(true); }, { rootMargin: '400px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  // the lower part of the page (the Compare card, the BDE activity check) starts only once the page's own numbers are in (user, 2026-12-01):
  // the three heavy Calls calculations at once shared the database's two cores and kept the tiles at 0 for longer.
  // Done = answered or failed, nothing in flight (a filter change waits again).
  const topDone = q.isFetched && !q.isFetching;
  const [drill, setDrill] = useState<Drill | null>(null);
  const openLeads = (title: string, cm: string, cdim = '', cval = '', more: Record<string, string> = {}) => setDrill({
    metric: 'leads', title, subtitle: 'the leads behind this number: same dates, filters and rules as the page',
    path: '/calls/leads', csvPath: '/calls/leads.csv', columns: callLeadCols(isCall), sortOptions: CALL_LEAD_SORTS, defaultSort: 'calls',
    extra: { ...callParams, cm, cdim, cval, ...more } });
  // the activity check reads the dates and lead filters only (not the call basis)
  const [actBy, setActBy] = useState('action');
  // BDM (user, 2026-12-07): the BDE's "reports to" in Callyzer; narrows both checks to that BDM's team
  const [bdm, setBdm] = useState('');
  const qa = useApi<ActivityResponse>('/calls/activity', { ...params, act_by: actBy, ...(bdm ? { bdm } : {}) }, { enabled: topDone && restNear });
  const qBdm = useApi<{ bdms: { code: string; name: string; bdes: number }[] }>('/calls/bdms', {});
  const bdmList = qBdm.data?.data.bdms ?? [];
  const ad = qa.data?.data;
  const [bdeSearch, setBdeSearch] = useState('');
  const [bdeAll, setBdeAll] = useState(false);
  // issues only (user, 2026-12-03): rows with at least one action missing its call
  const bdeRows = useMemo(() => { const s = bdeSearch.trim().toLowerCase(); return (ad?.by_bde ?? []).filter((r) => r.missing > 0 && (!s || `${r.bde} ${r.code}`.toLowerCase().includes(s))); }, [ad, bdeSearch]);
  const actRows = useMemo(() => [...(ad?.by_value ?? [])].filter((r) => r.missing > 0).sort((a, b) => b.missing - a.missing), [ad]);
  const [actAll, setActAll] = useState(false);
  const [logSearch, setLogSearch] = useState('');
  const lg = ad?.kpis.log;   // check 2 totals (sql/076)
  const logRows = useMemo(() => { const s = logSearch.trim().toLowerCase(); return (ad?.logging ?? []).filter((r) => !s || `${r.bde ?? ''} ${r.code}`.toLowerCase().includes(s)).map((r) => ({ ...r, conn_nl_pct: r.conn ? (100 * r.conn_not_logged) / r.conn : null })).sort((a, b) => b.conn_not_logged - a.conn_not_logged); }, [ad, logSearch]);
  const d = q.data?.data;
  // the two Compare periods: their own dates, every other filter as on the page
  const ra = periodRange(cmpKind, cmpA), rb = periodRange(cmpKind, cmpB);
  const cmpParams = cmpClass ? { ...callParams, class_group: encodeListValue(cmpClass) } : callParams;
  const qA = useApi<CallsResponse>('/calls', { ...cmpParams, from: ra?.from ?? f.from, to: ra?.to ?? f.to, preset: 'custom', part: 'compare' }, { enabled: !!ra && topDone && restNear });
  const qB = useApi<CallsResponse>('/calls', { ...cmpParams, from: rb?.from ?? f.from, to: rb?.to ?? f.to, preset: 'custom', part: 'compare' }, { enabled: !!rb && topDone && restNear });
  const cmpClasses = useMemo(() => [...new Set([...(d0Classes(q.data?.data)), ...(lists0(f.lists).class_group ?? [])])].filter((x) => x !== '(no class)').sort(), [q.data, f.lists]);
  const setKind = (k: CmpKind) => { const [a, b] = defaultPeriods(k); setCmpKind(k); setCmpA(a); setCmpB(b); };

  const k = d?.kpis;
  const lists = f.lists as Partial<Record<ListDim, string[]>>;
  const picked = (dim: string, key: string) => { const fd = FILTER_OF[dim]; return !!fd && (lists[fd] ?? []).includes(key); };
  const pick = (dim: string, key: string) => { const fd = FILTER_OF[dim]; if (fd && key !== '(no touch)' && key !== '(no class)') toggleValue(fd, key); };
  // the tooltip shows the converted COUNT next to the rate, so the two always agree (user, 2026-11-30: 0.11% of 42,091 read as 46, the count was 45)
  const bars = (rows: Band[]) => rows.map((r) => ({ key: r.key, value: r.value, secondary: r.secondary ?? undefined,
    extra: r.converted !== undefined ? { Converted: `${fmtInt(r.converted)} of ${fmtInt(r.base ?? r.value)} ${r.base !== undefined && r.base !== r.value ? 'connected leads' : 'leads'}` } : undefined }));
  const share = (v: number | undefined) => (k?.leads ? ((v ?? 0) / k.leads) * 100 : null);

  // Calls and conversion: rows by one field, split by a second
  const SRC_KEYS: (keyof MRow)[] = ['leads', 'called_pct', 'calls_per_lead', 'connected_pct', 'effort_pct', 'converted', 'conv_pct', 'calls_before_avg'];  const srcRows = d?.dims?.rows ?? [];

  // Compare (user, 2026-11-30): rows by one field, the chosen measures for the First period (blue), the Second (orange), and the change
  const [cmpSlow, setCmpSlow] = useState(false);
  useEffect(() => { setCmpSlow(false); const t = setTimeout(() => setCmpSlow(true), 15000); return () => clearTimeout(t); }, [ra?.from, ra?.to, rb?.from, rb?.to, cmpBy]);
  const cmpSample = DRAFT_PAGES && !!d && (!!qA.error || !!qB.error || ((!qA.data || !qB.data) && cmpSlow));
  const cA = cmpSample && d ? sampleOf(d, 1) : qA.data?.data, cB = cmpSample && d ? sampleOf(d, 2) : qB.data?.data;
  const cmpMetrics = CMP_METRICS.filter((m) => cmpKeys.includes(m.key));
  const cmpRows = useMemo(() => {
    const srch = cmpSearch.trim().toLowerCase();
    const by = new Map<string, { key: string; a?: MRow; b?: MRow }>();
    for (const r of cA?.compare.rows ?? []) by.set(r.key, { key: r.key, a: r });
    for (const r of cB?.compare.rows ?? []) { const x = by.get(r.key) ?? { key: r.key }; x.b = r; by.set(r.key, x); }
    const m0 = cmpKeys[0]!; const v = (x: { a?: MRow; b?: MRow }) => Number(x.a?.[m0] ?? 0) + Number(x.b?.[m0] ?? 0);
    return [...by.values()].filter((x) => !srch || x.key.toLowerCase().includes(srch)).sort((x, y) => v(y) - v(x));
  }, [cA, cB, cmpSearch, cmpKeys]);
  // the download: one flat row per value, both periods
  const cmpCsv = useMemo(() => cmpRows.map((x) => {
    const o: Record<string, unknown> = { [DIM_LABEL[cmpBy] ?? 'Value']: x.key };
    for (const m of cmpMetrics) { o[`${m.header} · ${ra?.label ?? 'First'}`] = x.a?.[m.key] ?? null; o[`${m.header} · ${rb?.label ?? 'Second'}`] = x.b?.[m.key] ?? null; }
    return o;
  }), [cmpRows, cmpMetrics, cmpBy, ra?.label, rb?.label]);
  const cmpCsvCols = useMemo(() => Object.keys(cmpCsv[0] ?? {}).map((k) => ({ key: k, header: k })) as Col<Record<string, unknown>>[], [cmpCsv]);
  const toggleMetric = (m: keyof MRow) => setCmpKeys((ks) => (ks.includes(m) ? (ks.length > 1 ? ks.filter((x) => x !== m) : ks) : CMP_METRICS.map((x) => x.key).filter((x) => ks.includes(x) || x === m)));

  const heat = useMemo(() => new Map((d?.heat ?? []).map((h) => [`${DOW[h.dow - 1]}|${h.hour}`, h])), [d]);
  const heatGet = (r: string, c: string) => { const h = heat.get(`${r}|${c}`); return h && h.calls >= 20 ? Math.round((h.connected / h.calls) * 100) : null; };
  const common = { loading: q.isLoading, error: q.error, onRetry: q.refetch };
  const commonRest = common;
  const byText = 'calls by any Sales staff';
  const bands = ordered(bandBy === 'calls' ? 'by_calls' : 'by_connected', bandBy === 'calls' ? d?.by_calls : d?.by_connected);
  const attempts = ordered('attempts', d?.attempts);
  const attemptsTotal = attempts.reduce((s, r) => s + r.value, 0);
  const talk = ordered('talk', d?.talk);
  const talkHours = talk.reduce((s, r) => s + (r.hours ?? 0), 0);
  const missed = ordered('missed', d?.missed);
  const ct = d?.call_types;
  // #3 #4 splits: each lead once (out only / in only / both); calls by type
  const callSplit = ct ? [{ label: 'Outgoing', value: fmtInt(ct.outgoing), onClick: () => openLeads('Leads with an outgoing call', 'outgoing') }, { label: 'Incoming', value: fmtInt(ct.incoming), onClick: () => openLeads('Leads who called in and were answered', 'incoming') }, { label: 'Missed', value: fmtInt(ct.missed), title: 'missed, rejected or blocked calls from leads', onClick: () => openLeads('Leads with a missed call', 'missed') }] : undefined;
  // the same three words on every lead split (user, 2026-11-30): Outgoing only / Incoming only / Both ways
  const calledSplit = k ? [{ label: 'Outgoing only', onClick: () => openLeads('Leads called · outgoing only', 'called_out_only'), value: fmtInt(k.called_out_only ?? 0), title: 'Sales called the lead; the lead never called Sales' }, { label: 'Incoming only', onClick: () => openLeads('Leads called · incoming only', 'called_in_only'), value: fmtInt(k.called_in_only ?? 0), title: 'the lead called Sales; Sales never called the lead' }, { label: 'Both ways', onClick: () => openLeads('Leads called · both ways', 'called_both'), value: fmtInt(k.called_both ?? 0), title: 'Sales called the lead AND the lead called Sales; each lead counted once' }] : undefined;
  const connSplit = k ? [{ label: 'Outgoing only', onClick: () => openLeads('Leads connected · outgoing only', 'conn_out_only'), value: fmtInt(k.conn_out_only ?? 0), title: 'connected only on calls Sales made' }, { label: 'Incoming only', onClick: () => openLeads('Leads connected · incoming only', 'conn_in_only'), value: fmtInt(k.conn_in_only ?? 0), title: 'connected only on calls the lead made' }, { label: 'Both ways', onClick: () => openLeads('Leads connected · both ways', 'conn_both'), value: fmtInt(k.conn_both ?? 0), title: 'connected on a Sales call AND on a call from the lead' }] : undefined;
  const neverSplit = k ? [{ label: 'Outgoing only', onClick: () => openLeads('Never connected · outgoing only', 'never_out_only'), value: fmtInt(k.never_out_only ?? 0), title: 'Sales called; no call connected, and the lead never called' }, { label: 'Incoming only', onClick: () => openLeads('Never connected · incoming only', 'never_in_only'), value: fmtInt(k.never_in_only ?? 0), title: 'the lead called; no call connected, and Sales never called' }, { label: 'Both ways', onClick: () => openLeads('Never connected · both ways', 'never_both'), value: fmtInt(k.never_both ?? 0), title: 'Sales called and the lead called, but no call either way connected' }] : undefined;
  const convDef = 'Converted = paid after coming in, with a connected call. Conv % = converted ÷ connected leads.';
  // Missed tile (user, 2026-12-03): the big number = missed calls nobody called back; below, how many were called back out of all missed
  const missedAll = k?.missed ?? 0, missedNoCb = (k?.missed_nocb as number | undefined) ?? 0;
  const neverTile = (tone: string) => <KpiTile tone={tone} icon={<Icon.Users />} def={NEVER_DEF} onClick={() => openLeads('Never connected', 'never_reached')} title="Never connected" value={fmtInt(k?.never_reached ?? 0)} sub="leads called, not one call connected" split={neverSplit} />;
  const missedTile = <KpiTile tone="tone-red" icon={<Icon.Spark />} def="Missed calls = a lead called and nobody picked up (rejected and blocked count too). Not called back = no Sales call to the lead after it." onClick={() => openLeads('Leads with a missed call nobody called back', 'missed_nocb')} title="Missed calls, not called back" value={fmtInt(missedNoCb)} sub={`${fmtInt(missedAll - missedNoCb)} of ${fmtInt(missedAll)} missed calls were called back`} />;

  return (
    <div className="space-y-4">
      <PageHeader title="Lead Call Analytics" subtitle={isCall
        ? `Call date basis · every Sales call dated in the range, matched to its lead by phone number · ${byText}`
        : `Lead basis · the leads in the filters, with their Sales calls since they came in · ${byText}`} />
      <Note><b>Sales calls only.</b> Calls by Callyzer's Sales department, matched to leads on the last 10 digits of the number. Calls start on 16 Oct 2026. Click a touch point, medium, campaign, source, class or owner to filter every card; click a day to zoom to it.</Note>

      {isCall ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <KpiTile tone="tone-brand" icon={<Icon.Spark />} def="Calls = every Sales call with a lead in the dates: Sales calling out and the lead calling in." onClick={() => openLeads('Leads called', 'called')} title="Calls" value={fmtInt(k?.calls ?? 0)} sub={`${num1(k?.calls_per_lead)} per lead called`} split={callSplit} />
          <KpiTile tone="tone-teal" icon={<Icon.Users />} def="Leads called = leads with at least one Sales call in the dates." onClick={() => openLeads('Leads called', 'called')} title="Leads called" value={fmtInt(k?.leads ?? 0)} sub="each lead once" split={calledSplit} />
          <KpiTile tone="tone-violet" icon={<Icon.Check />} def="Leads connected = leads with at least one call that connected." onClick={() => openLeads('Leads connected', 'connected')} title="Leads connected" value={fmtInt(k?.connected ?? 0)} sub={`${pctR(k?.connected_pct)} of leads called`} split={connSplit} />
          <KpiTile tone="tone-orange" icon={<Icon.Check />} def={convDef} onClick={() => openLeads('Converted leads', 'converted')} title="Converted after a call" value={fmtInt(k?.converted ?? 0)} sub={`${pct2(k?.conv_pct)} of ${'connected leads'}`} />
          <KpiTile tone="tone-green" icon={<Icon.Calendar />} def="Talk time = connected minutes, added up. Converted leads: up to the payment day." onClick={() => openLeads('Leads with talk time', 'talk')} title="Talk time" value={`${fmtInt(Math.round(k?.talk_h ?? 0))} h`} sub={`${num1(k?.avg_talk_min)} min per connected call`} />
          <KpiTile tone="tone-amber" icon={<Icon.Users />} def="Callers = Sales staff who made or took at least one of these calls." title="Callers" value={fmtInt(k?.callers ?? 0)} sub="Sales staff with a call in the dates" />
          {missedTile}
          {neverTile('tone-pink')}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-5">
          <KpiTile tone="tone-green" icon={<Icon.Users />} def="Total leads = the same leads as Overview for these filters." onClick={() => openLeads('Total leads', 'leads')} title="Total leads" value={fmtInt(k?.leads ?? 0)} sub={`same as Overview · ${fmtInt(k?.no_phone ?? 0)} with no valid number`} />
          <KpiTile tone="tone-teal" icon={<Icon.Touch />} def="Leads called = leads with a Sales call since they came in." onClick={() => openLeads('Leads called', 'called')} title="Leads called" value={fmtInt(k?.called ?? 0)} sub={`${pctR(k?.called_pct)} of leads · ${fmtInt((k?.leads ?? 0) - (k?.called ?? 0))} never called`} split={calledSplit} />
          <KpiTile tone="tone-brand" icon={<Icon.Spark />} def="Calls = Sales calls with these leads since they came in." onClick={() => openLeads('Leads called', 'called')} title="Calls" value={fmtInt(k?.calls ?? 0)} sub={`${num1(k?.calls_per_lead)} per called lead · since the lead came in`} split={callSplit} />
          <KpiTile tone="tone-violet" icon={<Icon.Check />} def="Leads connected = leads with at least one call that connected." onClick={() => openLeads('Leads connected', 'connected')} title="Leads connected" value={fmtInt(k?.connected ?? 0)} sub={`${pctR(k?.connected_pct)} of leads called`} split={connSplit} />
          <KpiTile tone="tone-orange" icon={<Icon.Check />} def={convDef} onClick={() => openLeads('Converted leads', 'converted')} title="Converted" value={fmtInt(k?.converted ?? 0)} sub={`${pct2(k?.conv_pct)} of ${'connected leads'}`} />
          <KpiTile tone="tone-green" icon={<Icon.Calendar />} def="Talk time = connected minutes since the lead came in. Converted leads: up to the payment day." onClick={() => openLeads('Leads with talk time', 'talk')} title="Talk time" value={`${fmtInt(Math.round(k?.talk_h ?? 0))} h`} sub={`${num1(k?.avg_talk_min)} min per connected call`} />
          <KpiTile tone="tone-amber" icon={<Icon.Users />} def="Enough effort = the rule set in the filter pane (Enough effort)." onClick={() => openLeads('Leads with enough effort', 'effort')} title="Enough effort" value={fmtInt(k?.effort ?? 0)} sub={`${pctR(k?.effort_pct)} of leads · ${(d?.definitions.effort ?? '').replace(/^Enough effort = /, '').replace(/.$/, '')}`} />
          <KpiTile tone="tone-pink" icon={<Icon.Avg />} def="Connected Sales calls on the payment day and the 10 days before it ÷ converted leads. Calls outside the page's dates count too." onClick={() => openLeads('Converted leads', 'converted')} title="Avg connected calls, 10 days before paying" value={num1(k?.calls_before_avg)} sub={`${fmtInt(k?.calls_before ?? 0)} connected calls in those days ÷ ${fmtInt(k?.converted ?? 0)} converted`} />
          {/* First call after coming in removed (user, 2026-12-07): slow, and it sat alone on a third row */}
          {missedTile}
          {neverTile('tone-red')}
        </div>
      )}

      {!isCall && <>
        <div className="grid gap-4 xl:grid-cols-2">
          {(() => {
            const funnel = [{ key: 'Total leads', value: k?.leads ?? 0 }, { key: 'Called', value: k?.called ?? 0 }, { key: 'Connected', value: k?.connected ?? 0 }, { key: 'Converted', value: k?.converted ?? 0 }]
              .map((s) => ({ ...s, secondary: share(s.value) ?? undefined }));
            return (
              <ChartCard title="Call funnel" tone="tone-brand" subtitle="How many leads were called, reached and converted." {...common} rows={funnel} height={4 * 34 + 16}
                help="Called = a Sales call since the lead came in. Connected = a call got through. Converted = first payment after coming in.">
                <HBars colorful data={funnel} valueLabel="Leads" secondaryLabel="Share of leads" onClick={(x) => { const m = ({ Called: 'called', Connected: 'connected', Converted: 'converted' } as Record<string, string>)[x]; if (m) pickBar(`Funnel: ${x}`, 'metric', m); }} />
              </ChartCard>
            );
          })()}
          <ChartCard title="Why leads did not convert" tone="tone-red" subtitle="Leads that did not pay, by how far the calling got." {...common} rows={d?.reasons ?? []} height={4 * 34 + 16} fitContent
            help={`${d?.definitions.effort ?? ''} The rule is set in the filter pane (Enough effort).`}>
            <div className="flex flex-col gap-1.5">
              {ordered('reasons', d?.reasons).map((r) => (
                <div key={r.key} className="cursor-pointer rounded-xl border border-line px-3 py-1.5 transition hover:border-accent/40" title="Click to filter the page to these leads" onClick={() => pickBar(`Did not convert: ${r.key}`, 'reasons', r.key)}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-ink"><span className={`h-2 w-2 rounded-full ${REASON_TONE[r.key] ?? 'bg-slate-400'}`} />{r.key}</span>
                    <span className="text-base font-extrabold tabular-nums">{fmtInt(r.value)}</span>
                  </div>
                  <div className="text-[11px] text-ink-3">{REASON_NOTE[r.key]}{r.avg_calls ? ` · ${r.avg_calls} calls on average` : ''}</div>
                </div>
              ))}
            </div>
          </ChartCard>
        </div>

        <div className="grid gap-4 xl:grid-cols-3">
          <ChartCard title="Conversion by calls made" tone="tone-teal" subtitle="More calls, more sales? Hover a bar: conversion % of its connected leads." {...common} rows={bands} height={6 * 28 + 16}
            help="Each lead once, in the band of its number of Sales calls since it came in. Calls = every call. Connected = calls that got through. Conversion % = converted ÷ the band's connected leads."
            titleAddon={<Segmented size="xs" value={bandBy} onChange={setBandBy} options={[{ value: 'calls', label: 'Calls' }, { value: 'connected', label: 'Connected' }]} />}>
            <HBars colorful data={bars(bands)} valueLabel="Leads" secondaryLabel="Conversion of connected" secondaryFormat={pct2n} onClick={(x) => pickBar(`${bandBy === 'calls' ? 'Calls made' : 'Connected calls'}: ${x}`, bandBy === 'calls' ? 'by_calls' : 'by_connected', x)} />
          </ChartCard>
          <ChartCard title="Time to first call" tone="tone-amber" subtitle="How long leads waited for their first Sales call. Hover: conversion % of connected leads." {...common} rows={d?.first_call ?? []} height={6 * 28 + 16}
            help="Wait = first Sales call minus the moment the lead came in (created, or its first touch in the dates). Each lead once.">

            <HBars colorful data={bars(ordered('first_call', d?.first_call))} valueLabel="Leads" secondaryLabel="Conversion of connected" secondaryFormat={pct2n} onClick={(x) => pickBar(`First call: ${x}`, 'first_call', x)} />
          </ChartCard>
          <ChartCard title="Attempts to first connect" tone="tone-violet" subtitle="On which call the lead first picked up." {...common} rows={attempts} height={6 * 28 + 16}
            help="Counts the lead's Sales calls, in order, up to and including the first one that connected. Only leads that connected at least once.">

            <HBars colorful data={attempts.map((r) => ({ key: r.key, value: r.value, secondary: attemptsTotal ? (r.value / attemptsTotal) * 100 : undefined }))} valueLabel="Leads" secondaryLabel="Share" onClick={(x) => pickBar(`First connect: ${x}`, 'attempts', x)} />
          </ChartCard>
        </div>
      </>}

      {isCall && (
        <div className="grid gap-4 lg:grid-cols-2">
          <ChartCard title="Calls by result" tone="tone-brand" subtitle="Every call with the lead: Sales calling out, and the lead calling in." {...common} rows={d?.results ?? []} height={260}
            help="Outgoing = Sales called the lead (connected = it got through). Incoming = the lead called and Sales picked up. Missed = the lead called and nobody picked up; rejected and blocked count too.">
            <HBars colorful data={bars(ordered('results', d?.results))} valueLabel="Calls" onClick={(x) => pickBar(`Call result: ${x}`, 'results', x)} />
          </ChartCard>
          {/* split by call type (user, 2026-12-03): outgoing, answered incoming, missed, stacked */}
          <ChartCard title="Calls by class" tone="tone-violet" subtitle="Calls by the lead's class, split by type. Click a bar to filter." {...common} rows={d?.by_class ?? []} height={260}
            help="Outgoing = Sales called the lead. Incoming = the lead called and Sales picked up. Missed = the lead called and nobody picked up. Class = the class on the lead. The 14 classes with most calls.">
            <HStackBars data={[...(d?.by_class ?? [])].sort((a, b) => b.value - a.value).slice(0, 14).map((r) => ({ key: r.key, outgoing: r.outgoing ?? 0, incoming: r.incoming ?? 0, missed: r.missed ?? 0 }))}
              bars={[{ key: 'outgoing', label: 'Outgoing' }, { key: 'incoming', label: 'Incoming' }, { key: 'missed', label: 'Missed' }]} onClick={(x) => pickBar(`Class: ${x}`, 'class', x)} />
          </ChartCard>
        </div>
      )}

      <div ref={restRef} />
      <ChartCard title="Calls and conversion" tone="tone-pink" isTable fitContent rows={srcRows} columns={colsFor(SRC_KEYS)} height={260} fileName="Calls and conversion" {...commonRest}
        subtitle={split !== 'none' ? `Calling and sales by ${DIM_LABEL[srcBy]!.toLowerCase()}. Click + for each ${DIM_LABEL[split]!.toLowerCase()}, a row to filter.` : 'Calling and sales for each value. Click a row to filter.'}
        help="Touch point, medium and campaign = the lead's last touch before its last Sales call, any date. Lead source = the source on the lead. Class = the class on the lead. Each lead sits in one row."
        titleAddon={<span className="flex items-center gap-1.5 text-xs text-ink-3">
          <select className="input h-7 py-0 text-xs" value={srcBy} onChange={(e) => setSrcBy(e.target.value as SplitDim)}>
            {SPLIT_DIMS.map((x) => <option key={x} value={x}>{DIM_LABEL[x]}</option>)}
          </select>
          split by
          <select className="input h-7 py-0 text-xs" value={split} onChange={(e) => setSrcSplit(e.target.value as SplitDim | 'none')}>
            <option value="none">Nothing</option>
            {SPLIT_DIMS.filter((x) => x !== srcBy).map((x) => <option key={x} value={x}>{DIM_LABEL[x]}</option>)}
          </select>
        </span>}>
        {/* the table, with the rules it rests on in a small legend beside it (user, 2026-12-03) */}
        <div className="flex h-full min-h-0 flex-col gap-3 lg:flex-row">
          <div className="min-h-0 min-w-0 flex-1">
            <DataTable key={srcBy + split} rows={srcRows} columns={colsFor(SRC_KEYS, DIM_LABEL[srcBy], srcBy === 'lead_source' ? 'The source written on the lead.' : srcBy === 'class' ? 'The class on the lead.' : 'From the lead\'s last touch before its last Sales call.')} compact maxHeight="100%" initialSort={{ id: 'leads', desc: true }}
              highlight={(r) => picked(srcBy, r.key)} onRowClick={(r) => pickBar(`${DIM_LABEL[srcBy] ?? srcBy}: ${r.key}`, `dim:${srcBy}`, r.key)}
              subRows={split !== 'none' ? (r) => r.children : undefined} onSubRowClick={split !== 'none' ? (pr, c) => { pickBar(`${DIM_LABEL[srcBy] ?? srcBy}: ${pr.key}`, `dim:${srcBy}`, pr.key); pickBar(`${DIM_LABEL[split] ?? split}: ${c.key}`, `dim:${split}`, c.key); } : undefined} />
          </div>
          <ul className="shrink-0 space-y-1 rounded-xl border border-line bg-surface-2 px-3 py-2 text-[11px] leading-snug text-ink-3 lg:w-56">
            <li><b className="text-ink-2">Touch point</b> = last touch before the lead's last Sales call. Any date, even before the page's dates.</li>
            <li><b className="text-ink-2">App touch</b>: no credit if a Sales call (in or out) connected in the 5 days before the install.</li>
            <li>A lead is counted only once.</li>
            <li><b className="text-ink-2">Avg connected calls</b> = payment day and the 10 days before it.</li>
          </ul>
        </div>
      </ChartCard>

      {/* one row of two (user, 2026-12-03: Paid without a connected call removed) */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* converted leads only, the last 3–14 days before paying, any date (user, 2026-12-03; the All leads view was removed) */}
        <ChartCard title="Talk time before conversion" tone="tone-teal" {...commonRest} rows={talk} height={6 * 28 + 16}
          subtitle={`How much the ${fmtInt(talk.reduce((a, r) => a + r.value, 0))} converted leads talked with Sales in the ${talkDays} days before paying.`}
          actions={<Segmented size="xs" value={talkDays} onChange={setTalkDays} options={[{ value: '3', label: '3 d' }, { value: '7', label: '7 d' }, { value: '10', label: '10 d' }, { value: '14', label: '14 d' }]} />}
          help="Converted leads only. Talk time = connected minutes with Sales, added up, on the payment day and the chosen days before it. Calls before the page's dates count too. No calls in those days = no Sales call at all in that window.">
          {(() => {
            const convTotal = talk.reduce((a, r) => a + r.value, 0);
            return <HBars colorful data={talk.map((r) => ({ key: r.key, value: r.value, secondary: convTotal ? (r.value / convTotal) * 100 : undefined }))} valueLabel="Converted leads" secondaryLabel="Share of converted" onClick={(x) => pickBar(`Talk time: ${x}`, 'talk', x)} />;
          })()}
        </ChartCard>
        <ChartCard title="Missed calls from leads" tone="tone-red" subtitle={`${fmtInt(missed.reduce((s, r) => s + r.value, 0))} calls from leads went unanswered. How soon Sales called back.`} {...commonRest} rows={missed} height={5 * 28 + 16}
          help="Missed = the lead called and nobody picked up; rejected and blocked count too. Called back = the next outgoing Sales call to that number, by anyone. 24 h = 24 hours from the missed call.">

          <HBars colorful data={bars(missed)} valueLabel="Missed calls" onClick={(x) => pickBar(`Missed call: ${x}`, 'missed', x)} />
        </ChartCard>
      </div>

      <ChartCard title="Unanswered, never followed up" tone="tone-amber" isTable fitContent rows={d?.unanswered ?? []} columns={UNANS_COLS} height={200} {...commonRest}
        subtitle="Calls nobody followed up, by touch point. Click a row to filter."
        help="Touch point = the lead's last touch before its last Sales call. Not answered = leads with a call not picked up and not one connected call in these dates. Missed = the lead called, nobody picked up, and no call back.">
        <DataTable rows={d?.unanswered ?? []} columns={UNANS_COLS} compact maxHeight="100%" initialSort={{ id: 'not_answered', desc: true }}
          highlight={(r) => picked('touch_point', r.key)} onRowClick={(r) => pickBar(`Never followed up: ${r.key}`, 'unanswered', r.key)} />
      </ChartCard>

      <ChartCard title="Best time to call" tone="tone-violet" subtitle={`Connect % of outgoing calls, by day and hour (${pctR(k?.out_calls ? (100 * (k.out_conn ?? 0)) / k.out_calls : null)} overall). Per call, so lower than Leads connected. Blank = under 20 calls.`} {...common}
        rows={d?.heat ?? []} height={260} fitContent {...commonRest}
        help="Outgoing Sales calls only. Each cell = connected calls ÷ calls made that weekday and hour (IST). Blank = fewer than 20 calls.">
        <Heatmap rows={DOW} cols={HOURS} rowLabel="Day" colLabel="Hour" get={(r, c) => heatGet(r, c)} format={(v) => `${v}%`} onClick={(r, c) => pickBar(`Called on ${r} at ${c}:00`, 'heat', `${DOW.indexOf(r) + 1}|${c}`)}
          colText={(c) => `${c}:00`} cellTitle={(r, c, v) => `${r} ${c}:00 · ${v == null ? 'too few calls' : `${v}% connected`} · ${fmtInt(heat.get(`${r}|${c}`)?.calls ?? 0)} calls`} />
      </ChartCard>

      <ChartCard title="Calls per day" tone="tone-green" subtitle="Calls, answered calls, leads created or touched, and sales each day. The calls are not only to these leads. Click a day to zoom in." {...commonRest} rows={d?.daily ?? []} height={260}
        help="Calls = the page's Sales calls on that day, both ways. Connected = those that got through. Leads = leads created or touched that day, each lead once a day, with the page's lead filters. A day's calls can be to any lead, not only that day's leads. Conversions = leads whose first payment was that day.">

        {/* x axis = month-day with the weekday under it (user, 2026-12-07) */}
        <DailyLines twoLineTicks data={(d?.daily ?? []).map((r) => ({ ...r, d: dowLabel(r.d) }))} xKey="d"
          lines={[{ key: 'calls', label: 'Calls' }, { key: 'connected', label: 'Connected' }, { key: 'leads', label: 'Leads created or touched' }, { key: 'conversions', label: 'Conversions' }]}
          onClick={(x) => { const row = (d?.daily ?? []).find((r) => dowLabel(r.d) === x); if (row) set({ preset: 'custom', from: row.d, to: row.d }); }} />
      </ChartCard>

      <ChartCard title="Compare" tone="tone-brand" rows={cmpCsv} columns={cmpCsvCols} isTable fitContent height={320} fileName="Compare"
        loading={!cmpSample && (qA.isLoading || qB.isLoading)} error={cmpSample ? null : qA.error ?? qB.error} onRetry={() => { qA.refetch(); qB.refetch(); }}
        subtitle={`Two periods side by side, by ${(DIM_LABEL[cmpBy] ?? '').toLowerCase()}. Change = the second against the first.`}
        help="Each period has its own dates. Class = the card's own class, if picked; it replaces the page's class filter. Every other filter is the page's. Change = (second − first) ÷ first. Green = better. Hover a column name for what it counts."
        titleAddon={<select className="input h-7 py-0 text-xs" value={cmpBy} onChange={(e) => setCmpBy(e.target.value)} title="Rows by">
          {['touch_point', 'campaign', 'medium', 'lead_source', 'class', 'owner'].map((x) => <option key={x} value={x}>{DIM_LABEL[x]}</option>)}
        </select>}
        actions={<CardSearch value={cmpSearch} onChange={setCmpSearch} count={cmpRows.length} />}>
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <CmpCell label="Compare">
            <select className={CMP_INPUT} value={cmpKind} onChange={(e) => setKind(e.target.value as CmpKind)}>
              {(Object.keys(CMP_KINDS) as CmpKind[]).map((k) => <option key={k} value={k}>{CMP_KINDS[k]}</option>)}
            </select>
          </CmpCell>
          <PeriodPick label="First" tone="a" kind={cmpKind} value={cmpA} onChange={setCmpA} />
          <PeriodPick label="Second" tone="b" kind={cmpKind} value={cmpB} onChange={setCmpB} />
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => { setCmpA(cmpB); setCmpB(cmpA); }}>Swap</button>
          <CmpCell label="Class">
            <select className={CMP_INPUT} value={cmpClass} onChange={(e) => setCmpClass(e.target.value)} title="Class for both periods. Replaces the page's class filter here only.">
              <option value="">{(lists0(f.lists).class_group ?? []).length ? 'As on the page' : 'All classes'}</option>
              {cmpClasses.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            {cmpClass && <button type="button" className="rounded px-1 text-ink-3 hover:bg-surface-2 hover:text-ink" title="Clear the class" aria-label="Clear the class" onClick={() => setCmpClass('')}>×</button>}
          </CmpCell>
        </div>
        <div className="mb-2 flex flex-wrap gap-1">
          {CMP_METRICS.map((m) => (
            <button key={String(m.key)} type="button" title={m.title} onClick={() => toggleMetric(m.key)}
              className={`rounded-full border px-2 py-0.5 text-[11px] ${cmpKeys.includes(m.key) ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-line text-ink-3 hover:text-ink'}`}>{m.header}</button>
          ))}
        </div>
        {cmpSample && <div className="mb-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-[12px] font-semibold text-amber-900">Sample figures, preview only. The real figures for these two periods are still loading or timed out.</div>}
        {!ra || !rb ? <div className="py-6 text-center text-sm text-ink-3">Pick two periods to compare.</div> : (
          <div className="overflow-auto rounded-xl border border-line" style={{ maxHeight: 560 }}>
            {/* the app's own table look (th / td, compact); the Second period's cells carry the change: green = better, red = worse */}
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-surface-2">
                <tr>
                  <th rowSpan={2} className="th !static align-bottom" title={['touch_point', 'medium', 'campaign'].includes(cmpBy) ? 'From the lead\'s last touch before its last Sales call, any date.' : undefined}>{DIM_LABEL[cmpBy]}</th>
                  <th colSpan={cmpMetrics.length} className="th !static cmp-a !border-b-0 text-center"><span className="cmp-chip-a">{ra.label}</span></th>
                  <th colSpan={cmpMetrics.length} className="th !static cmp-b !border-b-0 text-center"><span className="cmp-chip-b">{rb.label}</span> <span className="normal-case tracking-normal text-ink-3">· colour = change against {ra.label}</span></th>
                </tr>
                <tr>
                  {/* each header carries its note on hover, marked with a dotted underline (user, 2026-12-03) */}
                  {(['a', 'b'] as const).flatMap((p) => cmpMetrics.map((m) => <th key={p + String(m.key)} title={m.title} className={`th !static text-right ${m.header.length > 14 ? '!whitespace-normal min-w-[6.5rem] max-w-[8.5rem] align-bottom leading-tight' : ''} ${p === 'a' ? 'cmp-a' : 'cmp-b'}`}><span className="cursor-help underline decoration-dotted underline-offset-2">{m.header}</span></th>))}
                </tr>
              </thead>
              <tbody>
                {cmpRows.map((x) => (
                  <tr key={x.key} onClick={() => pick(cmpBy, x.key)} className={`cursor-pointer hover:bg-accent/5 ${picked(cmpBy, x.key) ? 'bg-[#fab219]/10' : ''}`}>
                    <td className="td !py-1 text-xs"><span className="block min-w-[8rem] max-w-[16rem] whitespace-normal leading-snug">{x.key}</span></td>
                    {cmpMetrics.map((m) => <td key={'a' + String(m.key)} className="td !py-1 text-xs cmp-a text-right">{cmpVal(m, x.a?.[m.key])}</td>)}
                    {cmpMetrics.map((m) => <ChgCell key={'b' + String(m.key)} m={m} a={x.a?.[m.key]} b={x.b?.[m.key]} />)}
                  </tr>
                ))}
              </tbody>
              {cA && cB && (
                <tfoot className="sticky bottom-0 bg-surface-2 font-semibold">
                  <tr>
                    <td className="td !py-1 text-xs">All · {fmtInt(cmpRows.length)} values</td>
                    {cmpMetrics.map((m) => <td key={'ta' + String(m.key)} className="td !py-1 text-xs cmp-a text-right">{cmpVal(m, (cA.kpis as unknown as MRow)[m.key])}</td>)}
                    {cmpMetrics.map((m) => <ChgCell key={'tb' + String(m.key)} m={m} a={(cA.kpis as unknown as MRow)[m.key]} b={(cB.kpis as unknown as MRow)[m.key]} />)}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </ChartCard>

      {/* ---- BDE activity check: two checks, one each way (user, 2026-11-30) */}
      <div className="pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight">BDE activity check</h2>
          <label className="flex items-center gap-1.5 text-xs text-ink-2" title="BDM = who the BDE reports to in Callyzer. Narrows both checks to that team.">BDM
            <select className="input h-7 py-0 text-xs" value={bdm} onChange={(e) => setBdm(e.target.value)}>
              <option value="">All BDMs</option>
              {bdmList.map((m) => <option key={m.code} value={m.code}>{m.name} ({m.bdes})</option>)}
            </select>
            {bdm && <button type="button" className="rounded px-1 text-ink-3 hover:bg-surface-2 hover:text-ink" title="Clear the BDM" aria-label="Clear the BDM" onClick={() => setBdm('')}>×</button>}
          </label>
        </div>
        <p className="text-[12px] text-ink-3">Two checks, one each way. They count different things, so their numbers do not match.{bdm ? ' BDM picked: actions by people not on Callyzer drop out.' : ''}</p>
      </div>
      {/* the two checks side by side (user, 2026-12-03: "difference between these two is still unclear") */}
      <div className="overflow-x-auto rounded-xl border border-line bg-surface">
        <table className="w-full text-[12px]">
          <thead className="bg-surface-2 text-ink-3">
            <tr><th className="px-3 py-1.5 text-left font-medium"></th><th className="px-3 py-1.5 text-left font-medium">1 · No call before the action</th><th className="px-3 py-1.5 text-left font-medium">2 · Calls with nothing logged</th></tr>
          </thead>
          <tbody className="text-ink-2">
            {/* check 2 is the reverse of check 1 (user, 2026-12-04) */}
            <tr className="border-t border-line"><td className="px-3 py-1 font-medium text-ink">Starts from</td><td className="px-3 py-1">Each Salesforce action: stage changes, IC statuses, and tasks with a follow-up reason</td><td className="px-3 py-1">Each outgoing call, connected or not. Incoming calls are not logged, so they are left out.</td></tr>
            <tr className="border-t border-line"><td className="px-3 py-1 font-medium text-ink">Counts</td><td className="px-3 py-1">Actions. Three on one lead in a day = 3.</td><td className="px-3 py-1">Calls, once per lead per day. Five calls to one lead in a day = 1.</td></tr>
            <tr className="border-t border-line"><td className="px-3 py-1 font-medium text-ink">Looks for</td><td className="px-3 py-1">A call in Callyzer: a dial, or a connected call, depending on the action</td><td className="px-3 py-1">Anything logged in Salesforce: a task, a stage change or an IC status change</td></tr>
            <tr className="border-t border-line"><td className="px-3 py-1 font-medium text-ink">When</td><td className="px-3 py-1">Earlier the same day, before the action</td><td className="px-3 py-1">Later the same day, after the call. Up to 1 minute before it also counts.</td></tr>
          </tbody>
        </table>
      </div>
      <div className="rounded-xl border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-2">
        <b className="text-ink">1 · Salesforce → Callyzer.</b> For every Salesforce action that needs a call (a stage change, an IC status, a follow-up task): did the BDE who made it call the lead earlier that day? {ad?.rules.window ?? ''}
      </div>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <KpiTile tone="tone-brand" icon={<Icon.Check />} title="Actions checked" value={fmtInt(ad?.kpis.actions ?? 0)} sub={`by ${fmtInt(ad?.kpis.bdes ?? 0)} BDEs in the dates`}
          def="BDE actions in Salesforce that should come with a call." />
        <KpiTile tone="tone-green" icon={<Icon.Check />} title="Had the call before" value={pctR(ad?.kpis.ok_pct)} sub={`${fmtInt(ad?.kpis.ok ?? 0)} actions had the call they need`}
          def={`${ad?.rules.dial ?? ''} ${ad?.rules.connect ?? ''}`}
          split={ad ? [{ label: 'Dial', value: pctR(ad.kpis.dial_ok_pct), title: 'of the actions that need a dial' }, { label: 'Connect', value: pctR(ad.kpis.connect_ok_pct), title: 'of the actions that need a connected call' }] : undefined} />
        <KpiTile tone="tone-red" icon={<Icon.Spark />} title="No call before the action" value={fmtInt(ad?.kpis.missing ?? 0)} sub="the BDE made no call of the kind needed, earlier that day"
          def="No call of the needed kind by that BDE, to that lead, earlier the same day."
          split={ad ? [{ label: 'No dial', value: fmtInt(ad.kpis.dial_needed - ad.kpis.dial_ok), title: 'needed a dial: no outgoing call earlier that day' }, { label: 'No connect', value: fmtInt(ad.kpis.connect_needed - ad.kpis.connect_ok), title: 'needed a connected call: none earlier that day' },
            // part of No connect (user, 2026-12-03; was its own tile)
            { label: 'of these, dialed', value: fmtInt(ad.kpis.dialed_not_connected), title: 'No connect, but the BDE dialled earlier that day: nothing got through' }] : undefined} />
        <KpiTile tone="tone-slate" icon={<Icon.Users />} title="Not checked" value={fmtInt(ad?.kpis.not_on_callyzer ?? 0)} sub="made by people the check cannot link to Callyzer"
          def={`Actions by people with no matching Callyzer Sales account. Set their Employee Number in Salesforce to fix it. Also left out: ${fmtInt(ad?.kpis.no_phone ?? 0)} actions on leads with no valid number.`}
          split={ad ? [{ label: 'Admin accounts', value: fmtInt(ad.kpis.not_linked_admin), title: 'System / delegated administrators: bulk changes, not calling' }, { label: 'Staff, no employee id', value: fmtInt(ad.kpis.not_linked_staff), title: 'BDE actions that cannot be checked until the employee id is set' }] : undefined} />
      </div>
      <ChartCard title={`Activity check by ${(ACT_BY_LABEL[actBy] ?? 'action').toLowerCase()}`} tone="tone-violet" isTable fitContent rows={actRows} columns={actCols(actBy)} height={260} loading={qa.isLoading} error={qa.error} onRetry={qa.refetch}
        titleAddon={<select className="input h-7 py-0 text-xs" value={actBy} onChange={(e) => setActBy(e.target.value)} title="Compare by">
          {Object.keys(ACT_BY_LABEL).map((x) => <option key={x} value={x}>{ACT_BY_LABEL[x]}</option>)}
        </select>}
        subtitle={`${fmtInt(actRows.length)} values with a missing call. Largest gaps first.`}
        help={`${ad?.rules.window ?? ''} ${ad?.rules.dial ?? ''} ${ad?.rules.connect ?? ''} Touch point = the lead's last touch before the action. Only values with at least one action missing its call.`}>
        {/* the first rows, as in the BDE card (user, 2026-12-03) */}
        <DataTable key={actBy} rows={actAll ? actRows : actRows.slice(0, 15)} columns={actCols(actBy)} compact maxHeight={actAll ? 560 : '100%'} initialSort={{ id: 'actions', desc: true }} />
        {actRows.length > 15 && (
          <button type="button" className="mt-2 text-xs font-medium text-accent hover:underline" onClick={() => setActAll(!actAll)}>{actAll ? 'Show the first 15' : `Show all ${fmtInt(actRows.length)}`}</button>
        )}
      </ChartCard>
      <ChartCard title="Activity check by BDE" tone="tone-red" isTable fitContent rows={bdeRows} columns={BDE_COLS} height={260} loading={qa.isLoading} error={qa.error} onRetry={qa.refetch}
        subtitle={`${fmtInt(bdeRows.length)} BDEs. % of actions with no dial, or no connect, before.`}
        help={`${ad?.rules.window ?? ''} ${ad?.rules.dial ?? ''} ${ad?.rules.connect ?? ''}`}
        actions={<CardSearch value={bdeSearch} onChange={setBdeSearch} count={bdeRows.length} placeholder="Find a BDE…" />}>
        <DataTable rows={bdeSearch.trim() ? bdeRows : bdeRows.slice(0, 15)} columns={BDE_COLS} compact maxHeight="100%" initialSort={{ id: 'actions', desc: true }} />
        {!bdeSearch.trim() && bdeRows.length > 15 && (
          <button type="button" className="mt-2 text-xs font-medium text-accent hover:underline" onClick={() => setBdeAll(true)}>{`Show all ${fmtInt(bdeRows.length)} BDEs`}</button>
        )}
      </ChartCard>
      {/* the other way: Callyzer calls against Salesforce logs */}
      <div className="rounded-xl border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-2">
        <b className="text-ink">2 · Callyzer → Salesforce.</b> The reverse of check 1. For every outgoing call a BDE made to a lead: did that BDE log anything on the lead in Salesforce later that day? A task, a stage change or an IC status change all count.
        <br /><b className="text-ink">Calls count once per lead, per BDE, per day.</b> Four calls to one lead in a day = 1, since one log covers them.
      </div>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {/* check 2 = the reverse of check 1: calls, once per lead per BDE per day (user, 2026-12-04) */}
        <KpiTile tone="tone-brand" icon={<Icon.Spark />} title="Calls checked" value={fmtInt(lg?.calls ?? 0)} sub={lg?.all_calls ? `Each lead once per day, out of ${fmtInt(lg.all_calls)} outgoing calls.` : 'Each lead once per day.'} def={ad?.rules.logging} />
        <KpiTile tone="tone-green" icon={<Icon.Check />} title="Logged after the call" value={pctR(lg?.calls ? (100 * lg.logged) / lg.calls : null)} sub={`${fmtInt(lg?.logged ?? 0)} calls had something logged after them`} def={ad?.rules.logging}
          split={lg ? [{ label: 'Task', value: fmtInt(lg.task), title: 'a task logged after the call' }, { label: 'Stage', value: fmtInt(lg.stage), title: 'a stage change after the call' }, { label: 'IC status', value: fmtInt(lg.ic), title: 'an IC status change after the call' }] : undefined} />
        <KpiTile tone="tone-red" icon={<Icon.Spark />} title="Calls with nothing logged" value={fmtInt(lg?.not_logged ?? 0)} sub={`${pctR(lg?.calls ? (100 * lg.not_logged) / lg.calls : null)} of the calls checked. Once per lead, per day.`} def={ad?.rules.logging}
          split={lg ? [{ label: 'Logged before the call only', value: fmtInt(lg.before_only), title: 'something was logged that day, but over a minute before the calls' }] : undefined} />
        <KpiTile tone="tone-amber" icon={<Icon.Users />} title="Connected calls, nothing logged" value={fmtInt(lg?.conn_not_logged ?? 0)} sub={`${pctR(lg?.conn ? (100 * lg.conn_not_logged) / lg.conn : null)} of the ${fmtInt(lg?.conn ?? 0)} connected calls. Once per lead, per day.`} def="The BDE spoke to the lead, but logged nothing on it after the call that day." />
      </div>
      <ChartCard title="Callyzer calls vs Salesforce logs" tone="tone-blue" isTable fitContent rows={logRows} columns={LOG_COLS} height={260} loading={qa.isLoading} error={qa.error} onRetry={qa.refetch}
        subtitle="Per BDE: connected calls with nothing logged after them. Each lead once per day. Largest gaps first." help={ad?.rules.logging}
        actions={<CardSearch value={logSearch} onChange={setLogSearch} count={logRows.length} placeholder="Find a BDE…" />}>
        <DataTable rows={logSearch.trim() ? logRows : logRows.slice(0, 15)} columns={LOG_COLS} compact maxHeight="100%" initialSort={{ id: 'conn_not_logged', desc: true }} />
      </ChartCard>

      {bdeAll && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={() => setBdeAll(false)}>
          <div className="flex h-full w-full max-w-6xl flex-col overflow-hidden bg-surface shadow-pop" onClick={(e) => e.stopPropagation()}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-base font-extrabold tracking-tight">Activity check · all BDEs</h2>
                <div className="text-[11px] text-ink-3">{fmtInt(bdeRows.length)} BDEs · click a column to sort</div>
              </div>
              <div className="flex items-center gap-1.5">
                <input className="input w-56" placeholder="Find a BDE…" value={bdeSearch} onChange={(e) => setBdeSearch(e.target.value)} />
                <button className="btn btn-dark" onClick={() => setBdeAll(false)}><Icon.Close /> Close</button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden p-3">
              <DataTable rows={bdeRows} columns={BDE_COLS} compact maxHeight="100%" initialSort={{ id: 'actions', desc: true }} />
            </div>
          </div>
        </div>
      )}

      {drill && <DrillDrawer drill={drill} onClose={() => setDrill(null)} />}
      {/* one rule per line (user, 2026-12-03: the run-on paragraph read as outdated) */}
      <Note><b>How it counts.</b>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          <li>{d?.definitions.calls}</li>
          <li>{d?.definitions.connected}</li>
          <li>{d?.definitions.converted}</li>
          <li>{d?.definitions.effort}</li>
          <li>Touch = a Lead Touch record in Salesforce: one time the lead came in through a channel (a form, an app install, an ad, a webinar). A lead's touch point is its latest touch at or before its last Sales call, on any date. No Sales call, or no touch by then = (no touch).</li>
          <li>Eduport App touch: no credit if a Sales call (in or out) connected in the 5 days before the install. The touch before it gets the credit.</li>
          <li>{d?.definitions.sales_only}</li>
        </ul>
      </Note>
    </div>
  );
}
