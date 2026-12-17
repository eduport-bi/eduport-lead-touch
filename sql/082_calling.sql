-- =====================================================================
-- 082 (17 Dec 2026): Calling planner (the "Calling" page).
-- The head uploads a CSV/Excel file of student leads; only numbers not yet in the system are added. Every day each BDE account
-- gets up to fresh_per_day fresh calls and up to followup_per_day follow-ups. Rules (user, 16 Dec 2026):
--   * fresh calls: second tries first (a lead not connected yesterday comes back today, from retry_hour onwards), then leads given
--     to the member but not called yet, then new leads from the pool (oldest upload first, each lead to one member only);
--   * not connected on the first try -> 'retry' tomorrow after retry_hour; not connected on the second try -> 'not_connected' (closed);
--   * connected -> interested (kept for the payment-link blast, not a daily task), follow-up (on the date given, tomorrow by
--     default), not interested (closed) or disqualified (closed, with a reason);
--   * follow-ups are the only other daily task, earliest due first; one not connected moves it to tomorrow.
-- Members = active app accounts with the role 'bde'. Admin and Manager accounts are the head.
-- A separate schema: nothing in analytics.* or salesforce.* is read or changed. Safe to run at any time; re-runnable.
-- Rollback: DROP SCHEMA calling CASCADE;
-- =====================================================================

CREATE SCHEMA IF NOT EXISTS calling;

CREATE TABLE IF NOT EXISTS calling.settings (
  id                int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  fresh_per_day     int NOT NULL DEFAULT 20 CHECK (fresh_per_day BETWEEN 0 AND 500),
  followup_per_day  int NOT NULL DEFAULT 20 CHECK (followup_per_day BETWEEN 0 AND 500),
  retry_hour        int NOT NULL DEFAULT 12 CHECK (retry_hour BETWEEN 0 AND 23),   -- IST hour a second try opens the next day
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text
);
INSERT INTO calling.settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS calling.uploads (
  id            bigserial PRIMARY KEY,
  file_name     text NOT NULL DEFAULT '',
  uploaded_by   text NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  rows_total    int NOT NULL DEFAULT 0,
  added         int NOT NULL DEFAULT 0,
  dup_file      int NOT NULL DEFAULT 0,   -- the number appears earlier in the same file
  dup_existing  int NOT NULL DEFAULT 0,   -- the number is already in the system
  invalid       int NOT NULL DEFAULT 0    -- fewer than 10 digits
);

CREATE TABLE IF NOT EXISTS calling.leads (
  id           bigserial PRIMARY KEY,
  name         text NOT NULL DEFAULT '',
  school       text NOT NULL DEFAULT '',
  extra        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- the file's other columns (class, district, ...)
  status       text NOT NULL DEFAULT 'new'
               CHECK (status IN ('new', 'fresh', 'retry', 'interested', 'followup', 'not_interested', 'disqualified', 'not_connected')),
  owner_id     bigint REFERENCES app_auth.users(id) ON DELETE SET NULL,
  due_date     date,          -- retry / follow-up day
  retry_after  timestamptz,   -- a second try opens at this time
  nc_count     int NOT NULL DEFAULT 0,
  reason       text,          -- disqualify reason
  upload_id    bigint REFERENCES calling.uploads(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  closed_at    timestamptz
);
CREATE INDEX IF NOT EXISTS leads_pool_idx  ON calling.leads (id) WHERE status = 'new';
CREATE INDEX IF NOT EXISTS leads_owner_idx ON calling.leads (owner_id, status, due_date);
CREATE INDEX IF NOT EXISTS leads_status_idx ON calling.leads (status);

-- every number of a lead; a number belongs to one lead only (the duplicate check of the upload)
CREATE TABLE IF NOT EXISTS calling.numbers (
  id          bigserial PRIMARY KEY,
  lead_id     bigint NOT NULL REFERENCES calling.leads(id) ON DELETE CASCADE,
  number      text NOT NULL,
  phone_key   text NOT NULL,   -- last 10 digits
  is_primary  boolean NOT NULL DEFAULT false,
  added_by    text,
  added_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS numbers_phone_key ON calling.numbers (phone_key);
CREATE INDEX IF NOT EXISTS numbers_lead_idx ON calling.numbers (lead_id);
CREATE UNIQUE INDEX IF NOT EXISTS numbers_one_primary ON calling.numbers (lead_id) WHERE is_primary;

-- the daily task list: one row per lead per day
CREATE TABLE IF NOT EXISTS calling.tasks (
  day         date NOT NULL,
  lead_id     bigint NOT NULL REFERENCES calling.leads(id) ON DELETE CASCADE,
  user_id     bigint NOT NULL REFERENCES app_auth.users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('fresh', 'retry', 'followup')),
  planned_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  outcome     text,
  PRIMARY KEY (day, lead_id)
);
CREATE INDEX IF NOT EXISTS tasks_user_day_idx ON calling.tasks (user_id, day);

-- lead history
CREATE TABLE IF NOT EXISTS calling.events (
  id        bigserial PRIMARY KEY,
  lead_id   bigint NOT NULL REFERENCES calling.leads(id) ON DELETE CASCADE,
  at        timestamptz NOT NULL DEFAULT now(),
  actor_id  bigint,
  actor     text NOT NULL,
  action    text NOT NULL,   -- uploaded / assigned / not_connected / interested / followup / not_interested / disqualified / number_added / primary_set
  detail    text
);
CREATE INDEX IF NOT EXISTS events_lead_idx ON calling.events (lead_id, at DESC);
CREATE INDEX IF NOT EXISTS events_actor_day_idx ON calling.events (actor_id, at);

CREATE OR REPLACE FUNCTION calling.phone_key(t text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT right(regexp_replace(coalesce(t, ''), '\D', '', 'g'), 10) $$;

CREATE OR REPLACE FUNCTION calling.today() RETURNS date LANGUAGE sql STABLE AS
$$ SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date $$;

CREATE OR REPLACE VIEW calling.members AS
SELECT u.id, u.name, u.email FROM app_auth.users u WHERE u.is_active AND u.role = 'bde';

-- ---------------------------------------------------------------- upload
-- p_rows: [{name, phone, alt, school, extra:{...}}, ...] in file order. Big files come in chunks with the same p_upload:
-- a number already added by an earlier chunk of the same upload counts as a duplicate in the file.
CREATE OR REPLACE FUNCTION calling.import_rows(p_upload bigint, p_rows jsonb, p_actor text)
RETURNS TABLE (added int, dup_file int, dup_existing int, invalid int)
LANGUAGE plpgsql AS $$
DECLARE
  r record; v_id bigint; v_up bigint; v_ok bigint;
  n_add int := 0; n_dupf int := 0; n_dupe int := 0; n_inv int := 0; n_tot int := 0;
BEGIN
  FOR r IN
    SELECT t.ord, btrim(coalesce(t.x->>'name', '')) AS name, btrim(coalesce(t.x->>'phone', '')) AS phone,
           btrim(coalesce(t.x->>'alt', '')) AS alt, btrim(coalesce(t.x->>'school', '')) AS school,
           coalesce(t.x->'extra', '{}'::jsonb) AS extra,
           calling.phone_key(t.x->>'phone') AS pk, calling.phone_key(t.x->>'alt') AS ak
    FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(x, ord) ORDER BY t.ord
  LOOP
    n_tot := n_tot + 1;
    IF length(r.pk) <> 10 THEN n_inv := n_inv + 1; CONTINUE; END IF;
    SELECT l.upload_id INTO v_up FROM calling.numbers n JOIN calling.leads l ON l.id = n.lead_id WHERE n.phone_key = r.pk;
    IF FOUND THEN
      IF v_up IS NOT DISTINCT FROM p_upload THEN n_dupf := n_dupf + 1; ELSE n_dupe := n_dupe + 1; END IF;
      CONTINUE;
    END IF;
    INSERT INTO calling.leads (name, school, extra, upload_id) VALUES (r.name, r.school, r.extra, p_upload) RETURNING id INTO v_id;
    INSERT INTO calling.numbers (lead_id, number, phone_key, is_primary, added_by) VALUES (v_id, r.phone, r.pk, true, p_actor)
      ON CONFLICT (phone_key) DO NOTHING RETURNING id INTO v_ok;
    IF v_ok IS NULL THEN   -- taken a moment ago by another upload
      DELETE FROM calling.leads WHERE id = v_id; n_dupe := n_dupe + 1; CONTINUE;
    END IF;
    IF length(r.ak) = 10 AND r.ak <> r.pk THEN
      INSERT INTO calling.numbers (lead_id, number, phone_key, is_primary, added_by) VALUES (v_id, r.alt, r.ak, false, p_actor)
        ON CONFLICT (phone_key) DO NOTHING;
    END IF;
    INSERT INTO calling.events (lead_id, actor, action, detail) VALUES (v_id, p_actor, 'uploaded', NULL);
    n_add := n_add + 1;
  END LOOP;
  UPDATE calling.uploads u SET rows_total = u.rows_total + n_tot, added = u.added + n_add, dup_file = u.dup_file + n_dupf,
         dup_existing = u.dup_existing + n_dupe, invalid = u.invalid + n_inv
  WHERE u.id = p_upload;
  RETURN QUERY SELECT n_add, n_dupf, n_dupe, n_inv;
END $$;

-- ---------------------------------------------------------------- daily plan
-- Tops up one member's list for the day to the limits; what is already planned stays. Returns the number of tasks added.
-- p_pool = false leaves the pool alone (plan_day hands the pool out in turns after every member's carry-over is in).
CREATE OR REPLACE FUNCTION calling.plan_member(p_user bigint, p_day date DEFAULT calling.today(), p_pool boolean DEFAULT true)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE s calling.settings; v_fresh int; v_fu int; n int; v_added int := 0; v_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('calling.plan_member'), p_user::int);
  SELECT * INTO s FROM calling.settings WHERE id = 1;
  SELECT name INTO v_name FROM app_auth.users WHERE id = p_user;
  SELECT count(*) FILTER (WHERE kind IN ('fresh', 'retry')), count(*) FILTER (WHERE kind = 'followup')
    INTO v_fresh, v_fu FROM calling.tasks WHERE day = p_day AND user_id = p_user;

  -- 1. carry-over: second tries due, then leads given earlier and not called yet
  INSERT INTO calling.tasks (day, lead_id, user_id, kind)
  SELECT p_day, c.id, p_user, c.kind FROM (
    SELECT l.id, CASE WHEN l.status = 'retry' THEN 'retry' ELSE 'fresh' END AS kind
    FROM calling.leads l
    WHERE l.owner_id = p_user AND (l.status = 'fresh' OR (l.status = 'retry' AND l.due_date <= p_day))
      AND NOT EXISTS (SELECT 1 FROM calling.tasks t WHERE t.day = p_day AND t.lead_id = l.id)
    ORDER BY (l.status = 'retry') DESC, l.due_date NULLS LAST, l.id
    LIMIT greatest(s.fresh_per_day - v_fresh, 0)) c;
  GET DIAGNOSTICS n = ROW_COUNT; v_fresh := v_fresh + n; v_added := v_added + n;

  -- 2. new leads from the pool
  IF p_pool AND v_fresh < s.fresh_per_day THEN
    WITH c AS (SELECT l.id FROM calling.leads l WHERE l.status = 'new' ORDER BY l.id LIMIT (s.fresh_per_day - v_fresh) FOR UPDATE SKIP LOCKED),
    u AS (UPDATE calling.leads l SET status = 'fresh', owner_id = p_user, updated_at = now() FROM c WHERE l.id = c.id RETURNING l.id),
    e AS (INSERT INTO calling.events (lead_id, actor, action, detail) SELECT u.id, 'system', 'assigned', v_name FROM u)
    INSERT INTO calling.tasks (day, lead_id, user_id, kind) SELECT p_day, u.id, p_user, 'fresh' FROM u;
    GET DIAGNOSTICS n = ROW_COUNT; v_added := v_added + n;
  END IF;

  -- 3. follow-ups due, earliest first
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

-- Every member at once (the head's "Distribute" button): carry-over and follow-ups first, then the pool in turns
-- (one lead to each member, then a second to each, ...), so a small pool is shared evenly. Returns tasks added.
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
    SELECT mb.id AS user_id, mb.name,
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

-- ---------------------------------------------------------------- call outcome
-- p_result: not_connected | interested | followup | not_interested | disqualified. Returns the label shown on the task.
CREATE OR REPLACE FUNCTION calling.record_outcome(p_lead bigint, p_actor_id bigint, p_actor text, p_result text,
                                                  p_date date DEFAULT NULL, p_reason text DEFAULT NULL, p_note text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE l calling.leads; s calling.settings; d date := calling.today(); v_lbl text; v_due date;
BEGIN
  SELECT * INTO l FROM calling.leads WHERE id = p_lead FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lead not found'; END IF;
  IF l.status IN ('not_interested', 'disqualified', 'not_connected') THEN RAISE EXCEPTION 'This lead is already closed'; END IF;
  IF l.status = 'new' THEN RAISE EXCEPTION 'This lead is not given to anyone yet'; END IF;
  SELECT * INTO s FROM calling.settings WHERE id = 1;

  IF p_result = 'not_connected' THEN
    IF l.status = 'followup' THEN
      UPDATE calling.leads SET due_date = d + 1, updated_at = now() WHERE id = p_lead;
      v_lbl := 'Not connected · follow-up moved to tomorrow';
    ELSIF l.status = 'interested' THEN
      v_lbl := 'Not connected';
    ELSIF l.nc_count >= 1 THEN
      UPDATE calling.leads SET status = 'not_connected', nc_count = l.nc_count + 1, due_date = NULL, retry_after = NULL, closed_at = now(), updated_at = now() WHERE id = p_lead;
      v_lbl := 'Not connected twice · closed';
    ELSE
      UPDATE calling.leads SET status = 'retry', nc_count = 1, due_date = d + 1,
             retry_after = ((d + 1)::timestamp + make_interval(hours => s.retry_hour)) AT TIME ZONE 'Asia/Kolkata', updated_at = now()
      WHERE id = p_lead;
      v_lbl := format('Not connected · try again %s after %s', to_char(d + 1, 'DD Mon'), to_char(make_time(s.retry_hour, 0, 0), 'HH12 AM'));
    END IF;
  ELSIF p_result = 'interested' THEN
    UPDATE calling.leads SET status = 'interested', due_date = NULL, retry_after = NULL, updated_at = now() WHERE id = p_lead;
    v_lbl := 'Connected · Interested';
  ELSIF p_result = 'followup' THEN
    v_due := CASE WHEN p_date IS NULL OR p_date <= d THEN d + 1 ELSE p_date END;
    UPDATE calling.leads SET status = 'followup', due_date = v_due, retry_after = NULL, updated_at = now() WHERE id = p_lead;
    v_lbl := 'Connected · Follow-up on ' || to_char(v_due, 'DD Mon');
  ELSIF p_result = 'not_interested' THEN
    UPDATE calling.leads SET status = 'not_interested', due_date = NULL, retry_after = NULL, closed_at = now(), updated_at = now() WHERE id = p_lead;
    v_lbl := 'Connected · Not interested';
  ELSIF p_result = 'disqualified' THEN
    UPDATE calling.leads SET status = 'disqualified', reason = p_reason, due_date = NULL, retry_after = NULL, closed_at = now(), updated_at = now() WHERE id = p_lead;
    v_lbl := 'Disqualified' || coalesce(' · ' || nullif(btrim(p_reason), ''), '');
  ELSE
    RAISE EXCEPTION 'Unknown result %', p_result;
  END IF;

  UPDATE calling.tasks SET done_at = now(), outcome = v_lbl WHERE day = d AND lead_id = p_lead AND done_at IS NULL;
  INSERT INTO calling.events (lead_id, actor_id, actor, action, detail)
  VALUES (p_lead, p_actor_id, p_actor, p_result, v_lbl || coalesce(' — ' || nullif(btrim(p_note), ''), ''));
  RETURN v_lbl;
END $$;
