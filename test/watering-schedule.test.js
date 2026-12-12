import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createEnv } from "./helpers/d1.js";
import { getWateringSchedule, updateWateringSchedule, runWateringSchedule } from "../src/watering-schedule.js";
import worker from "../src/worker.js";

const EVENING = Date.parse("2026-11-02T20:00:00+08:00");

function setup(t, options = {}) {
  let clock = EVENING;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    tick((clock - EVENING + ms) / 1000);
    callback();
  });
  const env = createEnv(t, options);
  const published = [];
  let activeEvent = null;
  let sequence = 0;
  const device = () => env.sqlite.prepare("SELECT * FROM device_state").get();
  function setDevice(values) {
    env.sqlite.prepare(`UPDATE device_state SET ${Object.keys(values).map((key) => `${key} = ?`).join(",")}`)
      .run(...Object.values(values));
  }
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://broker.example.invalid/api/v5/publish");
    const message = JSON.parse(request.body);
    published.push({ ...message, at: clock / 1000 });
    if (options.simulate) {
      const d = device();
      const now = clock / 1000;
      const command = message.payload;
      if (command === "water" && !d.pump && d.state !== "soaking" && d.daily < d.max_daily) {
        const id = `event-${++sequence}`;
        activeEvent = { id, start: now };
        env.sqlite.prepare(`INSERT INTO watering_events (event_id, device_id, source, started_at,
          planned_seconds, actual_seconds, pump_on_confirmed, result, last_phase, updated_at)
          VALUES (?, 'niuniu-main', 'MANUAL_WEB', ?, 60, 0, 1, 'OK', 'STARTED', ?)`
        ).run(id, now, now);
        setDevice({ daily: d.daily + 1, pump: 1, state: "pumping", event_id: id });
        if (options.startDelay) tick((clock - EVENING) / 1000 + options.startDelay);
        if (options.lostStartReply) throw new Error("start response lost");
      } else if (command === "stop" && d.pump && !options.dropStop &&
          !(options.dropFirst && published.filter(m => m.payload === "stop").length === 1)) {
        stopEvent(now, "MANUAL_STOP");
      } else if (command === "auto_off") setDevice({ auto_mode: 0 });
      else if (command === "auto_on") setDevice({ auto_mode: 1 });
    }
    return new Response("{}", { status: 200 });
  });
  function stopEvent(at, result) {
    activeEvent.stop = at;
    activeEvent.result = result;
    env.sqlite.prepare(`UPDATE watering_events SET stopped_at = ?, actual_seconds = ?,
      pump_off_confirmed = 1, result = ?, last_phase = 'STOPPED', updated_at = ? WHERE event_id = ?`
    ).run(at, at - activeEvent.start, result, at, activeEvent.id);
    setDevice({ pump: 0, state: "soaking", ts: at });
  }
  function tick(seconds, { fresh = true } = {}) {
    clock = EVENING + seconds * 1000;
    if (options.simulate && activeEvent) {
      const now = clock / 1000;
      if (!activeEvent.stop && now >= activeEvent.start + 60) {
        stopEvent(activeEvent.start + 60, "PLANNED_COMPLETE");
      }
      if (activeEvent.stop && now >= activeEvent.stop + 90) {
        env.sqlite.prepare("UPDATE watering_events SET verified_at = ?, result = ?, last_phase = 'VERIFIED' WHERE event_id = ?")
          .run(activeEvent.stop + 90, activeEvent.result === "PLANNED_COMPLETE" ? "OK" : activeEvent.result, activeEvent.id);
        setDevice({ state: device().daily >= device().max_daily ? "locked" : "monitoring", event_id: null });
        activeEvent = null;
      }
    }
    if (fresh) setDevice({ ts: clock / 1000 });
  }
  const run = () => runWateringSchedule(env, clock);
  const read = () => getWateringSchedule(env);
  async function complete() {
    await run();
    for (let minute = 1; minute <= 24; minute++) {
      tick(minute * 60);
      await run();
      const result = await read();
      if (result.lastRun.status !== "running") return result;
    }
    throw new Error("Simulated sequence did not finish");
  }
  return { env, published, device, setDevice, tick, run, read, complete };
}

test("defaults, switch and time persist without a firmware capability flag", async (t) => {
  const { env, read } = setup(t);
  const initial = await getWateringSchedule(env, EVENING - 60000);
  assert.deepEqual([initial.enabled, initial.time, initial.durationSeconds, initial.repetitions, initial.requiresFirmwareUpdate],
    [true, "20:00", 30, 1, false]);
  assert.equal(initial.nextRunAt, EVENING / 1000);
  await updateWateringSchedule(env, { enabled: false, time: "21:15", version: 1 }, "owner");
  env.sqlite.exec(readFileSync(new URL("../migrations/0003_watering_schedule.sql", import.meta.url), "utf8"));
  const saved = await read();
  assert.deepEqual([saved.enabled, saved.time, saved.nextRunAt], [false, "21:15", null]);
});

test("existing schedule schema upgrades lazily without changing settings", async (t) => {
  const { env, read } = setup(t, { migrateSchedule: true });
  assert.equal((await read()).version, 1);
  assert.ok(env.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'watering_schedule_sequence'").get());
});

test("invalid or stale settings cannot overwrite the saved schedule", async (t) => {
  const { env, read } = setup(t);
  for (const changes of [{ time: "24:00" }, { time: "20:61" }, { time: "8:00" }, { time: 2000 }, { enabled: "true" }, { version: 0 }]) {
    assert.equal((await updateWateringSchedule(env, { enabled: true, time: "20:00", version: 1, ...changes }, "owner")).status, 400);
  }
  assert.equal((await updateWateringSchedule(env, { enabled: false, time: "20:00", version: 1 }, "owner")).status, 200);
  assert.equal((await updateWateringSchedule(env, { enabled: true, time: "20:00", version: 1 }, "other")).status, 409);
  assert.equal((await read()).enabled, false);
});

test("one non-retained start and a stop 30 seconds later, including broker latency", async (t) => {
  const { complete, published, read, tick, run, device } = setup(t, { simulate: true, startDelay: 3 });
  const result = await complete();
  assert.equal(result.lastRun.status, "completed");
  assert.deepEqual(published.map(m => [m.payload, m.at - EVENING / 1000]), [["water", 0], ["stop", 30]]);
  assert.ok(published.every(m => m.topic === "niuniu/command" && !m.retain && m.qos === 0));
  assert.deepEqual([result.lastRun.progress.completedCount, result.lastRun.progress.actualSeconds, device().daily], [1, 30, 1]);
  tick(3600); await run();
  assert.equal(published.length, 2);
  assert.equal((await read()).lastRun.status, "completed");
});

test("a missed stop retries only stop, while firmware fallback is reported as an overrun", async (t) => {
  for (const missedBoth of [false, true]) {
    const { complete, published } = setup(t, { simulate: true, dropFirst: true, dropStop: missedBoth });
    const { lastRun } = await complete();
    assert.deepEqual(published.map(m => m.payload), ["water", "stop", "stop"]);
    assert.equal(lastRun.progress.actualSeconds, missedBoth ? 60 : 32);
    assert.equal(lastRun.status, missedBoth ? "failed" : "completed");
    if (missedBoth) assert.equal(lastRun.reason, "watering_overrun");
  }
});

test("a lost start response still schedules stop and never restarts the pump", async (t) => {
  t.mock.method(console, "error", () => {});
  const { complete, published, device } = setup(t, { simulate: true, lostStartReply: true });
  assert.equal((await complete()).lastRun.reason, "dispatch_uncertain");
  assert.deepEqual(published.map(m => m.payload), ["water", "stop"]);
  assert.equal(device().pump, 0);
});

test("reaching the daily device limit skips without resetting the counter", async (t) => {
  const { run, published } = setup(t, { simulate: true, device: { daily: 3, state: "locked", auto_mode: 1 } });
  assert.equal((await run()).reason, "daily_limit");
  assert.deepEqual(published, []);
});

test("soil automatic mode is paused and restored after one verified run", async (t) => {
  const { complete, published, device } = setup(t, { simulate: true, device: { auto_mode: 1 } });
  const result = await complete();
  assert.equal(result.lastRun.status, "completed");
  assert.equal(published[0].payload, "auto_off");
  assert.equal(published.at(-1).payload, "auto_on");
  assert.equal(result.lastRun.progress.autoRestored, true);
  assert.equal(device().auto_mode, 1);
});

test("concurrent cron deliveries publish only one start and stop", async (t) => {
  const { run, tick, published, read } = setup(t, { simulate: true, migrateSchedule: true });
  await read();
  await Promise.all(Array.from({ length: 8 }, () => run()));
  tick(180);
  await Promise.all(Array.from({ length: 8 }, () => run()));
  assert.deepEqual(published.map(m => m.payload), ["water", "stop"]);
  assert.equal((await read()).lastRun.progress.completedCount, 1);
});

test("a stop acknowledgement alone never substitutes for soak verification", async (t) => {
  const { env, run, tick, published, read } = setup(t, { simulate: true });
  await run();
  tick(60); await run();
  assert.equal((await read()).lastRun.status, "running");
  tick(420);
  env.sqlite.exec("UPDATE watering_events SET last_phase = 'STOPPED', verified_at = NULL");
  await run();
  assert.equal((await read()).lastRun.reason, "watering_unconfirmed");
  assert.deepEqual(published.map(m => m.payload), ["water", "stop"]);
});

for (const manual of [false, true]) {
  test(`a mid-run ${manual ? "manual stop" : "settings change"} cannot abandon the stop timer or restart watering`, async (t) => {
    const { env, run, tick, published, read, device } = setup(t, { simulate: true });
    let resume;
    t.mock.method(globalThis, "setTimeout", (cb, ms) => {
      resume = () => { tick(30); cb(); };
    });
    const task = run();
    await new Promise(resolve => setImmediate(resolve));
    tick(10);
    assert.equal(device().pump, 1);
    if (manual) {
      const response = await worker.fetch(new Request("https://garden.example/api/command", {
        method: "POST", headers: { "Cf-Access-Authenticated-User-Email": "owner@example.test", "content-type": "application/json" },
        body: JSON.stringify({ command: "stop" }),
      }), env);
      assert.equal(response.status, 200);
      assert.equal(device().pump, 0);
    } else {
      await updateWateringSchedule(env, { enabled: false, time: "20:00", version: 1 }, "owner");
    }
    resume();
    await new Promise(resolve => setImmediate(resolve));
    resume();
    await task;
    assert.equal(device().pump, 0);
    tick(180);
    if (!manual) await updateWateringSchedule(env, { enabled: true, time: "20:03", version: 2 }, "owner");
    await run();
    assert.equal(published.filter(m => m.payload === "water").length, 1);
    assert.equal((await read()).lastRun.reason, manual ? "manual_stop" : "settings_changed");
  });
}

test("device-reported early stop aborts the batch rather than making up the remaining water", async (t) => {
  const { env, run, tick, published, read } = setup(t, { simulate: true });
  await run();
  tick(60);
  env.sqlite.exec("UPDATE watering_events SET result = 'MANUAL_STOP', actual_seconds = 20");
  await run();
  assert.equal((await read()).lastRun.reason, "watering_interrupted");
  tick(180); await run();
  assert.equal(published.filter(m => m.payload === "water").length, 1);
});

test("lost delivery never republishes a water command after a Worker restart", async (t) => {
  const { env, run, tick, published, read } = setup(t);
  await run();
  tick(60);
  const restarted = await import(`../src/watering-schedule.js?restart=${Date.now()}`);
  await restarted.runWateringSchedule(env, Date.now());
  tick(420); await run();
  assert.equal((await read()).lastRun.reason, "watering_unconfirmed");
  assert.equal(published.filter(m => m.payload === "water").length, 1);
});

test("off switch, wrong minute and expired triggers cannot start a batch", async (t) => {
  const { env, published } = setup(t);
  assert.equal((await runWateringSchedule(env, EVENING - 60000)).status, "not_due");
  assert.equal((await runWateringSchedule(env, EVENING - 180000)).reason, "expired_trigger");
  await updateWateringSchedule(env, { enabled: false, time: "20:00", version: 1 }, "owner");
  assert.equal((await runWateringSchedule(env, EVENING)).status, "not_due");
  assert.equal(published.length, 0);
});

test("custom time uses the Beijing date across the UTC date boundary", async (t) => {
  const { env, tick, run, read } = setup(t);
  await updateWateringSchedule(env, { enabled: true, time: "00:30", version: 1 }, "owner");
  tick(4.5 * 3600);
  await run();
  assert.equal((await read()).lastRun.local_date, "2026-11-03");
});

for (const [label, device, reason] of [
  ["stale device", { ts: EVENING / 1000 - 91 }, "device_offline"],
  ["reported offline", { payload_json: '{"online":false}' }, "device_offline"],
  ["malformed status", { payload_json: "bad-json" }, "device_offline"],
  ["test firmware", { test: 1 }, "test_mode"],
  ["sensor fault", { sensor_valid: 0 }, "sensor_fault"],
  ["running pump", { pump: 1, state: "pumping" }, "device_busy"],
  ["soaking", { state: "soaking" }, "device_busy"],
]) {
  test(`${label} skips the batch without starting a pump`, async (t) => {
    const { run, read, published } = setup(t, { device });
    assert.deepEqual(await run(), { status: "skipped", reason });
    assert.equal((await read()).lastRun.reason, reason);
    assert.equal(published.length, 0);
  });
}

test("broker offline, failure and ambiguous delivery stop the batch without a retry", async (t) => {
  for (const [httpStatus, reason] of [[202, "subscriber_offline"], [503, "emqx_publish_failed"], [0, "dispatch_uncertain"]]) {
    const { run, tick, read } = setup(t);
    const attempts = [];
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (_, request) => {
      attempts.push(JSON.parse(request.body).payload);
      if (!httpStatus) throw new Error("network timeout");
      return new Response("{}", { status: httpStatus });
    });
    await run(); tick(60); await run();
    assert.equal((await read()).lastRun.reason, reason);
    assert.equal(attempts.filter(c => c === "water").length, 1);
  }
});

test("Access protects schedule writes, and saving settings never starts a pump", async (t) => {
  const { env, published } = setup(t);
  const url = "https://garden.example/api/watering-schedule";
  assert.equal((await worker.fetch(new Request(url), env)).status, 200);
  assert.equal((await worker.fetch(new Request(url, { method: "PUT", body: "{}" }), env)).status, 403);
  const headers = { "Cf-Access-Authenticated-User-Email": "owner@example.test", "content-type": "application/json" };
  assert.equal((await worker.fetch(new Request(url, { method: "PUT", headers, body: "{" }), env)).status, 400);
  assert.equal((await worker.fetch(new Request(url, { method: "PUT", headers,
    body: JSON.stringify({ enabled: false, time: "19:45", version: 1 }) }), env)).status, 200);
  assert.equal(published.length, 0);
});

test("minute cron stays alive through the 30-second stop without fetching weather", async (t) => {
  const { env, published } = setup(t, { simulate: true });
  const tasks = [];
  await worker.scheduled({ cron: "* * * * *", scheduledTime: EVENING }, env, { waitUntil(task) { tasks.push(task); } });
  await Promise.all(tasks);
  assert.equal(published.filter(m => m.payload === "water").length, 1);
  assert.deepEqual(published.map(m => [m.payload, m.at - EVENING / 1000]), [["water", 0], ["stop", 30]]);
});
