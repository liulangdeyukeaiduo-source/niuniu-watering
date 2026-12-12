import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export function createEnv(t, { migrateSchedule = false, device = {} } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../../migrations/0001_worker_core.sql", import.meta.url), "utf8"));
  if (migrateSchedule) {
    sqlite.exec(readFileSync(new URL("../../migrations/0003_watering_schedule.sql", import.meta.url), "utf8"));
  }
  const DB = {
    prepare(sql) {
      let params = {};
      const statement = () => sqlite.prepare(sql);
      return {
        bind(...values) { params = Object.fromEntries(values.map((value, i) => [i + 1, value])); return this; },
        async first() { return statement().get(params) || null; },
        async all() { return { results: statement().all(params) }; },
        async run() { return { success: true, meta: statement().run(params) }; },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
  const defaults = {
    device_id: "niuniu-main", ts: Math.floor(Date.now() / 1000), sensor_valid: 1,
    state: "monitoring", daily: 0, max_daily: 3, pump: 0, test: 0,
    payload_json: JSON.stringify({ online: true }),
    auto_mode: 0,
  };
  const values = { ...defaults, ...device };
  sqlite.prepare(`INSERT INTO device_state (${Object.keys(values).join(",")})
    VALUES (${Object.keys(values).map(() => "?").join(",")})`).run(...Object.values(values));
  return {
    DB, sqlite, REQUIRE_ACCESS: "true",
    EMQX_API_BASE: "https://broker.example.invalid/api/v5",
    EMQX_APP_ID: "test-app", EMQX_APP_SECRET: "test-only",
  };
}
