import { useSyncExternalStore } from 'react';

/**
 * The call filters of the Lead Call Analytics page (2026-11-28): which leads count (called or not) and which calls count.
 * They sit in the filter pane on that page only; kept per browser. DRAFT: the page's figures are still sample data.
 */
export type CallFilters = {
  /** lead = the leads in the filters and their calls after the touch or creation; call = every call dated in the range (2026-11-28) */
  basis: 'lead' | 'call';
  /** the Calls by filter was removed (2026-11-30): every Sales call counts */
  called: 'all' | 'called' | 'not_called' | 'connected';
  callType: 'all' | 'outgoing' | 'incoming' | 'missed';
  minTalk: '0' | '30' | '120';
  /** Enough effort (2026-11-30, the viewer decides): N calls made, or a connected call (any / 30 s+ / 2 min+; off = connecting does not count) */
  effCalls: '2' | '3' | '4' | '5' | 'off';
  effConn: 'any' | '30' | '120' | 'off';
  /** what counts as converted (2026-11-30): connected = a lead that paid AND connected (default); all = any lead that paid */
  convOn: 'connected' | 'all';
};
const KEY = 'lt-call-filters-v1';
const DEFAULTS: CallFilters = { basis: 'call', called: 'all', callType: 'all', minTalk: '0', effCalls: '3', effConn: 'any', convOn: 'connected' };

let state: CallFilters = (() => {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<CallFilters>) }; } catch { return DEFAULTS; }
})();
const listeners = new Set<() => void>();

export function setCallFilters(patch: Partial<CallFilters>): void {
  state = { ...state, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage blocked: keep it in memory */ }
  listeners.forEach((l) => l());
}

export function useCallFilters(): CallFilters {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => state, () => state);
}
