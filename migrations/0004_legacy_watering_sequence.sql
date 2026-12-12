CREATE TABLE IF NOT EXISTS watering_schedule_sequence (
  schedule_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  state_json TEXT NOT NULL,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (schedule_id, local_date)
);
