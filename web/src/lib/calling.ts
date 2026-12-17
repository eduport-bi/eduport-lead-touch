import { authCall } from './auth';

/** Calling planner (api/src/routes/calling.ts, sql/082) */
export type LeadStatus = 'new' | 'fresh' | 'retry' | 'interested' | 'followup' | 'not_interested' | 'disqualified' | 'not_connected';
export type TaskKind = 'fresh' | 'retry' | 'followup';
export type CallResult = 'not_connected' | 'interested' | 'followup' | 'not_interested' | 'disqualified';

export const STATUS_LABEL: Record<LeadStatus, string> = {
  new: 'Not given yet', fresh: 'Fresh', retry: 'Second try', interested: 'Interested', followup: 'Follow-up',
  not_interested: 'Not interested', disqualified: 'Disqualified', not_connected: 'Not connected',
};
export const CLOSED: LeadStatus[] = ['not_interested', 'disqualified', 'not_connected'];

export interface Settings { fresh_per_day: number; followup_per_day: number; retry_hour: number }
export interface MemberRow {
  id: number; name: string; username: string; fresh: number; fresh_done: number; followups: number; followups_done: number; calls: number; connected: number;
  interested: number; followup: number; not_interested: number; disqualified: number; not_connected: number;
}
export interface UploadRow { id: number; file_name: string; uploaded_by: string; uploaded_at: string; rows_total: number; added: number; dup_file: number; dup_existing: number; invalid: number }
export interface Overview {
  day: string; settings: Settings;
  counts: { pool: number; followups_due: number; retry_waiting: number; interested: number; closed: number; total: number };
  members: MemberRow[]; uploads: UploadRow[];
}
export interface Task {
  lead_id: number; kind: TaskKind; done: boolean; outcome: string | null; name: string; school: string; extra: Record<string, string>;
  status: LeadStatus; due_date: string | null; retry_after: string | null; locked: boolean; number: string | null;
}
export interface MyDay { day: string; settings: Settings; tasks: Task[] }
export interface LeadDetail {
  lead: { id: number; name: string; school: string; extra: Record<string, string>; status: LeadStatus; owner: string | null; due_date: string | null; retry_after: string | null; nc_count: number; reason: string | null };
  numbers: { id: number; number: string; is_primary: boolean }[];
  events: { at: string; actor: string; action: string; detail: string | null }[];
  task: { kind: TaskKind; done: boolean; outcome: string | null } | null;
}

export const api = {
  overview: () => authCall<Overview>('/calling/overview'),
  saveSettings: (s: { fresh_per_day: number; followup_per_day: number }) => authCall('/calling/settings', { method: 'PUT', body: s }),
  distribute: () => authCall<{ added: number }>('/calling/distribute', { method: 'POST' }),
  startUpload: (file_name: string) => authCall<{ id: number }>('/calling/uploads', { body: { file_name } }),
  uploadRows: (id: number, rows: LeadRow[]) => authCall<{ added: number; dup_file: number; dup_existing: number; invalid: number }>(`/calling/uploads/${id}/rows`, { body: { rows } }),
  agents: () => authCall<AgentRow[]>('/calling/agents'),
  addAgent: (a: { username: string; name: string; password: string }) => authCall<{ id: number }>('/calling/agents', { body: a }),
  patchAgent: (id: number, body: { name?: string; password?: string; is_active?: boolean }) => authCall(`/calling/agents/${id}`, { method: 'PATCH', body }),
};

/** the member sign-in (/caller, api/src/routes/caller.ts) */
export interface Agent { id: number; username: string; name: string }
export const callerApi = {
  names: () => authCall<{ username: string; name: string }[]>('/caller/names'),
  status: () => authCall<{ agent: Agent | null }>('/caller/status'),
  login: (username: string, password: string) => authCall<{ agent: Agent }>('/caller/login', { body: { username, password } }),
  logout: () => authCall('/caller/logout', { body: {} }),
  day: () => authCall<MyDay>('/caller/day'),
};

/** a lead's routes: '/caller' for a member (own leads), '/calling' for the head */
export type LeadBase = '/caller' | '/calling';
export const leadApi = (base: LeadBase) => ({
  lead: (id: number) => authCall<LeadDetail>(`${base}/leads/${id}`),
  outcome: (id: number, body: { result: CallResult; date?: string | null; reason?: string | null; note?: string | null }) => authCall<{ label: string }>(`${base}/leads/${id}/outcome`, { body }),
  addNumber: (id: number, number: string, primary: boolean) => authCall(`${base}/leads/${id}/numbers`, { body: { number, primary } }),
  setPrimary: (id: number, number_id: number) => authCall(`${base}/leads/${id}/primary`, { body: { number_id } }),
});
export interface AgentRow { id: number; username: string; name: string; is_active: boolean; last_login_at: string | null; password_set_at: string; created_at: string; created_by: string | null; signed_in: number }

// ---------------------------------------------------------------- dates (IST calendar days as YYYY-MM-DD)
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
export const fmtDay = (day: string | null | undefined) => (day ? new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : '–');
export const fmtTime = (ts: string | null | undefined) => (ts ? new Date(ts).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');

// ---------------------------------------------------------------- lead file (CSV or Excel)
export interface LeadRow { name: string; phone: string; alt: string; school: string; extra: Record<string, string> }
export interface ParsedFile { rows: LeadRow[]; columns: { name: string | null; phone: string; alt: string | null; school: string | null; extra: string[] } }

/** Reads the first sheet; the header row names the columns. Name, number, alternate number and school are found by their
 *  header; every other column is kept with the lead (class, district, ...). Throws when no number column is found. */
export async function parseLeadFile(file: File): Promise<ParsedFile> {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]!];
  if (!sheet) throw new Error('The file has no sheet');
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: true, blankrows: false });
  const text = (v: unknown) => (v == null ? '' : typeof v === 'number' ? String(Math.round(v) === v ? v : v) : String(v)).trim();
  const header = (grid[0] ?? []).map(text);
  const h = header.map((x) => x.toLowerCase());
  const ia = h.findIndex((x) => /alt|alternate|secondary|other (num|phone|mob)|parent|guardian/.test(x));
  const ip = h.findIndex((x, i) => i !== ia && /phone|mobile|number|\bnum\b|contact|whatsapp/.test(x));
  const is = h.findIndex((x) => /school|institution|college/.test(x));
  const iN = h.findIndex((x, i) => i !== is && /name/.test(x));
  if (ip < 0) throw new Error('No phone number column found: the first row should have a header such as "Number" or "Phone"');
  const used = new Set([ia, ip, is, iN]);
  const extraIdx = header.map((_, i) => i).filter((i) => !used.has(i) && header[i]);
  const rows: LeadRow[] = [];
  for (const r of grid.slice(1)) {
    const cells = r.map(text);
    if (!cells.some(Boolean)) continue;
    const extra: Record<string, string> = {};
    for (const i of extraIdx) if (cells[i]) extra[header[i]!.slice(0, 80)] = cells[i]!.slice(0, 300);
    rows.push({ name: (iN >= 0 ? cells[iN] ?? '' : '').slice(0, 300), phone: (cells[ip] ?? '').slice(0, 300), alt: (ia >= 0 ? cells[ia] ?? '' : '').slice(0, 300), school: (is >= 0 ? cells[is] ?? '' : '').slice(0, 300), extra });
  }
  return { rows, columns: { name: iN >= 0 ? header[iN]! : null, phone: header[ip]!, alt: ia >= 0 ? header[ia]! : null, school: is >= 0 ? header[is]! : null, extra: extraIdx.map((i) => header[i]!) } };
}
