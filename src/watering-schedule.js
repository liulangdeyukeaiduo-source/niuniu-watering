const SCHEDULE_ID = "evening";
const DEVICE_ID = "niuniu-main";
const CYCLES = 1;
const CYCLE_SECONDS = 30;
const FIRMWARE_SECONDS = 60;
const UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_TRIGGER_DELAY_MS = 120_000;
const MAX_BATCH_SECONDS = 40 * 60;
const COMMAND_TIMEOUT_SECONDS = 120;
const WATER_TIMEOUT_SECONDS = 6 * 60;
const SEQUENCE_SCHEMA = `CREATE TABLE IF NOT EXISTS watering_schedule_sequence (
  schedule_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  state_json TEXT NOT NULL,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (schedule_id, local_date)
)`;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS watering_schedule (
    id TEXT PRIMARY KEY CHECK (id = 'evening'),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    time TEXT NOT NULL DEFAULT '20:00',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS watering_schedule_runs (
    schedule_id TEXT NOT NULL, local_date TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL, attempted_at INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT, emqx_http_status INTEGER,
    PRIMARY KEY (schedule_id, local_date)
  )`,
  `INSERT OR IGNORE INTO watering_schedule (id, updated_at, updated_by)
   VALUES ('evening', unixepoch(), 'initial')`,
  SEQUENCE_SCHEMA
];
async function readSchedule(env) {
  const query = () => env.DB.prepare("SELECT * FROM watering_schedule WHERE id = ?1").bind(SCHEDULE_ID).first();
  try {
    const row = await query();
    if (row) return row;
  } catch (error) {
    if (!String(error?.message).includes("no such table: watering_schedule")) throw error;
  }
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  return query();
}
async function readLatestSequence(env) {
  const query = () => env.DB.prepare(
    `SELECT s.*, r.status, r.reason FROM watering_schedule_sequence s
     JOIN watering_schedule_runs r USING (schedule_id, local_date)
     WHERE s.schedule_id = ?1 ORDER BY s.local_date DESC LIMIT 1`
  ).bind(SCHEDULE_ID).first();
  try {
    return await query();
  } catch (error) {
    if (!String(error?.message).includes("no such table: watering_schedule_sequence")) throw error;
    await env.DB.prepare(SEQUENCE_SCHEMA).run();
    return query();
  }
}
function localParts(timestampMs) {
  const local = new Date(timestampMs + UTC_OFFSET_MS).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}
function nextRunAt(schedule, lastRun, now) {
  if (!schedule.enabled) return null;
  const { date } = localParts(now);
  let next = Date.parse(`${date}T${schedule.time}:00+08:00`);
  if (next <= now || lastRun?.local_date === date) next += 24 * 60 * 60 * 1000;
  return Math.floor(next / 1000);
}
function progress(state) {
  return {
    completedCount: state.completed,
    issuedCount: state.issued,
    actualSeconds: state.actualSeconds,
    resetCount: state.resetCount,
    phase: state.phase,
    pendingCommand: state.pending?.command || null,
    autoPaused: state.autoPaused,
    autoRestored: state.autoRestored || false
  };
}
export async function getWateringSchedule(env, now = Date.now()) {
  const schedule = await readSchedule(env);
  const lastRun = await env.DB.prepare(
    "SELECT * FROM watering_schedule_runs WHERE schedule_id = ?1 ORDER BY local_date DESC LIMIT 1"
  ).bind(SCHEDULE_ID).first();
  const sequence = await readLatestSequence(env);
  return {
    id: SCHEDULE_ID,
    enabled: Boolean(schedule.enabled),
    time: schedule.time,
    timezone: "Asia/Shanghai",
    durationSeconds: CYCLES * CYCLE_SECONDS,
    repetitions: CYCLES,
    cycleSeconds: CYCLE_SECONDS,
    soakSeconds: 90,
    requiresFirmwareUpdate: false,
    version: schedule.version,
    nextRunAt: nextRunAt(schedule, lastRun, now),
    lastRun: lastRun ? {
      ...lastRun,
      progress: sequence?.local_date === lastRun.local_date ? progress(JSON.parse(sequence.state_json)) : null
    } : null
  };
}
export async function cancelWateringSequence(env, reason = "manual_override") {
  await readSchedule(env);
  await readLatestSequence(env);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE watering_schedule_sequence SET cancelled = 1
       WHERE schedule_id = ?1 AND local_date IN
         (SELECT local_date FROM watering_schedule_runs WHERE schedule_id = ?1 AND status IN ('claimed', 'running'))`
    ).bind(SCHEDULE_ID),
    env.DB.prepare(
      "UPDATE watering_schedule_runs SET status = 'cancelled', reason = ?1 WHERE schedule_id = ?2 AND status IN ('claimed', 'running')"
    ).bind(reason, SCHEDULE_ID)
  ]);
}
export async function updateWateringSchedule(env, body, actor) {
  if (typeof body?.enabled !== "boolean" || typeof body?.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time) || !Number.isSafeInteger(body?.version) || body.version < 1) {
    return { status: 400, error: "invalid_schedule", message: "请提供有效的开关状态、时间和版本。" };
  }
  await readSchedule(env);
  const result = await env.DB.prepare(
    `UPDATE watering_schedule SET enabled = ?1, time = ?2, version = version + 1, updated_at = ?3, updated_by = ?4
     WHERE id = ?5 AND version = ?6`
  ).bind(body.enabled ? 1 : 0, body.time, Math.floor(Date.now() / 1000), actor, SCHEDULE_ID, body.version).run();
  if (!result.meta?.changes) {
    return { status: 409, error: "schedule_changed", message: "设置已在其他页面更新，请刷新后重试。" };
  }
  await cancelWateringSequence(env, "settings_changed");
  return { status: 200, schedule: await getWateringSchedule(env) };
}
async function readDevice(env) {
  return env.DB.prepare(
    `SELECT ts, sensor_valid, state, daily, max_daily, pump, auto_mode, event_id, test, payload_json
     FROM device_state WHERE device_id = ?1`
  ).bind(DEVICE_ID).first();
}
function blockedReason(device, nowSeconds, { starting = false } = {}) {
  let payload;
  try {
    payload = JSON.parse(device?.payload_json || "{}");
  } catch {
    payload = {};
  }
  if (!device || payload.online !== true || nowSeconds - device.ts > 90 || device.ts > nowSeconds + 60) return "device_offline";
  if (device.test) return "test_mode";
  if (!device.sensor_valid) return "sensor_fault";
  if (device.daily == null || !Number.isFinite(device.max_daily) || device.max_daily < 1) return "invalid_device_status";
  if (starting && (device.pump || device.state === "pumping" || device.state === "soaking")) return "device_busy";
  if (!["monitoring", "pumping", "soaking", "locked"].includes(device.state)) return "device_locked";
  if (device.state === "locked" && device.daily < device.max_daily) return "device_locked";
  return null;
}
async function finishRun(env, date, status, reason = null, httpStatus = null) {
  await env.DB.prepare(
    `UPDATE watering_schedule_runs SET status = ?1, reason = ?2, emqx_http_status = ?3
     WHERE schedule_id = ?4 AND local_date = ?5 AND status IN ('claimed', 'running')`
  ).bind(status, reason, httpStatus, SCHEDULE_ID, date).run();
  return { status, reason };
}
async function persistState(env, sequence, state) {
  await env.DB.prepare(
    `UPDATE watering_schedule_sequence SET state_json = ?1
     WHERE schedule_id = ?2 AND local_date = ?3 AND lease_token = ?4`
  ).bind(JSON.stringify(state), SCHEDULE_ID, sequence.local_date, sequence.lease_token).run();
}
async function stillActive(env, sequence, state) {
  return env.DB.prepare(
    `SELECT s.schedule_id FROM watering_schedule_sequence s
     JOIN watering_schedule_runs r USING (schedule_id, local_date)
     JOIN watering_schedule w ON w.id = s.schedule_id
     WHERE s.schedule_id = ?1 AND s.local_date = ?2 AND s.lease_token = ?3
       AND s.cancelled = 0 AND r.status = 'running' AND w.enabled = 1 AND w.version = ?4`
  ).bind(SCHEDULE_ID, sequence.local_date, sequence.lease_token, state.scheduleVersion).first();
}
async function publish(env, command) {
  return fetch(`${env.EMQX_API_BASE.replace(/\/$/, "")}/publish`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${env.EMQX_APP_ID}:${env.EMQX_APP_SECRET}`)}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(command === "stop" ? 3000 : 10000),
    body: JSON.stringify({ topic: "niuniu/command", qos: 0, retain: false, payload: command, payload_encoding: "plain" }),
  });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The ESP32 only accepts a fixed 60s start and an independent stop. Keep the
// stop in this cron invocation, even if settings change or the start reply is lost.
async function stopScheduledPump(env, pending, deadline) {
  await wait(Math.max(0, deadline - Date.now()));
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      await wait(2000);
      const device = await readDevice(env).catch(() => null);
      if (device?.ts >= pending.stopRequestedAt && device.pump === 0 && device.state !== "pumping") return;
      if (Date.now() >= deadline + 15000) return;
    }
    pending.stopRequestedAt = Math.floor(Date.now() / 1000);
    try {
      const response = await publish(env, "stop");
      if (!response.ok || response.status === 202) console.warn("scheduled_stop_rejected", response.status);
    } catch {
      console.warn("scheduled_stop_uncertain");
    }
  }
}

async function dispatch(env, sequence, state, device, command, nowSeconds) {
  if (!(await stillActive(env, sequence, state))) return finishRun(env, sequence.local_date, "cancelled", "settings_changed");
  if (command === "water") state.issued++;
  if (command === "auto_off") state.autoPaused = true;
  state.pending = { command, at: nowSeconds, beforeTs: device.ts, eventId: null };
  state.phase = command === "water" ? "await_watering" : "await_ack";
  // Persist BEFORE publishing. A retry/restarted Worker waits for telemetry and never republishes.
  await persistState(env, sequence, state);
  if (!(await stillActive(env, sequence, state))) return { status: "cancelled", reason: "settings_changed" };
  const deadline = Date.now() + CYCLE_SECONDS * 1000;
  let response;
  try {
    response = await publish(env, command);
  } catch (error) {
    console.error("scheduled_watering_failed", { message: String(error?.message || error) });
  }
  if (response?.status === 202) return finishRun(env, sequence.local_date, "failed", "subscriber_offline", 202);
  if (command === "water") await stopScheduledPump(env, state.pending, deadline);
  if (!response) return finishRun(env, sequence.local_date, "failed", "dispatch_uncertain");
  if (!response.ok) return finishRun(env, sequence.local_date, "failed", "emqx_publish_failed", response.status);
  return { status: "running", command, completedCount: state.completed };
}

async function advanceSequence(env, sequence, nowSeconds) {
  const token = crypto.randomUUID();
  const lease = await env.DB.prepare(
    `UPDATE watering_schedule_sequence SET lease_token = ?1, lease_until = ?2
     WHERE schedule_id = ?3 AND local_date = ?4 AND lease_until <= ?5 AND cancelled = 0`
  ).bind(token, nowSeconds + 90, SCHEDULE_ID, sequence.local_date, nowSeconds).run();
  if (!lease.meta?.changes) return { status: "locked" };
  sequence.lease_token = token;
  const latest = await env.DB.prepare(
    "SELECT state_json FROM watering_schedule_sequence WHERE schedule_id = ?1 AND local_date = ?2 AND lease_token = ?3"
  ).bind(SCHEDULE_ID, sequence.local_date, token).first();
  const state = JSON.parse(latest.state_json);
  try {
    if (!await stillActive(env, sequence, state)) return await finishRun(env, sequence.local_date, "cancelled", "settings_changed");
    if (nowSeconds - state.startedAt > MAX_BATCH_SECONDS) return await finishRun(env, sequence.local_date, "failed", "batch_timeout");
    if (!env.EMQX_API_BASE || !env.EMQX_APP_ID || !env.EMQX_APP_SECRET) {
      return await finishRun(env, sequence.local_date, "failed", "emqx_not_configured");
    }
    const device = await readDevice(env);
    const reason = blockedReason(device, nowSeconds);
    if (reason) return await finishRun(env, sequence.local_date, "failed", reason);
    if (state.phase === "await_ack") {
      const pending = state.pending;
      const fresh = device.ts > pending.beforeTs && device.ts >= pending.at;
      const acknowledged = fresh && (pending.command === "auto_off" ? !device.auto_mode : pending.command === "auto_on" ? Boolean(device.auto_mode) : device.daily === 0 && device.state === "monitoring" && !device.pump);
      if (!acknowledged) {
        if (nowSeconds - pending.at > COMMAND_TIMEOUT_SECONDS) return await finishRun(env, sequence.local_date, "failed", "command_unconfirmed");
        return { status: "waiting", command: pending.command };
      }
      if (pending.command === "auto_on") {
        state.autoRestored = true;
        state.phase = "done";
        return await finishRun(env, sequence.local_date, "completed");
      }
      if (pending.command === "auto_off") state.autoPaused = true;
      if (pending.command === "reset_daily") state.resetCount++;
      state.pending = null;
      state.phase = "ready";
    }
    if (state.phase === "await_watering") {
      const pending = state.pending;
      const found = await env.DB.prepare(
        `SELECT event_id, source, started_at, verified_at, planned_seconds, actual_seconds,
                pump_on_confirmed, pump_off_confirmed, last_phase, result
         FROM watering_events WHERE device_id = ?1
           AND started_at >= ?2 AND started_at <= ?3 ORDER BY started_at LIMIT 2`
      ).bind(DEVICE_ID, pending.at - 5, pending.at + 120).all();
      const events = found.results || [];
      if (events.length > 1) return await finishRun(env, sequence.local_date, "failed", "unexpected_watering");
      const event = events[0];
      if (event) {
        if (event.source !== "MANUAL_WEB" || device.pump && device.event_id && device.event_id !== event.event_id) {
          return await finishRun(env, sequence.local_date, "cancelled", "unexpected_watering");
        }
        if (pending.eventId && pending.eventId !== event.event_id) return await finishRun(env, sequence.local_date, "failed", "unexpected_watering");
        pending.eventId = event.event_id;
        if (event.planned_seconds !== FIRMWARE_SECONDS || ["START_FAILED", "STOP_FAILED"].includes(event.last_phase)) {
          return await finishRun(env, sequence.local_date, "failed", "watering_failed");
        }
        if (["STOPPED", "VERIFIED"].includes(event.last_phase) && event.pump_off_confirmed) {
          state.actualSeconds = event.actual_seconds;
          if (event.actual_seconds > CYCLE_SECONDS + 2) {
            return await finishRun(env, sequence.local_date, "failed", "watering_overrun");
          }
          if (!pending.stopRequestedAt || event.result !== "MANUAL_STOP" || event.actual_seconds < CYCLE_SECONDS - 2) {
            return await finishRun(env, sequence.local_date, "cancelled", "watering_interrupted");
          }
        }
        if (event.last_phase === "VERIFIED" && event.verified_at && event.pump_on_confirmed &&
            event.pump_off_confirmed &&
            device.ts >= event.verified_at && !device.pump && ["monitoring", "locked"].includes(device.state)) {
          state.completed++;
          state.pending = null;
          state.phase = "ready";
        }
      }
      if (state.phase === "await_watering") {
        if (nowSeconds - pending.at > WATER_TIMEOUT_SECONDS) return await finishRun(env, sequence.local_date, "failed", "watering_unconfirmed");
        return { status: "waiting", command: "water", completedCount: state.completed };
      }
    }
    if (state.phase !== "ready") return await finishRun(env, sequence.local_date, "failed", "invalid_sequence");
    if (device.pump || device.state === "pumping" || device.state === "soaking") return { status: "waiting", reason: "device_busy" };
    if (state.completed >= CYCLES) {
      if (state.restoreAuto && !device.auto_mode) return await dispatch(env, sequence, state, device, "auto_on", nowSeconds);
      state.phase = "done";
      return await finishRun(env, sequence.local_date, "completed");
    }
    if (state.issued >= CYCLES) return await finishRun(env, sequence.local_date, "failed", "watering_unconfirmed");
    if (device.daily >= device.max_daily) return await finishRun(env, sequence.local_date, "skipped", "daily_limit");
    if (device.auto_mode) {
      if (state.autoPaused || state.issued) return await finishRun(env, sequence.local_date, "cancelled", "manual_override");
      return await dispatch(env, sequence, state, device, "auto_off", nowSeconds);
    }
    return await dispatch(env, sequence, state, device, "water", nowSeconds);
  } finally {
    await persistState(env, sequence, state);
    await env.DB.prepare(
      "UPDATE watering_schedule_sequence SET lease_token = NULL, lease_until = 0 WHERE schedule_id = ?1 AND local_date = ?2 AND lease_token = ?3"
    ).bind(SCHEDULE_ID, sequence.local_date, token).run();
  }
}
export async function runWateringSchedule(env, scheduledTime, now = Date.now()) {
  if (!Number.isFinite(scheduledTime) || now < scheduledTime || now - scheduledTime > MAX_TRIGGER_DELAY_MS) {
    return { status: "ignored", reason: "expired_trigger" };
  }
  const schedule = await readSchedule(env);
  const active = await readLatestSequence(env);
  if (active?.status === "running") return advanceSequence(env, active, Math.floor(now / 1000));
  const local = localParts(scheduledTime);
  if (!schedule.enabled || local.time !== schedule.time) return { status: "not_due" };
  const claim = await env.DB.prepare(
    `INSERT OR IGNORE INTO watering_schedule_runs
       (schedule_id, local_date, scheduled_at, attempted_at, status)
     SELECT id, ?1, ?2, ?3, 'claimed' FROM watering_schedule
     WHERE id = ?4 AND enabled = 1 AND version = ?5 AND time = ?6`
  ).bind(local.date, Math.floor(scheduledTime / 1000), Math.floor(now / 1000), SCHEDULE_ID, schedule.version, schedule.time).run();
  if (!claim.meta?.changes) return { status: "not_claimed" };
  const device = await readDevice(env);
  const reason = blockedReason(device, Math.floor(now / 1000), { starting: true });
  if (reason) return finishRun(env, local.date, "skipped", reason);
  const state = {
    phase: "ready",
    issued: 0,
    completed: 0,
    actualSeconds: 0,
    resetCount: 0,
    restoreAuto: Boolean(device.auto_mode),
    autoPaused: false,
    pending: null,
    startedAt: Math.floor(now / 1000),
    scheduleVersion: schedule.version
  };
  await env.DB.batch([
    env.DB.prepare("INSERT INTO watering_schedule_sequence (schedule_id, local_date, state_json) VALUES (?1, ?2, ?3)").bind(SCHEDULE_ID, local.date, JSON.stringify(state)),
    env.DB.prepare("UPDATE watering_schedule_runs SET status = 'running' WHERE schedule_id = ?1 AND local_date = ?2 AND status = 'claimed'").bind(SCHEDULE_ID, local.date)
  ]);
  return advanceSequence(env, { local_date: local.date }, Math.floor(now / 1000));
}
