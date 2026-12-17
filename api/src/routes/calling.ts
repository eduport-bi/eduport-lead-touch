import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';
import type { AppEnv, User } from '../env';
import { withSql } from '../db';
import { hashPassword, passwordProblem } from '../password';

/**
 * Calling planner (sql/082, 17 Dec 2026). The head (Admin / Manager accounts) uploads leads, sets the daily limits and sees
 * the task and member analysis, and manages the members; each member (calling.agents, sql/083: temporary callers with a username,
 * not dashboard accounts) signs in on /caller (routes/caller.ts) and sees only their own tasks for the day.
 *
 *   GET  /calling/overview                      head: task analysis, member analysis, limits, recent uploads
 *   PUT  /calling/settings  {fresh_per_day, followup_per_day}               head
 *   POST /calling/distribute                    head: tops up every member's list for today (pool shared in turns)
 *   POST /calling/uploads   {file_name}         head: starts an upload -> {id}
 *   POST /calling/uploads/:id/rows {rows}       head: one chunk of rows (<= 2,000) -> counts
 *   GET  /calling/agents                        head: the members; POST {username, name, password}; PATCH /:id {name?, password?, is_active?}
 *   GET  /calling/leads/:id                     the lead, its numbers and history (head; members through /caller/leads/:id)
 *   POST /calling/leads/:id/outcome {result, date?, reason?, note?}
 *   POST /calling/leads/:id/numbers {number, primary}
 *   POST /calling/leads/:id/primary {number_id}
 * Every statement runs in a read-write transaction and none is cached (the answers change with every call). "Today" is the IST day,
 * written as now() in each statement: Hyperdrive never caches a statement that mentions now().
 * Phone numbers are shown in full: members need them to call.
 */
export const calling = new Hono<AppEnv>();
calling.use('/calling/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });

const isHead = (u: User) => u.role === 'admin' || u.role === 'analyst';

type Tx = Sql;
async function tx<T>(c: Context<AppEnv>, fn: (sql: Tx) => Promise<T>): Promise<T> {
  return withSql(c.env, c.executionCtx, (sql) => sql.begin(async (t) => {
    await t`SET TRANSACTION READ WRITE`;
    return fn(t as unknown as Tx);
  }) as Promise<T>);
}

/** a RAISE EXCEPTION in the calling.* functions is a message for the person, not a server fault */
function pgMessage(e: unknown): { status: 400 | 409; message: string } | null {
  const code = (e as { code?: string }).code;
  if (code === 'P0001') return { status: 400, message: (e as Error).message };
  if (code === '23505') return { status: 409, message: 'That number is already in the system' };
  return null;
}
async function run(c: Context<AppEnv>, fn: () => Promise<Response>): Promise<Response> {
  try { return await fn(); }
  catch (e) { const m = pgMessage(e); if (m) return c.json({ error: { code: 'bad_request', message: m.message } }, m.status); throw e; }
}
const forbidden = (c: Context<AppEnv>, message = 'Not available for this account') => c.json({ error: { code: 'forbidden', message } }, 403);
const bad = (c: Context<AppEnv>, message: string) => c.json({ error: { code: 'bad_request', message } }, 400);
const actorName = (u: User) => u.name || u.email;

// ---------------------------------------------------------------- head
calling.get('/calling/overview', (c) => run(c, async () => {
  if (!isHead(c.get('user'))) return forbidden(c);
  const data = await tx(c, async (sql) => {
    const [settings] = await sql<{ fresh_per_day: number; followup_per_day: number; retry_hour: number }[]>`
      SELECT fresh_per_day, followup_per_day, retry_hour FROM calling.settings WHERE id = 1`;
    const [counts] = await sql<Record<string, number>[]>`
      SELECT count(*) FILTER (WHERE status = 'new')::int AS pool,
             count(*) FILTER (WHERE status = 'followup' AND due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date)::int AS followups_due,
             count(*) FILTER (WHERE status = 'retry')::int AS retry_waiting,
             count(*) FILTER (WHERE status = 'interested')::int AS interested,
             count(*) FILTER (WHERE status IN ('not_interested', 'disqualified', 'not_connected'))::int AS closed,
             count(*)::int AS total
      FROM calling.leads`;
    const members = await sql<{ id: number; name: string; username: string; fresh: number; fresh_done: number; followups: number; followups_done: number;
      calls: number; connected: number; interested: number; followup: number; not_interested: number; disqualified: number; not_connected: number }[]>`
      WITH t AS (
        SELECT user_id, count(*) FILTER (WHERE kind <> 'followup') AS fresh, count(*) FILTER (WHERE kind <> 'followup' AND done_at IS NOT NULL) AS fresh_done,
               count(*) FILTER (WHERE kind = 'followup') AS followups, count(*) FILTER (WHERE kind = 'followup' AND done_at IS NOT NULL) AS followups_done
        FROM calling.tasks WHERE day = (now() AT TIME ZONE 'Asia/Kolkata')::date GROUP BY 1),
      e AS (
        SELECT actor_id, count(*) AS calls, count(*) FILTER (WHERE action <> 'not_connected') AS connected
        FROM calling.events
        WHERE at >= ((now() AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata')
          AND action IN ('not_connected', 'interested', 'followup', 'not_interested', 'disqualified')
        GROUP BY 1),
      s AS (
        SELECT owner_id, count(*) FILTER (WHERE status = 'interested') AS interested, count(*) FILTER (WHERE status = 'followup') AS followup,
               count(*) FILTER (WHERE status = 'not_interested') AS not_interested, count(*) FILTER (WHERE status = 'disqualified') AS disqualified,
               count(*) FILTER (WHERE status = 'not_connected') AS not_connected
        FROM calling.leads WHERE owner_id IS NOT NULL GROUP BY 1)
      SELECT m.id::int, m.name, m.username,
             coalesce(t.fresh, 0)::int AS fresh, coalesce(t.fresh_done, 0)::int AS fresh_done,
             coalesce(t.followups, 0)::int AS followups, coalesce(t.followups_done, 0)::int AS followups_done,
             coalesce(e.calls, 0)::int AS calls, coalesce(e.connected, 0)::int AS connected,
             coalesce(s.interested, 0)::int AS interested, coalesce(s.followup, 0)::int AS followup, coalesce(s.not_interested, 0)::int AS not_interested,
             coalesce(s.disqualified, 0)::int AS disqualified, coalesce(s.not_connected, 0)::int AS not_connected
      FROM calling.members m LEFT JOIN t ON t.user_id = m.id LEFT JOIN e ON e.actor_id = m.id LEFT JOIN s ON s.owner_id = m.id
      ORDER BY lower(coalesce(nullif(m.name, ''), m.username)), m.id`;
    const uploads = await sql<{ id: number; file_name: string; uploaded_by: string; uploaded_at: string; rows_total: number; added: number; dup_file: number; dup_existing: number; invalid: number }[]>`
      SELECT id::int, file_name, uploaded_by, to_json(uploaded_at) #>> '{}' AS uploaded_at, rows_total, added, dup_file, dup_existing, invalid
      FROM calling.uploads WHERE uploaded_at <= now() ORDER BY id DESC LIMIT 8`;
    const [d] = await sql<{ day: string }[]>`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS day`;
    return { day: d!.day, settings, counts, members, uploads };
  });
  return c.json({ data });
}));

const Settings = z.object({ fresh_per_day: z.number().int().min(0).max(500), followup_per_day: z.number().int().min(0).max(500) });
calling.put('/calling/settings', (c) => run(c, async () => {
  const me = c.get('user');
  if (!isHead(me)) return forbidden(c);
  const p = Settings.safeParse(await c.req.json().catch(() => ({})));
  if (!p.success) return bad(c, 'Limits must be whole numbers from 0 to 500');
  await tx(c, (sql) => sql`UPDATE calling.settings SET fresh_per_day = ${p.data.fresh_per_day}, followup_per_day = ${p.data.followup_per_day},
                             updated_at = now(), updated_by = ${me.email} WHERE id = 1`);
  return c.json({ data: { ok: true } });
}));

calling.post('/calling/distribute', (c) => run(c, async () => {
  if (!isHead(c.get('user'))) return forbidden(c);
  const [r] = await tx(c, (sql) => sql<{ added: number }[]>`SELECT calling.plan_day((now() AT TIME ZONE 'Asia/Kolkata')::date)::int AS added`);
  return c.json({ data: { added: r!.added } });
}));

const NewUpload = z.object({ file_name: z.string().max(200).default('') });
calling.post('/calling/uploads', (c) => run(c, async () => {
  const me = c.get('user');
  if (!isHead(me)) return forbidden(c);
  const p = NewUpload.safeParse(await c.req.json().catch(() => ({})));
  if (!p.success) return bad(c, 'Bad file name');
  const [r] = await tx(c, (sql) => sql<{ id: number }[]>`INSERT INTO calling.uploads (file_name, uploaded_by) VALUES (${p.data.file_name}, ${me.email}) RETURNING id::int`);
  return c.json({ data: { id: r!.id } });
}));

const cell = z.string().max(300).default('');
const Row = z.object({ name: cell, phone: cell, alt: cell, school: cell, extra: z.record(z.string().max(80), z.string().max(300)).default({}) });
const Rows = z.object({ rows: z.array(Row).min(1).max(2000) });
calling.post('/calling/uploads/:id/rows', (c) => run(c, async () => {
  const me = c.get('user');
  if (!isHead(me)) return forbidden(c);
  const id = Number(c.req.param('id'));
  const p = Rows.safeParse(await c.req.json().catch(() => ({})));
  if (!Number.isInteger(id) || !p.success) return bad(c, 'Bad rows: up to 2,000 rows per request, text cells up to 300 characters');
  const out = await tx(c, async (sql) => {
    const [u] = await sql<{ uploaded_by: string }[]>`SELECT uploaded_by FROM calling.uploads WHERE id = ${id} FOR UPDATE`;
    if (!u) return null;
    const [r] = await sql<{ added: number; dup_file: number; dup_existing: number; invalid: number }[]>`
      SELECT * FROM calling.import_rows(${id}, ${sql.json(p.data.rows)}, ${me.email})`;
    return r!;
  });
  if (!out) return c.json({ error: { code: 'not_found', message: 'No such upload' } }, 404);
  return c.json({ data: out });
}));

// ---------------------------------------------------------------- members (head)
calling.get('/calling/agents', (c) => run(c, async () => {
  if (!isHead(c.get('user'))) return forbidden(c);
  const rows = await tx(c, (sql) => sql<{ id: number; username: string; name: string; is_active: boolean; last_login_at: string | null; password_set_at: string; created_at: string; created_by: string | null; signed_in: number }[]>`
    SELECT a.id::int, a.username, a.name, a.is_active, to_json(a.last_login_at) #>> '{}' AS last_login_at, to_json(a.password_set_at) #>> '{}' AS password_set_at,
           to_json(a.created_at) #>> '{}' AS created_at, a.created_by,
           (SELECT count(*) FROM calling.agent_sessions s WHERE s.agent_id = a.id AND s.expires_at > now())::int AS signed_in
    FROM calling.agents a ORDER BY a.is_active DESC, lower(coalesce(nullif(a.name, ''), a.username))`);
  return c.json({ data: rows });
}));

const Username = z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9._-]+$/, 'Username: letters, digits, dot, dash or underscore');
const NewAgent = z.object({ username: Username, name: z.string().trim().max(80).default(''), password: z.string().max(128) });
calling.post('/calling/agents', (c) => run(c, async () => {
  const me = c.get('user');
  if (!isHead(me)) return forbidden(c);
  const p = NewAgent.safeParse(await c.req.json().catch(() => ({})));
  if (!p.success) return bad(c, p.error.issues[0]?.message ?? 'Bad member');
  const problem = passwordProblem(p.data.password);
  if (problem) return bad(c, problem);
  const hash = await hashPassword(p.data.password);
  const out = await tx(c, async (sql) => {
    const [taken] = await sql<{ id: number }[]>`SELECT id::int FROM calling.agents WHERE lower(username) = lower(${p.data.username})`;
    if (taken) return null;
    const [r] = await sql<{ id: number }[]>`INSERT INTO calling.agents (username, name, password_hash, created_by)
      VALUES (${p.data.username}, ${p.data.name}, ${hash}, ${me.email}) RETURNING id::int`;
    return r!;
  });
  if (!out) return c.json({ error: { code: 'conflict', message: 'That username is taken' } }, 409);
  return c.json({ data: out });
}));

const AgentPatch = z.object({ name: z.string().trim().max(80).optional(), password: z.string().max(128).optional(), is_active: z.boolean().optional() });
calling.patch('/calling/agents/:id', (c) => run(c, async () => {
  if (!isHead(c.get('user'))) return forbidden(c);
  const id = Number(c.req.param('id'));
  const p = AgentPatch.safeParse(await c.req.json().catch(() => ({})));
  if (!Number.isInteger(id) || !p.success) return bad(c, 'Bad change');
  if (p.data.password !== undefined) { const problem = passwordProblem(p.data.password); if (problem) return bad(c, problem); }
  const hash = p.data.password !== undefined ? await hashPassword(p.data.password) : null;
  const ok = await tx(c, async (sql) => {
    const [a] = await sql<{ id: number }[]>`SELECT id::int FROM calling.agents WHERE id = ${id} FOR UPDATE`;
    if (!a) return false;
    if (p.data.name !== undefined) await sql`UPDATE calling.agents SET name = ${p.data.name} WHERE id = ${id}`;
    if (hash) {
      // a new password signs the member out everywhere and clears a lock
      await sql`UPDATE calling.agents SET password_hash = ${hash}, password_set_at = now(), failed_attempts = 0, locked_until = NULL WHERE id = ${id}`;
      await sql`DELETE FROM calling.agent_sessions WHERE agent_id = ${id}`;
    }
    if (p.data.is_active !== undefined) {
      await sql`UPDATE calling.agents SET is_active = ${p.data.is_active} WHERE id = ${id}`;
      if (!p.data.is_active) await sql`DELETE FROM calling.agent_sessions WHERE agent_id = ${id}`;
    }
    return true;
  });
  if (!ok) return c.json({ error: { code: 'not_found', message: 'No such member' } }, 404);
  return c.json({ data: { ok: true } });
}));

// ---------------------------------------------------------------- member (routes/caller.ts signs members in and calls these)
/** a member's tasks for today (the list is topped up to the limits first); used by routes/caller.ts */
export const myDay = (c: Context<AppEnv>, agentId: number) => run(c, async () => {
  const data = await tx(c, async (sql) => {
    await sql`SELECT calling.plan_member(${agentId}, (now() AT TIME ZONE 'Asia/Kolkata')::date)`;
    const tasks = await sql<{ lead_id: number; kind: string; done: boolean; outcome: string | null; name: string; school: string; extra: Record<string, string>;
      status: string; due_date: string | null; retry_after: string | null; locked: boolean; number: string | null }[]>`
      SELECT l.id::int AS lead_id, t.kind, t.done_at IS NOT NULL AS done, t.outcome, l.name, l.school, l.extra, l.status,
             l.due_date::text, to_json(l.retry_after) #>> '{}' AS retry_after,
             (t.done_at IS NULL AND t.kind = 'retry' AND l.retry_after > now()) AS locked, n.number
      FROM calling.tasks t JOIN calling.leads l ON l.id = t.lead_id
      LEFT JOIN calling.numbers n ON n.lead_id = l.id AND n.is_primary
      WHERE t.user_id = ${agentId} AND t.day = (now() AT TIME ZONE 'Asia/Kolkata')::date
      ORDER BY t.kind = 'followup', t.kind <> 'retry', l.due_date NULLS LAST, t.planned_at, l.id`;
    const [s] = await sql<{ fresh_per_day: number; followup_per_day: number; retry_hour: number; day: string }[]>`
      SELECT fresh_per_day, followup_per_day, retry_hour, (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS day FROM calling.settings WHERE id = 1`;
    return { day: s!.day, settings: { fresh_per_day: s!.fresh_per_day, followup_per_day: s!.followup_per_day, retry_hour: s!.retry_hour }, tasks };
  });
  return c.json({ data });
});

/** who acts on a lead: the head (any lead) or a member (only their own leads) */
export interface Actor { head: boolean; agentId: number | null; name: string; email: string }
const headActor = (u: User): Actor | null => (isHead(u) ? { head: true, agentId: null, name: actorName(u), email: u.email } : null);
type LeadHandler = (c: Context<AppEnv>, a: Actor) => Promise<Response>;
const asHead = (fn: LeadHandler) => (c: Context<AppEnv>) => { const a = headActor(c.get('user')); return a ? fn(c, a) : forbidden(c); };

/** the lead, when this actor may see it: its member, or the head */
async function leadFor(sql: Tx, me: Actor, id: number) {
  const [l] = await sql<{ id: number; name: string; school: string; extra: Record<string, string>; status: string; owner_id: number | null; owner: string | null;
    due_date: string | null; retry_after: string | null; nc_count: number; reason: string | null }[]>`
    SELECT l.id::int, l.name, l.school, l.extra, l.status, l.owner_id::int, coalesce(nullif(u.name, ''), u.username) AS owner, l.due_date::text, to_json(l.retry_after) #>> '{}' AS retry_after, l.nc_count, l.reason
    FROM calling.leads l LEFT JOIN calling.agents u ON u.id = l.owner_id WHERE l.id = ${id} AND l.updated_at <= now()`;
  if (!l) return null;
  if (!me.head && l.owner_id !== me.agentId) return null;
  return l;
}

export const leadDetail: LeadHandler = (c, me) => run(c, async () => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return bad(c, 'Bad lead id');
  const data = await tx(c, async (sql) => {
    const lead = await leadFor(sql, me, id);
    if (!lead) return null;
    const numbers = await sql<{ id: number; number: string; is_primary: boolean }[]>`
      SELECT id::int, number, is_primary FROM calling.numbers WHERE lead_id = ${id} ORDER BY is_primary DESC, id`;
    const events = await sql<{ at: string; actor: string; action: string; detail: string | null }[]>`
      SELECT to_json(at) #>> '{}' AS at, actor, action, detail FROM calling.events WHERE lead_id = ${id} AND at <= now() ORDER BY at DESC, id DESC LIMIT 50`;
    const [task] = await sql<{ kind: string; done: boolean; outcome: string | null }[]>`
      SELECT kind, done_at IS NOT NULL AS done, outcome FROM calling.tasks WHERE lead_id = ${id} AND day = (now() AT TIME ZONE 'Asia/Kolkata')::date`;
    return { lead, numbers, events, task: task ?? null };
  });
  if (!data) return c.json({ error: { code: 'not_found', message: 'Lead not found' } }, 404);
  return c.json({ data });
});

const Outcome = z.object({
  result: z.enum(['not_connected', 'interested', 'followup', 'not_interested', 'disqualified']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  reason: z.string().max(200).optional().nullable(),
  note: z.string().max(1000).optional().nullable(),
});
export const leadOutcome: LeadHandler = (c, me) => run(c, async () => {
  const id = Number(c.req.param('id'));
  const p = Outcome.safeParse(await c.req.json().catch(() => ({})));
  if (!Number.isInteger(id) || !p.success) return bad(c, 'Bad outcome');
  const label = await tx(c, async (sql) => {
    if (!(await leadFor(sql, me, id))) return null;
    const [r] = await sql<{ label: string }[]>`
      SELECT calling.record_outcome(${id}, ${me.agentId}, ${me.name}, ${p.data.result}, ${p.data.date ?? null}::date, ${p.data.reason ?? null}, ${p.data.note ?? null}) AS label`;
    return r!.label;
  });
  if (label === null) return c.json({ error: { code: 'not_found', message: 'Lead not found' } }, 404);
  return c.json({ data: { label } });
});

const NewNumber = z.object({ number: z.string().min(1).max(40), primary: z.boolean().default(true) });
export const leadNumber: LeadHandler = (c, me) => run(c, async () => {
  const id = Number(c.req.param('id'));
  const p = NewNumber.safeParse(await c.req.json().catch(() => ({})));
  if (!Number.isInteger(id) || !p.success) return bad(c, 'Enter a number');
  const key = p.data.number.replace(/\D/g, '').slice(-10);
  if (key.length !== 10) return bad(c, 'Enter a 10-digit number');
  const out = await tx(c, async (sql) => {
    if (!(await leadFor(sql, me, id))) return { status: 404 as const, message: 'Lead not found' };
    const [taken] = await sql<{ lead_id: number; name: string }[]>`
      SELECT n.lead_id::int, l.name FROM calling.numbers n JOIN calling.leads l ON l.id = n.lead_id WHERE n.phone_key = ${key}`;
    if (taken) return { status: 409 as const, message: taken.lead_id === id ? 'This lead already has that number' : `That number belongs to another lead (${taken.name || 'no name'})` };
    if (p.data.primary) await sql`UPDATE calling.numbers SET is_primary = false WHERE lead_id = ${id} AND is_primary`;
    await sql`INSERT INTO calling.numbers (lead_id, number, phone_key, is_primary, added_by) VALUES (${id}, ${p.data.number.trim()}, ${key}, ${p.data.primary}, ${me.email})`;
    await sql`INSERT INTO calling.events (lead_id, actor_id, actor, action, detail)
              VALUES (${id}, ${me.agentId}, ${me.name}, 'number_added', ${`Added ${p.data.number.trim()}${p.data.primary ? ' as primary' : ''}`})`;
    return null;
  });
  if (out) return c.json({ error: { code: out.status === 404 ? 'not_found' : 'conflict', message: out.message } }, out.status);
  return c.json({ data: { ok: true } });
});

const Primary = z.object({ number_id: z.number().int() });
export const leadPrimary: LeadHandler = (c, me) => run(c, async () => {
  const id = Number(c.req.param('id'));
  const p = Primary.safeParse(await c.req.json().catch(() => ({})));
  if (!Number.isInteger(id) || !p.success) return bad(c, 'Pick a number');
  const ok = await tx(c, async (sql) => {
    if (!(await leadFor(sql, me, id))) return false;
    const [n] = await sql<{ number: string }[]>`SELECT number FROM calling.numbers WHERE id = ${p.data.number_id} AND lead_id = ${id}`;
    if (!n) return false;
    await sql`UPDATE calling.numbers SET is_primary = false WHERE lead_id = ${id} AND is_primary`;
    await sql`UPDATE calling.numbers SET is_primary = true WHERE id = ${p.data.number_id}`;
    await sql`INSERT INTO calling.events (lead_id, actor_id, actor, action, detail) VALUES (${id}, ${me.agentId}, ${me.name}, 'primary_set', ${`Primary number set to ${n.number}`})`;
    return true;
  });
  if (!ok) return c.json({ error: { code: 'not_found', message: 'Number not found' } }, 404);
  return c.json({ data: { ok: true } });
});

calling.get('/calling/leads/:id', asHead(leadDetail));
calling.post('/calling/leads/:id/outcome', asHead(leadOutcome));
calling.post('/calling/leads/:id/numbers', asHead(leadNumber));
calling.post('/calling/leads/:id/primary', asHead(leadPrimary));
