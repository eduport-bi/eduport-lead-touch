import { useEffect, useState } from 'react';
import { callerApi, fmtDay, fmtTime, type Agent, type MyDay, type Task } from '../lib/calling';
import { CallingLead } from '../components/CallingLead';
import { ErrorNote, PageHeader, Skeleton } from '../components/ui';

/**
 * /caller: the calling members' own app (sql/083, api/src/routes/caller.ts), outside the dashboard login. A member picks their
 * name from the list (the last name used is picked already), types the password and stays signed in until Log out.
 */
const LAST = 'lt-caller-username';
const Bar = ({ done, total }: { done: number; total: number }) => (
  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink/10"><div className="h-full rounded-full bg-accent" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
);

export default function CallerApp() {
  const [agent, setAgent] = useState<Agent | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const check = async () => { try { setAgent((await callerApi.status()).agent); setErr(null); } catch (e) { setErr((e as Error).message); } };
  useEffect(() => { check(); }, []);
  const logout = async () => { await callerApi.logout().catch(() => undefined); setAgent(null); };

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2.5">
        <div className="flex items-center gap-2">
          <img src="/eduport-logo.png" alt="Eduport" className="h-8 w-8 rounded-full border border-line bg-white object-cover" />
          <span className="text-base font-semibold tracking-tight text-accent">Eduport calls</span>
        </div>
        {agent && <button className="btn !py-1.5" onClick={logout}>Log out</button>}
      </header>
      <main className="px-4 pb-10 pt-4">
        {err && agent === undefined ? <ErrorNote error={err} onRetry={check} />
          : agent === undefined ? <Skeleton className="mx-auto h-40 max-w-sm" />
          : agent === null ? <Login onDone={setAgent} />
          : <MyCalls agent={agent} onSignedOut={() => setAgent(null)} />}
      </main>
    </div>
  );
}

function Login({ onDone }: { onDone: (a: Agent) => void }) {
  const [names, setNames] = useState<{ username: string; name: string }[] | null>(null);
  const [username, setUsername] = useState(() => { try { return localStorage.getItem(LAST) ?? ''; } catch { return ''; } });
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { callerApi.names().then(setNames).catch((e) => setErr((e as Error).message)); }, []);
  useEffect(() => { if (names && !names.some((n) => n.username === username)) setUsername(''); }, [names]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await callerApi.login(username, password);
      try { localStorage.setItem(LAST, username); } catch { /* private mode */ }
      onDone(r.agent);
    } catch (x) { setErr((x as Error).message); setPassword(''); } finally { setBusy(false); }
  };
  return (
    <form className="card mx-auto mt-6 max-w-sm space-y-3" onSubmit={submit}>
      <h1 className="text-lg font-semibold">Sign in</h1>
      <label className="block text-xs font-medium text-ink-2" htmlFor="who">Your name
        <select id="who" className="input mt-1 block w-full !py-2.5 !text-base" value={username} onChange={(e) => setUsername(e.target.value)} required>
          <option value="" disabled>{names ? 'Pick your name' : 'Loading…'}</option>
          {(names ?? []).map((n) => <option key={n.username} value={n.username}>{n.name ? `${n.name} (${n.username})` : n.username}</option>)}
        </select>
      </label>
      <label className="block text-xs font-medium text-ink-2" htmlFor="pw">Password
        <input id="pw" type="password" autoComplete="current-password" className="input mt-1 block w-full !py-2.5 !text-base" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus={!!username} />
      </label>
      {err && <p className="text-xs text-red-600">{err}</p>}
      <button className="btn btn-primary w-full justify-center !py-2.5 !text-sm" disabled={busy || !username || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
      <p className="text-[11px] text-ink-3">You stay signed in on this device until you log out. Forgot the password? Ask the BI team to set a new one.</p>
    </form>
  );
}

function MyCalls({ agent, onSignedOut }: { agent: Agent; onSignedOut: () => void }) {
  const [d, setD] = useState<MyDay | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState<number | null>(null);
  const load = async () => {
    try { setD(await callerApi.day()); setErr(null); }
    catch (e) { if ((e as { status?: number }).status === 401) onSignedOut(); else setErr(e); }
  };
  useEffect(() => { load(); const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 120_000); return () => clearInterval(t); }, []);

  if (err && !d) return <ErrorNote error={err} onRetry={load} />;
  if (!d) return <div className="space-y-3">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>;

  const fresh = d.tasks.filter((t) => t.kind !== 'followup'), fus = d.tasks.filter((t) => t.kind === 'followup');
  const done = (l: Task[]) => l.filter((t) => t.done).length;
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title={`${agent.name || agent.username}'s calls`} subtitle={fmtDay(d.day)} right={<button className="btn !py-1.5" onClick={load}>Refresh</button>} />
      <div className="grid grid-cols-2 gap-3">
        <div className="card !p-3"><div className="text-2xl font-semibold tabular-nums">{done(fresh)} <span className="text-base text-ink-3">/ {fresh.length}</span></div><div className="text-xs text-ink-2">Fresh calls</div><Bar done={done(fresh)} total={fresh.length} /></div>
        <div className="card !p-3"><div className="text-2xl font-semibold tabular-nums">{done(fus)} <span className="text-base text-ink-3">/ {fus.length}</span></div><div className="text-xs text-ink-2">Follow-ups</div><Bar done={done(fus)} total={fus.length} /></div>
      </div>
      <TaskList title="Fresh calls" note="new leads and second tries" tasks={fresh} onOpen={setOpen} />
      <TaskList title="Follow-ups" tasks={fus} onOpen={setOpen} />
      {open !== null && <CallingLead id={open} today={d.day} base="/caller" onClose={() => { setOpen(null); load(); }} onSaved={load} />}
    </div>
  );
}

function TaskList({ title, note, tasks, onOpen }: { title: string; note?: string; tasks: Task[]; onOpen: (id: number) => void }) {
  return (
    <section>
      <h2 className="mb-2 flex flex-wrap items-baseline gap-2 text-sm font-semibold text-ink">{title}<span className="text-xs font-normal text-ink-3">{tasks.filter((t) => t.done).length} of {tasks.length} done{note ? ` · ${note}` : ''}</span></h2>
      <div className="space-y-2">
        {tasks.map((t) => {
          const sub = t.kind === 'followup' ? `Follow-up due ${fmtDay(t.due_date)}` : t.kind === 'retry' ? 'Not connected yesterday · second try' : Object.entries(t.extra ?? {}).slice(0, 2).map(([k, v]) => `${k} ${v}`).join(' · ') || 'New lead';
          return (
            <div key={t.lead_id} className={`card flex items-center justify-between gap-3 !p-3 ${t.done ? 'opacity-60' : ''}`}>
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{t.name || 'No name'}</div>
                <div className="truncate text-xs text-ink-2">{[t.number, t.school].filter(Boolean).join(' · ')}</div>
                <div className="truncate text-xs text-ink-3">{sub}</div>
                {t.done && t.outcome && <div className="text-xs font-medium text-accent">Done · {t.outcome}</div>}
                {t.locked && <div className="text-xs font-medium text-amber-700">Opens at {fmtTime(t.retry_after)}</div>}
              </div>
              <button className={`btn shrink-0 !px-4 !py-2 !text-sm ${t.done ? '' : 'btn-primary'}`} onClick={() => onOpen(t.lead_id)}>{t.done ? 'View' : 'Call'}</button>
            </div>
          );
        })}
        {!tasks.length && <p className="py-3 text-xs text-ink-3">Nothing here today.</p>}
      </div>
    </section>
  );
}
