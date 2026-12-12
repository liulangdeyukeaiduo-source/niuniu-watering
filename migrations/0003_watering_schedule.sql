CREATE TABLE IF NOT EXISTS watering_schedule (
  id TEXT PRIMARY KEY CHECK (id = 'evening'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  time TEXT NOT NULL DEFAULT '20:00',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watering_schedule_runs (
  schedule_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  emqx_http_status INTEGER,
  PRIMARY KEY (schedule_id, local_date)
);

INSERT OR IGNORE INTO watering_schedule (id, updated_at, updated_by)
VALUES ('evening', unixepoch(), 'initial');
