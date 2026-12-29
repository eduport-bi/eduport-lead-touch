import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { onAuthError } from '../lib/api';
import { AuthContext, authCall, type Account, type AuthStatus } from '../lib/auth';

/**
 * Password login (AUTH_MODE=password). Wraps the whole app:
 *  - no accounts yet  -> "create the first admin" screen (e-mail must be in ADMIN_EMAILS on the Worker)
 *  - no session       -> sign-in form
 *  - otherwise        -> children, with useAuth() giving the account + logout
 * Any API 401 later (expired session, password reset by an admin) drops back to the sign-in form.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<AuthStatus | null | 'error'>(null);

  const refresh = useCallback(async () => {
    try { setStatus(await authCall<AuthStatus>('/auth/status')); } catch { setStatus('error'); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => onAuthError((code) => { if (code === 401) setStatus((s) => (s && s !== 'error' ? { ...s, user: null } : s)); }), []);

  const logout = useCallback(async () => {
    await authCall('/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    qc.clear();
    setStatus((s) => (s && s !== 'error' ? { ...s, user: null } : s));
  }, [qc]);
  const signedIn = (u: Account) => { qc.clear(); setStatus((s) => (s && s !== 'error' ? { ...s, setup_required: false, user: u } : { mode: 'password', setup_required: false, user: u })); };

  if (status === null) return <Center><div className="py-6 text-center text-sm text-ink-3">Loading…</div></Center>;
  if (status === 'error') return <Center><div className="text-sm font-semibold">Cannot Reach the Server</div><p className="mt-1 text-xs text-ink-3">Check the connection and reload the page.</p><button className="btn btn-primary mt-4" onClick={refresh}>Retry</button></Center>;
  if (status.mode === 'password' && status.setup_required) return <Setup onDone={signedIn} />;
  if (status.mode === 'password' && !status.user) return <Login onDone={signedIn} icku={!!status.icku} />;
  return <AuthContext.Provider value={{ user: status.user, mode: status.mode, refresh, logout }}>{children}</AuthContext.Provider>;
}

function Center({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <div className="mb-5 flex items-center justify-center gap-2.5">
          <img src="/eduport-logo.png" alt="Eduport" className="h-11 w-11 rounded-full border border-line bg-white object-cover" />
          <div><div className="whitespace-nowrap text-xl font-semibold leading-tight tracking-tight text-accent">Eduport</div><div className="whitespace-nowrap text-[13px] font-medium leading-tight tracking-tight text-ink-3">Lead Touch Analytics</div></div>
        </div>
        <div className="card">{children}</div>
      </div>
    </div>
  );
}

// why an ICKU sign-in came back to the login page (/auth/callback adds ?signin=<code>)
const ICKU_MSG: Record<string, string> = {
  icku_no_account: 'Your EP number is not on any account here. Ask an admin to add it on the Access page.',
  icku_disabled: 'Your account is disabled. Ask an admin.',
  icku_no_ep: 'ICKU sent no EP number for you. Ask the ICKU admins.',
  icku_expired: 'The sign-in took too long. Try again.',
  icku_failed: 'Sign-in with ICKU did not complete. Try again.',
  icku_down: 'ICKU did not answer. Try again, or use your password.',
  icku_off: 'Sign-in with ICKU is not switched on yet. Use your password.',
};

// the ?signin=<code> the page was opened with (an ICKU sign-in that came back refused), read once at load
const SIGNIN_CODE = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('signin');

function Login({ onDone, icku }: { onDone: (u: Account) => void; icku: boolean }) {
  // read when the page loads (SIGNIN_CODE), then drop it from the address bar so a reload does not show it again. Reading and removing it
  // inside a state initializer lost the message: React may run an initializer twice, and the second run found the address already cleaned.
  const ickuErr = SIGNIN_CODE ? ICKU_MSG[SIGNIN_CODE] ?? ICKU_MSG.icku_failed! : null;
  useEffect(() => {
    const u = new URL(window.location.href);
    if (u.searchParams.has('signin')) { u.searchParams.delete('signin'); window.history.replaceState(null, '', u.pathname + u.search + u.hash); }
  }, []);
  // (2026-12-29, user: ICKU only) with ICKU set up, the page shows the ICKU button alone. The password form is still there for accounts
  // with no ICKU identity (the shared BI login): open the address with ?password at the end. Password sign-in itself is unchanged.
  const [pwOnly] = useState(() => new URLSearchParams(window.location.search).has('password'));
  const showPw = !icku || pwOnly;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await authCall<{ user: Account }>('/auth/login', { body: { email, password } }); onDone(r.user); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <Center>
      <div className="mb-4"><div className="text-sm font-semibold">Sign In</div><div className="text-xs text-ink-3">{showPw ? 'Use the e-mail and password your admin gave you' : 'Use your ICKU account'}</div></div>
      {ickuErr && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{ickuErr}</div>}
      {icku && !showPw && <>
        {/* a full-page visit, not a fetch: ICKU's sign-in page opens, then /auth/callback brings the person back signed in */}
        <a className="btn btn-primary w-full justify-center py-1.5" href="/auth/icku">Sign in with ICKU</a>
        <p className="mt-4 text-[11px] text-ink-3">Can't get in? Ask an admin to add your EP number on the Access page.</p>
      </>}
      {showPw && <><form className="space-y-3" onSubmit={submit}>
        <label className="block text-[11px] font-medium text-ink-3">E-mail<input className="input mt-1 w-full" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" placeholder="you@eduport.ai" /></label>
        <label className="block text-[11px] font-medium text-ink-3">Password<input className="input mt-1 w-full" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></label>
        {err && <div className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{err}</div>}
        <button className="btn btn-primary w-full justify-center py-1.5" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p className="mt-4 text-[11px] text-ink-3">Forgot the password? Ask an admin to set a new one on the Access page.</p></>}
    </Center>
  );
}

function Setup({ onDone }: { onDone: (u: Account) => void }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    if (password !== confirm) { setErr('Passwords do not match'); return; }
    setBusy(true);
    try { const r = await authCall<{ user: Account }>('/auth/setup', { body: { email, name, password } }); onDone(r.user); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <Center>
      <div className="mb-4"><div className="text-sm font-semibold">Create the First Admin Account</div><div className="text-xs text-ink-3">No accounts exist yet. This one-time step creates the admin who will add everyone else.</div></div>
      <form className="space-y-3" onSubmit={submit}>
        <label className="block text-[11px] font-medium text-ink-3">Admin e-mail<input className="input mt-1 w-full" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" placeholder="bi_team@eduport.ai" /></label>
        <label className="block text-[11px] font-medium text-ink-3">Name<input className="input mt-1 w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="BI Team" /></label>
        <label className="block text-[11px] font-medium text-ink-3">Password<input className="input mt-1 w-full" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
        <label className="block text-[11px] font-medium text-ink-3">Confirm password<input className="input mt-1 w-full" type="password" required minLength={8} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" /></label>
        <div className="text-[11px] text-ink-3">At least 8 characters with letters and a number.</div>
        {err && <div className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{err}</div>}
        <button className="btn btn-primary w-full justify-center py-1.5" disabled={busy}>{busy ? 'Creating…' : 'Create admin account'}</button>
      </form>
    </Center>
  );
}
