-- 061 (2026-11-30): every BDE action that should come with a call, one row each, with WHO did it - for the BDE activity check on
-- Lead Call Analytics (a stage change / IC status change / follow-up task needs a dial or a connected Callyzer call by that BDE in the
-- 2 hours before it). salesforce.lead_stage / ic_status keep only each record's latest change and lead_calls only a per-lead summary, so
-- the events are kept here as they come from Salesforce:
--   kind 'stage' = Lead_Master__History (Field Lead_Stage__c), 'ic' = Interested_Course__History (Field Status__c), 'task' = Task (a call log).
-- Filled by the sync (sync.ts syncBdeEvents) since 16 Oct 2026, when Callyzer starts. The repository holds this definition only, never data.

CREATE TABLE IF NOT EXISTS salesforce.bde_events (
  id         text PRIMARY KEY,          -- the Salesforce history / task id
  kind       text NOT NULL,             -- stage | ic | task
  lead_id    text,                      -- the Lead Master (for an IC or a task on an IC: its lead)
  ic_id      text,                      -- the Interested Course (ic events, tasks logged on an IC)
  old_value  text,                      -- stage / status before (stage, ic)
  new_value  text,                      -- stage / status after (stage, ic); the Reason (task)
  actor_id   text,                      -- who: history CreatedById, task CreatedById
  owner_id   text,                      -- task OwnerId
  subject    text,                      -- task Subject
  at         timestamptz NOT NULL,      -- history / task CreatedDate
  _synced_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bde_events_at ON salesforce.bde_events (at);
CREATE INDEX IF NOT EXISTS bde_events_actor_at ON salesforce.bde_events (actor_id, at);
CREATE INDEX IF NOT EXISTS bde_events_lead ON salesforce.bde_events (lead_id);
GRANT SELECT ON salesforce.bde_events TO metabase_ro;
