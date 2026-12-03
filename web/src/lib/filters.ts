import { titleCase } from './format';
/**
 * Global filter state = the URL search params (sticky via localStorage,
 * shareable via link). Every page reads `params` and passes it to the API.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { authCall } from './auth';

export type Basis = 'created' | 'touch' | 'payment';

/** list values travel comma-separated in the URL / query string, so each value is percent-encoded first (a campaign named "class 5,6 super" must stay one value) */
export const encodeListValue = (v: string) => encodeURIComponent(v);
export const decodeListValue = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };

export const LIST_DIMS = [
  'lead_source', 'lead_stage', 'class_group', 'class_raw', 'district', 'city', 'priority', 'lead_type', 'owner',
  'ic_status', 'ic_course', 'ad_platform', 'first_touch_point', 'last_touch_point', 'touch_bucket', 'lm_reason', 'call_reason',
  'source', 'medium', 'touch_point', 'campaign', 'ad_set', 'ad_name', 'staff', 'platform_id', 'gap_bucket',
  'purchased_grade',   // Converted page only: its Class filter (core grade titles of the batch bought), 2026-11-25
] as const;
export type ListDim = (typeof LIST_DIMS)[number];

/** The filter chips shown in the "Add filter" menu, in this order */
export const FILTER_MENU: { key: ListDim; label: string; group: string }[] = ([
  { key: 'lead_source', label: 'Lead source', group: 'Lead' },
  { key: 'lead_stage', label: 'Lead Stage', group: 'Lead' },
  { key: 'class_group', label: 'Class', group: 'Lead' },
  { key: 'district', label: 'District', group: 'Lead' },
  { key: 'city', label: 'City', group: 'Lead' },
  { key: 'priority', label: 'Priority', group: 'Lead' },
  { key: 'lead_type', label: 'Lead Type', group: 'Lead' },
  { key: 'owner', label: 'Owner (sales staff)', group: 'Lead' },
  { key: 'ic_status', label: 'IC Status', group: 'Lead' },
  { key: 'ic_course', label: 'Interested course', group: 'Lead' },
  { key: 'lm_reason', label: 'LM Reason', group: 'Lead' },
  { key: 'call_reason', label: 'Last call reason', group: 'Lead' },
  { key: 'class_raw', label: 'Class (raw)', group: 'Lead' },
  { key: 'touch_point', label: 'Touch Point', group: 'Touch' },
  { key: 'source', label: 'Touch source', group: 'Touch' },
  { key: 'medium', label: 'Medium', group: 'Touch' },
  { key: 'campaign', label: 'Campaign', group: 'Touch' },
  { key: 'staff', label: 'Staff (touch)', group: 'Touch' },
] as { key: ListDim; label: string; group: string }[]).map((m) => ({ ...m, label: titleCase(m.label) }));
export const DIM_LABEL: Record<string, string> = { ...Object.fromEntries(FILTER_MENU.map((m) => [m.key, m.label])), purchased_grade: 'Class (purchased grade, Converted page)' };
Object.assign(DIM_LABEL, {
  ad_platform: 'Ad Platform', touch_bucket: 'Touches', first_touch_point: 'First Touch Point', last_touch_point: 'Last Touch Point',
  ad_set: 'Ad Set', ad_name: 'Ad', platform_id: 'Platform ID', gap_bucket: 'Gap bucket', paid: 'Paid / Organic', paid_touch: 'Paid touch',
  repeat: 'Repeat lead', pre_existing: 'Pre-existing customer',
});

export interface FilterState {
  from: string; to: string; preset: string; basis: Basis; compare: boolean;
  /** optional second window on the PAYMENT date; conversions are counted only for payments inside it */
  pay: boolean; pfrom: string; pto: string;
  converted: boolean; dups: boolean; paid?: 'paid' | 'organic';
  /** what a picked Class means: the Class on the Salesforce lead, or a class the lead's number paid for (2026-11-23) */
  classOn: 'lead' | 'bought';
  /** drop buyers whose purchased class differs from their lead class (all pages except Converted), 2026-11-25 */
  classMatch: boolean;
  /** "Show Foundation leads": only leads with "foundation" in a lead touch (2026-12-02) */
  foundation: boolean;
  lists: Partial<Record<ListDim, string[]>>;
  flags: Partial<Record<'hot' | 'supreme_hot' | 'relogged' | 'repeat' | 'pre_existing', '1' | '0'>>;
}

// ---------------------------------------------------------------- dates (IST)
const pad = (n: number) => String(n).padStart(2, '0');
export const fmtDate = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export function todayIST(): Date { const d = new Date(Date.now() + 5.5 * 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400e3);

export const PRESETS: { key: string; label: string; range: () => [string, string] }[] = [
  { key: 'today', label: 'Today', range: () => { const t = todayIST(); return [fmtDate(t), fmtDate(t)]; } },
  { key: 'yesterday', label: 'Yesterday', range: () => { const t = addDays(todayIST(), -1); return [fmtDate(t), fmtDate(t)]; } },
  // Last N days = the N days before today, today left out (as Metabase's "Previous N days", 2026-11-27)
  { key: '7d', label: 'Last 7 days', range: () => { const y = addDays(todayIST(), -1); return [fmtDate(addDays(y, -6)), fmtDate(y)]; } },
  { key: '30d', label: 'Last 30 days', range: () => { const y = addDays(todayIST(), -1); return [fmtDate(addDays(y, -29)), fmtDate(y)]; } },
  { key: '90d', label: 'Last 90 days', range: () => { const y = addDays(todayIST(), -1); return [fmtDate(addDays(y, -89)), fmtDate(y)]; } },
  { key: 'mtd', label: 'This month', range: () => { const t = todayIST(); return [fmtDate(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1))), fmtDate(t)]; } },
  { key: 'lastm', label: 'Last month', range: () => { const t = todayIST(); const s = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1)); const e = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 0)); return [fmtDate(s), fmtDate(e)]; } },
  { key: 'fy', label: 'This FY (Apr-Mar)', range: () => { const t = todayIST(); const y = t.getUTCMonth() >= 3 ? t.getUTCFullYear() : t.getUTCFullYear() - 1; return [fmtDate(new Date(Date.UTC(y, 3, 1))), fmtDate(t)]; } },
  { key: 'custom', label: 'Custom', range: () => { const t = todayIST(); return [fmtDate(addDays(t, -29)), fmtDate(t)]; } },
];

const STORAGE_KEY = 'lt-filters-v1';
/** each tab keeps its own filters and dates (2026-12-03): one saved filter set per page */
const tabKey = (pathname: string) => `${STORAGE_KEY}:${pathname.replace(/\/+$/, '') || '/'}`;
/** the query string this browser last used on a tab ('' = none yet: the page's defaults) */
export function savedTabSearch(pathname: string): string {
  try { return localStorage.getItem(tabKey(pathname)) ?? ''; } catch { return ''; }
}
// (2026-11-26) the single saved "Default" filter set per account (/auth/filter) is no longer read or offered: named filter views replace
// it. A bare URL opens with the browser's last filter set.

function parse(sp: URLSearchParams): FilterState {
  const preset = sp.get('preset') ?? '30d';
  const p = PRESETS.find((x) => x.key === preset) ?? PRESETS[3];
  const [df, dt] = p.range();
  const lists: FilterState['lists'] = {};
  for (const k of LIST_DIMS) { const v = sp.get(k); if (v) lists[k] = v.split(',').filter(Boolean).map(decodeListValue); }
  const flags: FilterState['flags'] = {};
  for (const k of ['hot', 'supreme_hot', 'relogged', 'repeat', 'pre_existing'] as const) { const v = sp.get(k); if (v === '1' || v === '0') flags[k] = v; }
  const paid = sp.get('paid');
  return {
    from: preset === 'custom' ? sp.get('from') ?? df : df,
    to: preset === 'custom' ? sp.get('to') ?? dt : dt,
    preset, basis: ((sp.get('basis') as Basis) === 'touch' ? 'touch' : 'created'), compare: sp.get('compare') === 'previous',
    pay: sp.get('pay') === '1', pfrom: sp.get('pfrom') ?? (preset === 'custom' ? sp.get('from') ?? df : df), pto: sp.get('pto') ?? (preset === 'custom' ? sp.get('to') ?? dt : dt),
    converted: sp.get('converted') === '1', dups: sp.get('dups') === '1',
    paid: paid === 'paid' || paid === 'organic' ? paid : undefined, lists, flags, classOn: sp.get('class_on') === 'bought' ? 'bought' : 'lead', classMatch: sp.get('class_match') === '1',
    foundation: sp.get('foundation') === '1',
  };
}

function serialize(f: FilterState): URLSearchParams {
  const sp = new URLSearchParams();
  sp.set('preset', f.preset);
  if (f.preset === 'custom') { sp.set('from', f.from); sp.set('to', f.to); }
  if (f.basis !== 'created') sp.set('basis', f.basis);
  if (f.compare) sp.set('compare', 'previous');
  if (f.pay) { sp.set('pay', '1'); sp.set('pfrom', f.pfrom); sp.set('pto', f.pto); }
  if (f.converted) sp.set('converted', '1');
  if (f.dups) sp.set('dups', '1');
  if (f.paid) sp.set('paid', f.paid);
  if (f.classOn === 'bought') sp.set('class_on', 'bought');
  if (f.classMatch) sp.set('class_match', '1');
  if (f.foundation) sp.set('foundation', '1');
  for (const [k, v] of Object.entries(f.lists)) if (v?.length) sp.set(k, v.map(encodeListValue).join(','));
  for (const [k, v] of Object.entries(f.flags)) if (v) sp.set(k, v);
  return sp;
}

/** Query params for the API (everything the filter parser understands) */
export function toApiParams(f: FilterState): Record<string, string> {
  const o: Record<string, string> = { from: f.from, to: f.to, basis: f.basis, compare: f.compare ? 'previous' : 'none' };
  if (f.pay) { o.pay = '1'; o.pfrom = f.pfrom; o.pto = f.pto; }
  if (f.converted) o.converted = '1';
  if (f.dups) o.dups = '1';
  if (f.paid) o.paid = f.paid;
  // sent only when it changes something (a Class is picked), so every other request keeps its cache key
  if (f.classOn === 'bought' && f.lists.class_group?.length) o.class_on = 'bought';
  if (f.classMatch) o.class_match = '1';
  if (f.foundation) o.foundation = '1';
  for (const [k, v] of Object.entries(f.lists)) if (v?.length) o[k] = v.map(encodeListValue).join(',');
  for (const [k, v] of Object.entries(f.flags)) if (v) o[k] = v;
  return o;
}

function useCommittedFilters() {
  const [sp, setSp] = useSearchParams();
  const { pathname } = useLocation();

  // sticky, per tab (user, 2026-12-03: a filter set on one tab does not carry across to the others): on a bare URL apply the filters
  // this browser last used on THIS tab
  useEffect(() => {
    const bare = [...sp.keys()].length === 0;
    if (bare) { const saved = savedTabSearch(pathname); if (saved) setSp(new URLSearchParams(saved), { replace: true }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  const f = useMemo(() => parse(sp), [sp]);
  useEffect(() => { try { localStorage.setItem(tabKey(pathname), serialize(f).toString()); } catch { /* ignore */ } }, [f, pathname]);

  const set = useCallback((patch: Partial<FilterState> | ((prev: FilterState) => FilterState)) => {
    setSp((prev) => {
      const cur = parse(prev);
      const next = typeof patch === 'function' ? patch(cur) : { ...cur, ...patch };
      return serialize(next);
    }, { replace: false });
  }, [setSp]);

  const setList = useCallback((dim: ListDim, values: string[]) => set((p) => ({ ...p, lists: { ...p.lists, [dim]: values.length ? values : undefined } })), [set]);
  /** cross-filter: clicking a chart bar toggles that value */
  const toggleValue = useCallback((dim: ListDim, value: string) => set((p) => {
    const cur = p.lists[dim] ?? [];
    const nxt = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
    return { ...p, lists: { ...p.lists, [dim]: nxt.length ? nxt : undefined } };
  }), [set]);
  const clearAll = useCallback(() => set((p) => ({ ...p, lists: {}, flags: {}, paid: undefined, converted: false, pay: false, classMatch: false, foundation: false })), [set]);
  /** the filter bar as a query string (what a named view stores), and applying one (a named view, 2026-11-26) */
  const currentQuery = serialize(f).toString();
  const applyQuery = useCallback((q: string) => setSp(new URLSearchParams(q), { replace: false }), [setSp]);

  const params = useMemo(() => toApiParams(f), [f]);
  const activeCount = countActive(f);
  return { f, set, setList, toggleValue, clearAll, params, activeCount, currentQuery, applyQuery };
}

const countActive = (f: FilterState) => Object.values(f.lists).filter((v) => v?.length).length + Object.values(f.flags).filter(Boolean).length + (f.paid ? 1 : 0) + (f.converted ? 1 : 0) + (f.pay ? 1 : 0) + (f.classMatch ? 1 : 0) + (f.foundation ? 1 : 0);

// ---------------------------------------------------------------- Apply button (user, 2026-12-02)
// Every click in the filter pane used to recalculate the whole tab at once (3 classes ticked = 3 calculations of 8-30 s). Inside the pane,
// changes now collect in a draft; the pages keep the applied filters until Apply. One Apply = one calculation for every change together.
type FilterPatch = Partial<FilterState> | ((prev: FilterState) => FilterState);
type FiltersApi = ReturnType<typeof useCommittedFilters>;
export type FilterDraftApi = FiltersApi & {
  /** how many pending changes (dates count once) */
  pending: number;
  apply: () => void; discard: () => void;
  /** apply the pending changes plus this one now (date presets, the basis switch: one click each) */
  setNow: (patch: Partial<FilterState>) => void;
};
const DraftCtx = createContext<FilterDraftApi | null>(null);
export const FilterDraftProvider = DraftCtx.Provider;

/** the applied filters on the pages; inside the filter pane (FilterDraftProvider) the pane's draft */
export function useFilters(): FiltersApi {
  const draft = useContext(DraftCtx);
  const committed = useCommittedFilters();
  return draft ?? committed;
}

/** what differs between the applied filters and the draft, one count per changed setting */
function countChanges(a: FilterState, b: FilterState): number {
  let n = 0;
  if (a.from !== b.from || a.to !== b.to || a.preset !== b.preset) n++;
  for (const k of ['basis', 'compare', 'converted', 'dups', 'paid', 'classOn', 'classMatch', 'foundation'] as const) if (a[k] !== b[k]) n++;
  if (a.pay !== b.pay || (b.pay && (a.pfrom !== b.pfrom || a.pto !== b.pto))) n++;
  const same = (x?: string[], y?: string[]) => JSON.stringify((x ?? []).slice().sort()) === JSON.stringify((y ?? []).slice().sort());
  for (const k of new Set([...Object.keys(a.lists), ...Object.keys(b.lists)])) if (!same(a.lists[k as ListDim], b.lists[k as ListDim])) n++;
  for (const k of new Set([...Object.keys(a.flags), ...Object.keys(b.flags)])) if ((a.flags as Record<string, string | undefined>)[k] !== (b.flags as Record<string, string | undefined>)[k]) n++;
  return n;
}

export function useFilterDraft(): FilterDraftApi {
  const c = useCommittedFilters();
  const [draft, setDraft] = useState<FilterState | null>(null);
  // anything applied from outside the pane (a chart click, a saved view, the browser's back button) starts the draft afresh
  useEffect(() => { setDraft(null); }, [c.currentQuery]);
  const cf = c.f;
  const set = useCallback((patch: FilterPatch) => setDraft((d) => { const cur = d ?? cf; return typeof patch === 'function' ? patch(cur) : { ...cur, ...patch }; }), [cf]);
  const setList = useCallback((dim: ListDim, values: string[]) => set((p) => ({ ...p, lists: { ...p.lists, [dim]: values.length ? values : undefined } })), [set]);
  const toggleValue = useCallback((dim: ListDim, value: string) => set((p) => {
    const cur = p.lists[dim] ?? []; const nxt = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
    return { ...p, lists: { ...p.lists, [dim]: nxt.length ? nxt : undefined } };
  }), [set]);
  const clearAll = useCallback(() => set((p) => ({ ...p, lists: {}, flags: {}, paid: undefined, converted: false, pay: false, classMatch: false, foundation: false })), [set]);
  const f = draft ?? cf;
  const pending = draft ? countChanges(cf, draft) : 0;
  const apply = useCallback(() => { if (draft && countChanges(cf, draft)) c.set(draft); setDraft(null); }, [draft, cf, c]);
  const discard = useCallback(() => setDraft(null), []);
  const setNow = useCallback((patch: Partial<FilterState>) => { c.set((cur) => ({ ...(draft ?? cur), ...patch })); setDraft(null); }, [draft, c]);
  return { ...c, f, set, setList, toggleValue, clearAll, activeCount: countActive(f), pending, apply, discard, setNow };
}
