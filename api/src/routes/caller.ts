import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { withSql } from '../db';
import { cookieOpts } from '../auth';
import { newToken, sha256Hex, verifyPassword } from '../password';
import { leadDetail, leadNumber, leadOutcome, leadPrimary, myDay, type Actor } from './calling';

/**
 * Member sign-in for the calling planner (sql/083, 17 Dec 2026). Members are calling.agents, not dashboard accounts: they open
 * /caller, pick their name from the list, type the password the BI team gave them and stay signed in until they log out
 * (cookie lt_caller, one year, sliding). Not behind the dashboard login (auth.ts lets /api/caller/* through; these routes check
 * the member session themselves).
 *
 *   GET  /caller/names            the active members' usernames and names (the login list)
 *   GET  /caller/status           { agent | null }
 *   POST /caller/login            { username, password }
 *   POST /caller/logout
 *   GET  /caller/day              today's tasks
 *   GET  /caller/leads/:id, POST /caller/leads/:id/outcome | numbers | primary   (own leads only)
 */
export const caller = new Hono<AppEnv>();
caller.use('/caller/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });

const COOKIE = 'lt_caller';
const SESSION_DAYS = 365;
const MAX_FAILS = 8; const LOCK_MIN = 15;
interface Agent { id: number; username: string; name: string }

/** the signed-in member, or null; slides the expiry at most once a day */
async function agentOf(c: Context<AppEnv>): Promise<Agent | null> {
  const token = getCookie(c, COOKIE);
  if (!token) return null;
  const hash = await sha256Hex(token);
  return withSql(c.env, c.executionCtx, async (sql) => {
    const [r] = await sql<(Agent & { sid: number; last_seen_at: string })[]>`
      SELECT a.id::int, a.username, a.name, s.id::int AS sid, to_json(s.last_seen_at) #>> '{}' AS last_seen_at
      FROM calling.agent_sessions s JOIN calling.agents a ON a.id = s.agent_id
      WHERE s.token_hash = ${hash} AND s.expires_at > now() AND a.is_active`;
    if (!r) return null;
    if (Date.now() - new Date(r.last_seen_at).getTime() > 86400_000) {
      await sql`UPDATE calling.agent_sessions SET last_seen_at = now(), expires_at = now() + ${SESSION_DAYS + ' days'}::interval WHERE id = ${r.sid}`.catch(() => undefined);
    }
    return { id: r.id, username: r.username, name: r.name };
  });
}
const actor = (a: Agent): Actor => ({ head: false, agentId: a.id, name: a.name || a.username, email: a.username });
const signedOut = (c: Context<AppEnv>) => c.json({ error: { code: 'unauthenticated', message: 'Sign in again' } }, 401);
const asAgent = (fn: (c: Context<AppEnv>, a: Agent) => Promise<Response>) => async (c: Context<AppEnv>) => {
  const a = await agentOf(c);
  return a ? fn(c, a) : signedOut(c);
};

caller.get('/caller/names', async (c) => {
  const rows = await withSql(c.env, c.executionCtx, (sql) => sql<{ username: string; name: string }[]>`
    SELECT username, name FROM calling.agents WHERE is_active AND created_at <= now() ORDER BY lower(coalesce(nullif(name, ''), username))`);
  return c.json({ data: rows });
});

caller.get('/caller/status', async (c) => c.json({ data: { agent: await agentOf(c) } }));

const Login = z.object({ username: z.string().trim().min(1).max(40), password: z.string().min(1).max(128) });
caller.post('/caller/login', async (c) => {
  const p = Login.safeParse(await c.req.json().catch(() => ({})));
  if (!p.success) return c.json({ error: { code: 'bad_request', message: 'Pick your name and type the password' } }, 400);
  const out = await withSql(c.env, c.executionCtx, async (sql) => {
    const [a] = await sql<(Agent & { password_hash: string; failed_attempts: number; locked: boolean })[]>`
      SELECT id::int, username, name, password_hash, failed_attempts, coalesce(locked_until > now(), false) AS locked
      FROM calling.agents WHERE lower(username) = lower(${p.data.username}) AND is_active`;
    const ok = await verifyPassword(p.data.password, a?.password_hash);   // same cost when the name is unknown
    if (!a) return { error: 'Wrong name or password' };
    if (a.locked) return { error: `Too many wrong passwords: try again in ${LOCK_MIN} minutes, or ask the BI team to set a new password` };
    if (!ok) {
      const fails = a.failed_attempts + 1;
      await sql`UPDATE calling.agents SET failed_attempts = ${fails}, locked_until = ${fails >= MAX_FAILS ? sql`now() + ${LOCK_MIN + ' minutes'}::interval` : null} WHERE id = ${a.id}`;
      return { error: 'Wrong password. Forgot it? Ask the BI team to set a new one.' };
    }
    const token = newToken();
    await sql`UPDATE calling.agents SET failed_attempts = 0, locked_until = NULL, last_login_at = now() WHERE id = ${a.id}`;
    await sql`INSERT INTO calling.agent_sessions (agent_id, token_hash, expires_at, user_agent)
              VALUES (${a.id}, ${await sha256Hex(token)}, now() + ${SESSION_DAYS + ' days'}::interval, ${(c.req.header('user-agent') ?? '').slice(0, 300)})`;
    return { token, agent: { id: a.id, username: a.username, name: a.name } };
  });
  if ('error' in out) return c.json({ error: { code: 'unauthenticated', message: out.error } }, 401);
  setCookie(c, COOKIE, out.token, { ...cookieOpts(c), maxAge: SESSION_DAYS * 86400 });
  return c.json({ data: { agent: out.agent } });
});

caller.post('/caller/logout', async (c) => {
  const token = getCookie(c, COOKIE);
  if (token) {
    const hash = await sha256Hex(token);
    await withSql(c.env, c.executionCtx, (sql) => sql`DELETE FROM calling.agent_sessions WHERE token_hash = ${hash}`).catch(() => undefined);
  }
  deleteCookie(c, COOKIE, { path: '/' });
  return c.json({ data: { ok: true } });
});

caller.get('/caller/day', asAgent((c, a) => myDay(c, a.id)));
caller.get('/caller/leads/:id', asAgent((c, a) => leadDetail(c, actor(a))));
caller.post('/caller/leads/:id/outcome', asAgent((c, a) => leadOutcome(c, actor(a))));
caller.post('/caller/leads/:id/numbers', asAgent((c, a) => leadNumber(c, actor(a))));
caller.post('/caller/leads/:id/primary', asAgent((c, a) => leadPrimary(c, actor(a))));
