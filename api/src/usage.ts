import type { Env } from './env';
import { withSql } from './db';
import { todayIST } from './filters';
import { presetRange } from './saved_filter';

/**
 * Which views people actually open (user, 2 Dec 2026: "pre-calculate what people actually open").
 * Every opening of a page view (Overview, Converted, Lead Call Analytics and its BDE check) adds one to app_auth.view_usage
 * (sql/073), per view, role and day. A date range that matches a preset for that day (Last 30 days, This month ...) is stored as
 * the preset (_rel=30d), so tomorrow's refresh asks for tomorrow's dates, not yesterday's. The refresh (index.ts warmTargets)
 * pre-calculates the most-opened views of the last 7 days after the defaults. Writes go to the database, never to KV.
 */
const USAGE_PATHS = /^\/api\/(overview|converted|calls|calls\/activity)$/;
const PRESETS = ['today', 'yesterday', '7d', '30d', '90d', 'mtd', 'lastm', 'fy'];
const DROP = new Set(['fresh', 'revalidate', '_n']);

type Ctx = { waitUntil(p: Promise<unknown>): void };

export function recordView(env: Env, ctx: Ctx, path: string, q: Record<string, string>, role: string): void {
  if (!USAGE_PATHS.test(path)) return;
  const o: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) if (!DROP.has(k) && v !== '') o[k] = v;
  const today = todayIST();
  const rel = PRESETS.find((p) => { const [f, t] = presetRange(p, today); return o.from === f && o.to === t; });
  if (rel) { delete o.from; delete o.to; o._rel = rel; }
  const query = new URLSearchParams(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))).toString();
  const r = role === 'bde' ? 'bde' : 'analyst';   // the warm-up roles: masked (bde) and full answers are stored apart
  ctx.waitUntil(withSql(env, ctx, (sql) => sql`
    INSERT INTO app_auth.view_usage (path, query, role, day, hits) VALUES (${path}, ${query}, ${r}, ${today}::date, 1)
    ON CONFLICT (path, query, role, day) DO UPDATE SET hits = app_auth.view_usage.hits + 1`).catch(() => undefined));
}

/** a stored view as the URL to ask for today (a preset gets today's dates) */
export function usageToUrl(path: string, query: string, today = todayIST()): string {
  const sp = new URLSearchParams(query);
  const rel = sp.get('_rel');
  if (rel) { const [f, t] = presetRange(rel, today); sp.delete('_rel'); sp.set('from', f); sp.set('to', t); }
  return `${path}?${sp.toString()}`;
}
