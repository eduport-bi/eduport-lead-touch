import { useEffect, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { generatePassword, useAuth } from '../lib/auth';
import { fmtDateTime, fmtInt } from '../lib/format';
import { api, fmtDay, parseLeadFile, type AgentRow, type Overview, type ParsedFile } from '../lib/calling';
import { ErrorNote, Icon, PageHeader, Skeleton } from '../components/ui';

/** Calling planner, head view (Admin / Manager): task analysis, member analysis, members and the lead upload. The members
 *  themselves sign in on /caller (src/caller/CallerApp.tsx). BDE dashboard accounts do not see this page. */
export default function Calling() {
  const { user } = useAuth();
  return user?.role === 'bde' ? <Navigate to="/" replace /> : <CallingHead />;
}

const Bar = ({ done, total }: { done: number; total: number }) => (
  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink/10"><div className="h-full rounded-full bg-accent" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
);
const Stat = ({ value, label, sub }: { value: string; label: string; sub?: string }) => (
  <div className="card !p-3"><div className="text-2xl font-semibold tabular-nums tracking-tight">{value}</div><div className="mt-0.5 text-xs text-ink-2">{label}</div>{sub && <div className="text-[11px] text-ink-3">{sub}</div>}</div>
);

// ================================================================ head
function CallingHead() {
  const [o, setO] = useState<Overview | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [fresh, setFresh] = useState(''); const [fu, setFu] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try { const d = await api.overview(); setO(d); setFresh(String(d.settings.fresh_per_day)); setFu(String(d.settings.followup_per_day)); setErr(null); }
    catch (e) { setErr(e); }
  };
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, []);

  const saveLimits = async () => {
    setBusy(true);
    try { await api.saveSettings({ fresh_per_day: Number(fresh), followup_per_day: Number(fu) }); setMsg('Limits saved. They apply from the next list top-up.'); await load(); }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };
  const distribute = async () => {
    setBusy(true);
    try { const r = await api.distribute(); setMsg(r.added ? `${fmtInt(r.added)} tasks added to today's lists.` : 'Every member already has a full list for today (or there is nothing to give).'); await load(); }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };

  if (err && !o) return <ErrorNote error={err} onRetry={load} />;
  if (!o) return <div className="grid gap-3 md:grid-cols-4">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>;

  const t = o.members.reduce((a, m) => ({ f: a.f + m.fresh, fd: a.fd + m.fresh_done, u: a.u + m.followups, ud: a.ud + m.followups_done, c: a.c + m.calls, cn: a.cn + m.connected }), { f: 0, fd: 0, u: 0, ud: 0, c: 0, cn: 0 });
  return (
    <div className="space-y-4">
      <PageHeader title="Calling" subtitle={`${fmtDay(o.day)} · ${o.members.length} active members · ${o.settings.fresh_per_day} fresh calls + ${o.settings.followup_per_day} follow-ups each per day`} />

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Task analysis</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat value={`${fmtInt(t.fd)} / ${fmtInt(t.f)}`} label="Fresh calls done today" />
          <Stat value={`${fmtInt(t.ud)} / ${fmtInt(t.u)}`} label="Follow-ups done today" />
          <Stat value={fmtInt(t.f + t.u - t.fd - t.ud)} label="Tasks pending today" sub={`${fmtInt(t.c)} calls · ${fmtInt(t.cn)} connected`} />
          <Stat value={fmtInt(o.counts.pool)} label="Fresh leads not given yet" />
          <Stat value={fmtInt(o.counts.followups_due)} label="Follow-ups due" sub={`${fmtInt(o.counts.retry_waiting)} waiting for a 2nd try`} />
          <Stat value={fmtInt(o.counts.interested)} label="Interested" sub={`${fmtInt(o.counts.closed)} closed of ${fmtInt(o.counts.total)}`} />
        </div>
        <div className="card flex flex-wrap items-end gap-3">
          <label className="text-xs font-medium text-ink-2">Fresh calls per member per day
            <input type="number" min={0} max={500} className="input mt-1 block w-40 !py-1.5 !text-sm" value={fresh} onChange={(e) => setFresh(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-ink-2">Follow-ups per member per day
            <input type="number" min={0} max={500} className="input mt-1 block w-40 !py-1.5 !text-sm" value={fu} onChange={(e) => setFu(e.target.value)} />
          </label>
          <button className="btn !py-1.5" disabled={busy} onClick={saveLimits}>Save limits</button>
          <button className="btn btn-primary !py-1.5" disabled={busy} onClick={distribute}>Distribute today's tasks</button>
          {msg && <span className="text-xs text-ink-2">{msg}</span>}
          <p className="w-full text-[11px] text-ink-3">Each member's list also fills itself when they open it. Distribute shares the new leads in turns, so a small pool is split evenly.</p>
        </div>
      </section>

      <section className="card">
        <h2 className="mb-2 text-sm font-semibold text-ink">Member analysis</h2>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr>{['Member', 'Fresh today', 'Follow-ups today', 'Calls today', 'Connected today', 'Interested', 'Follow-up', 'Not interested', 'Disqualified', 'Not connected', 'Done today'].map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
            <tbody>
              {o.members.map((m) => { const tot = m.fresh + m.followups, done = m.fresh_done + m.followups_done; return (
                <tr key={m.id}>
                  <td className="td font-medium">{m.name || m.username}</td>
                  <td className="td">{m.fresh_done} / {m.fresh}</td><td className="td">{m.followups_done} / {m.followups}</td>
                  <td className="td">{m.calls}</td><td className="td">{m.connected}</td>
                  <td className="td">{m.interested}</td><td className="td">{m.followup}</td><td className="td">{m.not_interested}</td><td className="td">{m.disqualified}</td><td className="td">{m.not_connected}</td>
                  <td className="td w-32">{tot ? Math.round((done / tot) * 100) : 0}%<Bar done={done} total={tot} /></td>
                </tr>); })}
              {!o.members.length && <tr><td className="td text-ink-3" colSpan={11}>No members yet: add them under Members below.</td></tr>}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[11px] text-ink-3">Today columns: done / given. Interested to Not connected: all leads each member holds at that stage.</p>
      </section>

      <Members onChange={load} />
      <Upload onDone={load} uploads={o.uploads} />
    </div>
  );
}

function Upload({ onDone, uploads }: { onDone: () => void; uploads: Overview['uploads'] }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; parsed: ParsedFile } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [prog, setProg] = useState<{ sent: number; total: number } | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const pick = async (f: File) => {
    setErr(null); setResult(null); setFile(null);
    try { const parsed = await parseLeadFile(f); if (!parsed.rows.length) throw new Error('The file has no lead rows'); setFile({ name: f.name, parsed }); }
    catch (e) { setErr((e as Error).message); }
  };
  const send = async () => {
    if (!file) return;
    const rows = file.parsed.rows, CHUNK = 2000;
    const sum = { added: 0, dup_file: 0, dup_existing: 0, invalid: 0 };
    let sent = 0;
    setErr(null); setProg({ sent: 0, total: rows.length });
    try {
      const { id } = await api.startUpload(file.name);
      for (let i = 0; i < rows.length; i += CHUNK) {
        const r = await api.uploadRows(id, rows.slice(i, i + CHUNK));
        sum.added += r.added; sum.dup_file += r.dup_file; sum.dup_existing += r.dup_existing; sum.invalid += r.invalid;
        sent = Math.min(i + CHUNK, rows.length); setProg({ sent, total: rows.length });
      }
      setResult(`Added ${fmtInt(sum.added)} new leads.` + (sum.dup_file ? ` Skipped ${fmtInt(sum.dup_file)} repeated in the file.` : '') + (sum.dup_existing ? ` Skipped ${fmtInt(sum.dup_existing)} already in the system.` : '') + (sum.invalid ? ` Skipped ${fmtInt(sum.invalid)} without a valid number.` : ''));
      setFile(null); onDone();
    } catch (e) { setErr(`${(e as Error).message}${sent ? ' - rows sent before the error are saved; upload the file again to add the rest (duplicates are skipped)' : ''}`); }
    finally { setProg(null); }
  };

  const c = file?.parsed.columns;
  return (
    <section className="card space-y-3">
      <h2 className="text-sm font-semibold text-ink">Upload leads</h2>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-line p-4" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) pick(f); }}>
        <button className="btn" onClick={() => fileRef.current?.click()} disabled={!!prog}><Icon.Plus /> Choose a CSV or Excel file</button>
        <span className="text-xs text-ink-3">or drop it here · first row = column names: name, number, alternate number, school (other columns are kept)</span>
        <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ''; }} />
      </div>
      {file && c && (
        <div className="rounded-xl bg-surface-2 p-3 text-xs">
          <div className="font-semibold text-ink">{file.name} · {fmtInt(file.parsed.rows.length)} rows</div>
          <div className="mt-1 text-ink-2">Number: <b>{c.phone}</b> · Alternate: <b>{c.alt ?? 'none'}</b> · Name: <b>{c.name ?? 'none'}</b> · School: <b>{c.school ?? 'none'}</b>{c.extra.length ? <> · Also kept: {c.extra.join(', ')}</> : null}</div>
          <div className="mt-2 flex gap-2"><button className="btn btn-primary" disabled={!!prog} onClick={send}>Upload {fmtInt(file.parsed.rows.length)} rows</button><button className="btn" disabled={!!prog} onClick={() => setFile(null)}>Cancel</button></div>
        </div>
      )}
      {prog && <div className="text-xs text-ink-2">Uploading… {fmtInt(prog.sent)} of {fmtInt(prog.total)} rows<Bar done={prog.sent} total={prog.total} /></div>}
      {result && <div className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{result} Press "Distribute today's tasks" to hand them out now.</div>}
      {err && <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700">{err}</div>}
      <p className="text-[11px] text-ink-3">Only unique leads are added: a number already in the file, or already in the system (as any lead's number), is skipped.</p>
      {uploads.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr>{['File', 'Uploaded', 'By', 'Rows', 'Added', 'Repeated in file', 'Already in system', 'No valid number'].map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
            <tbody>{uploads.map((u) => (
              <tr key={u.id}><td className="td">{u.file_name || '–'}</td><td className="td">{fmtDateTime(u.uploaded_at)}</td><td className="td">{u.uploaded_by}</td><td className="td">{fmtInt(u.rows_total)}</td><td className="td font-semibold">{fmtInt(u.added)}</td><td className="td">{fmtInt(u.dup_file)}</td><td className="td">{fmtInt(u.dup_existing)}</td><td className="td">{fmtInt(u.invalid)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Members({ onChange }: { onChange: () => void }) {
  const [rows, setRows] = useState<AgentRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState<{ id: number | null; username: string; name: string; password: string } | null>(null);
  const [shown, setShown] = useState<{ who: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const link = `${location.origin}/caller`;
  const load = async () => { try { setRows(await api.agents()); setErr(null); } catch (e) { setErr((e as Error).message); } };
  useEffect(() => { load(); }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); if (!form) return; setErr(null);
    try {
      if (form.id === null) await api.addAgent({ username: form.username.trim(), name: form.name.trim(), password: form.password });
      else await api.patchAgent(form.id, { password: form.password });
      setShown({ who: form.name || form.username, password: form.password }); setForm(null); await load(); onChange();
    } catch (x) { setErr((x as Error).message); }
  };
  const toggle = async (a: AgentRow) => {
    if (a.is_active && !confirm(`Disable ${a.name || a.username}? They are signed out and get no new tasks. Their leads stay with them.`)) return;
    try { await api.patchAgent(a.id, { is_active: !a.is_active }); await load(); onChange(); } catch (x) { setErr((x as Error).message); }
  };
  const copy = async () => { try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* shown as text */ } };

  return (
    <section className="card space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink">Members</h2>
        <button className="btn btn-primary" onClick={() => { setShown(null); setForm({ id: null, username: '', name: '', password: generatePassword() }); }}><Icon.Plus /> Add member</button>
      </div>
      <p className="text-xs text-ink-2">Members sign in at <b className="select-all">{link}</b> <button className="text-accent underline" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>: they pick their name, type the password and stay signed in until they log out. Forgot the password? Set a new one here.</p>
      {form && (
        <form className="flex flex-wrap items-end gap-2 rounded-xl bg-surface-2 p-3" onSubmit={save}>
          {form.id === null && <>
            <label className="text-xs font-medium text-ink-2">Name<input className="input mt-1 block w-44 !py-1.5 !text-sm" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Shown in the login list" /></label>
            <label className="text-xs font-medium text-ink-2">Username<input className="input mt-1 block w-36 !py-1.5 !text-sm" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required /></label>
          </>}
          {form.id !== null && <span className="pb-2 text-sm font-semibold">New password for {form.name}</span>}
          <label className="text-xs font-medium text-ink-2">Password<input className="input mt-1 block w-40 !py-1.5 !text-sm" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required /></label>
          <button className="btn btn-primary !py-1.5">{form.id === null ? 'Add member' : 'Set password'}</button>
          <button type="button" className="btn !py-1.5" onClick={() => setForm(null)}>Cancel</button>
          <p className="w-full text-[11px] text-ink-3">At least 8 characters with letters and a number. Give it to the member; it is not shown again.</p>
        </form>
      )}
      {shown && <div className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">Password for <b>{shown.who}</b>: <b className="select-all">{shown.password}</b> <button className="ml-2 underline" onClick={() => setShown(null)}>hide</button></div>}
      {err && <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700">{err}</div>}
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead><tr>{['Name', 'Username', 'Status', 'Last sign-in', 'Signed-in devices', ''].map((h, i) => <th key={i} className="th">{h}</th>)}</tr></thead>
          <tbody>
            {(rows ?? []).map((a) => (
              <tr key={a.id} className={a.is_active ? '' : 'opacity-50'}>
                <td className="td font-medium">{a.name || '–'}</td><td className="td">{a.username}</td><td className="td">{a.is_active ? 'Active' : 'Disabled'}</td>
                <td className="td">{fmtDateTime(a.last_login_at)}</td><td className="td">{a.signed_in}</td>
                <td className="td text-right">
                  {a.is_active && <button className="btn mr-1" onClick={() => { setShown(null); setForm({ id: a.id, username: a.username, name: a.name || a.username, password: generatePassword() }); }}>Set new password</button>}
                  <button className="btn" onClick={() => toggle(a)}>{a.is_active ? 'Disable' : 'Enable'}</button>
                </td>
              </tr>
            ))}
            {rows && !rows.length && <tr><td className="td text-ink-3" colSpan={6}>No members yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
