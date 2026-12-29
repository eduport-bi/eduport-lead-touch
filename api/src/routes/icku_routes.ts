import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { withSql } from '../db';
import { startSession, type Account } from '../auth';
import { finishSignIn, ickuSettings, normalizeEp, startSignIn, type IckuTx } from '../icku';

/**
 * Sign in with ICKU (2026-12-29), outside /api because the callback registered with ICKU is <app>/auth/callback
 * (wrangler.toml run_worker_first lists /auth/*, so these never reach the page assets).
 *   GET /auth/icku      -> ICKU's sign-in page (the values to check on the way back go in a 10-minute HttpOnly cookie on /auth)
 *   GET /auth/callback  -> ICKU sends the person back; the EP number it gives must be on an active account (app_auth.users.employee_number),
 *                          then the same session cookie as a password sign-in is set and the person lands on the dashboard.
 * Every failure lands on the login page with ?signin=<code>; the page says what to do. No account is ever created here: an admin adds the
 * EP number to an account on the Access page first.
 */
export const ickuRoutes = new Hono<AppEnv>();
const TX = 'lt_icku_tx';
const txOpts = (c: { req: { url: string } }) => ({ httpOnly: true, secure: new URL(c.req.url).protocol === 'https:', sameSite: 'Lax' as const, path: '/auth', maxAge: 600 });
const back = (code: string) => `/?signin=${encodeURIComponent(code)}`;

ickuRoutes.use('/auth/*', async (c, next) => { c.header('Cache-Control', 'no-store'); c.header('Referrer-Policy', 'same-origin'); await next(); });

ickuRoutes.get('/auth/icku', async (c) => {
  const s = ickuSettings(c.env, new URL(c.req.url).origin);
  if (c.env.AUTH_MODE === 'none' || !s) return c.redirect(back('icku_off'));
  try {
    const { url, tx } = await startSignIn(s);
    setCookie(c, TX, encodeURIComponent(JSON.stringify(tx)), txOpts(c));
    return c.redirect(url);
  } catch (e) {
    console.error('ICKU start failed:', e instanceof Error ? e.message : String(e));
    return c.redirect(back('icku_down'));
  }
});

ickuRoutes.get('/auth/callback', async (c) => {
  const s = ickuSettings(c.env, new URL(c.req.url).origin);
  if (c.env.AUTH_MODE === 'none' || !s) return c.redirect(back('icku_off'));
  const raw = getCookie(c, TX);
  deleteCookie(c, TX, { path: '/auth' });
  let who: Awaited<ReturnType<typeof finishSignIn>>;
  try {
    if (!raw) return c.redirect(back('icku_expired'));
    who = await finishSignIn(s, new URL(c.req.url).search, JSON.parse(decodeURIComponent(raw)) as IckuTx);
  } catch (e) {
    const err = e as { error?: string; code?: string; name?: string; message?: string };
    console.error('ICKU sign-in failed:', err?.error || err?.code || err?.name || 'error', err?.message || '');
    return c.redirect(back('icku_failed'));
  }
  const ep = normalizeEp(who.employeeNumber);
  if (!ep) return c.redirect(back('icku_no_ep'));
  return withSql(c.env, c.executionCtx, async (sql) => {
    // now(): Hyperdrive caches plain SELECTs for 60 s, and an account just linked or disabled must count at once
    const [u] = await sql<Account[]>`SELECT id::int AS id, email, name, role, is_active FROM app_auth.users WHERE employee_number = ${ep} AND created_at <= now()`;
    if (!u || !u.is_active) {
      await sql`INSERT INTO app_auth.audit (actor, action, target, detail) VALUES (${ep}, 'icku_refused', ${u?.email ?? ep}, ${u ? 'account disabled' : `no account with this EP number${who.name ? ` (${who.name})` : ''}`})`;
      return c.redirect(back(u ? 'icku_disabled' : 'icku_no_account'));
    }
    await sql`UPDATE app_auth.users SET failed_attempts = 0, locked_until = NULL, last_login_at = now() WHERE id = ${u.id}`;
    await sql`INSERT INTO app_auth.audit (actor, action, target, detail) VALUES (${u.email}, 'login_icku', ${u.email}, ${ep})`;
    await startSession(c, sql, u.id);
    return c.redirect('/');
  });
});
