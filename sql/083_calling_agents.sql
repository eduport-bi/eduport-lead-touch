-- =====================================================================
-- 083 (17 Dec 2026): Calling members get their own logins (user, 17 Dec 2026).
-- The callers are temporary members, not BDE / BDM dashboard accounts. Each has a username and a password set by the BI team
-- (Calling page, Members); they sign in on /caller by picking their name from a list and typing the password, and stay signed in
-- until they log out. A forgotten password is set again by the BI team.
-- Replaces the BDE-account members of sql/082: leads, tasks and history now point at calling.agents.
-- Run once after 082. Lists and owners given to BDE accounts before this file (none on 17 Dec: the page was not deployed) go back to
-- the pool (follow-ups too; interested leads keep their stage). Re-runnable.
-- Rollback: re-run sql/082_calling.sql's view and functions after DROP TABLE calling.agent_sessions, calling.agents CASCADE.
-- =====================================================================

CREATE TABLE IF NOT EXISTS calling.agents (
  id               bigserial PRIMARY KEY,
  username         text NOT NULL,
  name             text NOT NULL DEFAULT '',
  password_hash    text NOT NULL,
  is_active        boolean NOT NULL DEFAULT true,
  failed_attempts  int NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  last_login_at    timestamptz,
  password_set_at  timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       text
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_username_key ON calling.agents (lower(username));

CREATE TABLE IF NOT EXISTS calling.agent_sessions (
  id            bigserial PRIMARY KEY,
  agent_id      bigint NOT NULL REFERENCES calling.agents(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  user_agent    text
);
CREATE INDEX IF NOT EXISTS agent_sessions_agent_idx ON calling.agent_sessions (agent_id);

-- owners and task lists now refer to calling.agents (only once: while the old foreign keys to app_auth.users are there)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_owner_id_fkey' AND confrelid = 'app_auth.users'::regclass) THEN
    DELETE FROM calling.tasks;
    UPDATE calling.leads SET owner_id = NULL, status = 'new', due_date = NULL, retry_after = NULL, nc_count = 0
      WHERE status IN ('fresh', 'retry', 'followup');
    UPDATE calling.leads SET owner_id = NULL WHERE owner_id IS NOT NULL;
    UPDATE calling.events SET actor_id = NULL;
    ALTER TABLE calling.leads DROP CONSTRAINT leads_owner_id_fkey;
    ALTER TABLE calling.leads ADD CONSTRAINT leads_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES calling.agents(id) ON DELETE SET NULL;
    ALTER TABLE calling.tasks DROP CONSTRAINT tasks_user_id_fkey;
    ALTER TABLE calling.tasks ADD CONSTRAINT tasks_user_id_fkey FOREIGN KEY (user_id) REFERENCES calling.agents(id) ON DELETE CASCADE;
  END IF;
END $$;

DROP VIEW IF EXISTS calling.members;
CREATE VIEW calling.members AS
SELECT a.id, a.name, a.username FROM calling.agents a WHERE a.is_active;

-- plan_member: the member's name comes from calling.agents (the rest as in 082)
CREATE OR REPLACE FUNCTION calling.plan_member(p_user bigint, p_day date DEFAULT calling.today(), p_pool boolean DEFAULT true)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE s calling.settings; v_fresh int; v_fu int; n int; v_added int := 0; v_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('calling.plan_member'), p_user::int);
  SELECT * INTO s FROM calling.settings WHERE id = 1;
  SELECT coalesce(nullif(name, ''), username) INTO v_name FROM calling.agents WHERE id = p_user;
  SELECT count(*) FILTER (WHERE kind IN ('fresh', 'retry')), count(*) FILTER (WHERE kind = 'followup')
    INTO v_fresh, v_fu FROM calling.tasks WHERE day = p_day AND user_id = p_user;

  INSERT INTO calling.tasks (day, lead_id, user_id, kind)
  SELECT p_day, c.id, p_user, c.kind FROM (
    SELECT l.id, CASE WHEN l.status = 'retry' THEN 'retry' ELSE 'fresh' END AS kind
    FROM calling.leads l
    WHERE l.owner_id = p_user AND (l.status = 'fresh' OR (l.status = 'retry' AND l.due_date <= p_day))
      AND NOT EXISTS (SELECT 1 FROM calling.tasks t WHERE t.day = p_day AND t.lead_id = l.id)
    ORDER BY (l.status = 'retry') DESC, l.due_date NULLS LAST, l.id
    LIMIT greatest(s.fresh_per_day - v_fresh, 0)) c;
  GET DIAGNOSTICS n = ROW_COUNT; v_fresh := v_fresh + n; v_added := v_added + n;

  IF p_pool AND v_fresh < s.fresh_per_day THEN
    WITH c AS (SELECT l.id FROM calling.leads l WHERE l.status = 'new' ORDER BY l.id LIMIT (s.fresh_per_day - v_fresh) FOR UPDATE SKIP LOCKED),
    u AS (UPDATE calling.leads l SET status = 'fresh', owner_id = p_user, updated_at = now() FROM c WHERE l.id = c.id RETURNING l.id),
    e AS (INSERT INTO calling.events (lead_id, actor, action, detail) SELECT u.id, 'system', 'assigned', v_name FROM u)
    INSERT INTO calling.tasks (day, lead_id, user_id, kind) SELECT p_day, u.id, p_user, 'fresh' FROM u;
    GET DIAGNOSTICS n = ROW_COUNT; v_added := v_added + n;
  END IF;

  INSERT INTO calling.tasks (day, lead_id, user_id, kind)
  SELECT p_day, c.id, p_user, 'followup' FROM (
    SELECT l.id FROM calling.leads l
    WHERE l.owner_id = p_user AND l.status = 'followup' AND l.due_date <= p_day
      AND NOT EXISTS (SELECT 1 FROM calling.tasks t WHERE t.day = p_day AND t.lead_id = l.id)
    ORDER BY l.due_date, l.id
    LIMIT greatest(s.followup_per_day - v_fu, 0)) c;
  GET DIAGNOSTICS n = ROW_COUNT; v_added := v_added + n;
  RETURN v_added;
END $$;

-- plan_day: unchanged logic; recreated because the members view was rebuilt (name, username)
CREATE OR REPLACE FUNCTION calling.plan_day(p_day date DEFAULT calling.today())
RETURNS int LANGUAGE plpgsql AS $$
DECLARE s calling.settings; m record; v_added int := 0; n int;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('calling.plan_day'), 0);
  SELECT * INTO s FROM calling.settings WHERE id = 1;
  FOR m IN SELECT id FROM calling.members ORDER BY id LOOP
    v_added := v_added + calling.plan_member(m.id, p_day, false);
  END LOOP;
  WITH need AS (
    SELECT mb.id AS user_id, coalesce(nullif(mb.name, ''), mb.username) AS name,
           greatest(s.fresh_per_day - (SELECT count(*) FROM calling.tasks t WHERE t.day = p_day AND t.user_id = mb.id AND t.kind IN ('fresh', 'retry')), 0)::int AS need
    FROM calling.members mb),
  slots AS (SELECT need.user_id, need.name, row_number() OVER (ORDER BY g, need.user_id) AS rn FROM need, generate_series(1, need.need) AS g),
  pool AS (SELECT p.id, row_number() OVER (ORDER BY p.id) AS rn
           FROM (SELECT l.id FROM calling.leads l WHERE l.status = 'new' ORDER BY l.id LIMIT (SELECT coalesce(sum(need), 0) FROM need) FOR UPDATE SKIP LOCKED) p),
  pick AS (SELECT pool.id, slots.user_id, slots.name FROM pool JOIN slots USING (rn)),
  u AS (UPDATE calling.leads l SET status = 'fresh', owner_id = pick.user_id, updated_at = now() FROM pick WHERE l.id = pick.id RETURNING l.id, pick.user_id, pick.name),
  e AS (INSERT INTO calling.events (lead_id, actor, action, detail) SELECT u.id, 'system', 'assigned', u.name FROM u)
  INSERT INTO calling.tasks (day, lead_id, user_id, kind) SELECT p_day, u.id, u.user_id, 'fresh' FROM u;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN v_added + n;
END $$;
