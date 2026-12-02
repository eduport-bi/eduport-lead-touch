-- 073 (2026-12-02): how often each page view is opened, per role and day (user, 2 Dec 2026: "do 4"). The Worker adds one per
-- opening (api/src/usage.ts); after each data change the refresh pre-calculates the most-opened views of the last 7 days.
-- A preset date range is stored as the preset (_rel=30d) so tomorrow's refresh asks for tomorrow's dates. Rows older than 30 days
-- are deleted by the refresh. Safe at any time: a new table only.
CREATE TABLE IF NOT EXISTS app_auth.view_usage (
  path  text NOT NULL,
  query text NOT NULL,
  role  text NOT NULL,
  day   date NOT NULL,
  hits  int  NOT NULL DEFAULT 0,
  PRIMARY KEY (path, query, role, day)
);
CREATE INDEX IF NOT EXISTS view_usage_day ON app_auth.view_usage (day);
