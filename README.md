# niuniu-watering

妞妞自动浇花系统 V3。

## Architecture

- ESP32-S3 publishes MQTT status and watering events to EMQX Cloud Global (Asia-Pacific).
- EMQX forwards status/events to the Worker webhook endpoint.
- The Worker stores state and history in Cloudflare D1.
- The browser talks only to the Worker over HTTPS; MQTT credentials are never exposed to the browser.
- Remote commands are published to `niuniu/command` through the EMQX Deployment REST API.
- Remote control is locked until Cloudflare Access is enabled (`REQUIRE_ACCESS=true`).

## MQTT topics

- `niuniu/status`: ESP32 -> cloud, current device state.
- `niuniu/command`: cloud -> ESP32, control commands.
- `niuniu/watering/event`: ESP32 -> cloud, watering lifecycle events.

## Worker endpoints

- `GET /api/health`
- `GET /api/status`
- `GET /api/history?days=7`
- `GET /api/watering-events?days=7`
- `GET /api/watering-schedule`
- `PUT /api/watering-schedule`
- `POST /api/command`
- `POST /ingest/emqx`

## Evening watering

The Worker checks the schedule every minute. The production schedule runs at 00:00 Asia/Shanghai, using one 60-second firmware watering cycle. The dashboard stores the enabled state and start time in D1. The separate 15-minute trigger refreshes weather data.

## D1

Existing tables are preserved:

- `soil_history`
- `weather_history`

V3 adds:

- `device_state`
- `watering_events`
- `command_audit`

The SQL source of truth is `migrations/0001_worker_core.sql`. The Worker also runs idempotent `CREATE TABLE IF NOT EXISTS` statements on API bootstrap so a first deployment cannot fail only because a migration has not yet been applied.

## Secrets

Configure these in Cloudflare, never commit their values:

- `EMQX_APP_SECRET`
- `EMQX_WEBHOOK_TOKEN`

Non-secret deployment configuration lives in `wrangler.jsonc`.


## Global EMQX deployment (2026-09-18)

- MQTT host: `h1730b1a.ala.asia-southeast1.emqxsl.com`
- MQTT TLS port: `8883`
- WSS port: `8084`
- REST API base: `https://h1730b1a.ala.asia-southeast1.emqxsl.com:8443/api/v5`
- Deployment App ID: `z8668161`
- `EMQX_APP_SECRET` remains a Cloudflare Worker Secret and must be updated in the Cloudflare dashboard; it is never committed to Git.
- The previous Shenzhen deployment is retained only as a rollback path until the ESP32 cutover is fully verified.

## Runtime bootstrap note

Worker runtime schema bootstrap never stores D1 I/O promises in module-global state. Only a plain boolean is cached per isolate after successful idempotent DDL, avoiding cross-request I/O reuse.


## D1 read-budget optimization (2026-09-18)

The dashboard is designed to stay within the D1 free-tier read budget:

- Current device state is fetched by `device_state.device_id` primary key.
- Legacy fallback reads the newest `soil_history` row by integer primary key `id`, not by an unindexed timestamp sort.
- History endpoints use bounded recent-row reads (default 2,000 soil + 2,000 weather + 200 watering rows maximum per request) and filter the requested time window in the Worker.
- Browser polling pauses while the tab is hidden.
- Status polling is 15 seconds; watering-event polling is 5 minutes, with immediate refresh after a command.
- Timestamp indexes are provided in migration `0002_query_indexes.sql` for production application after quota reset/approval.

## 冬季定时浇水（2026-12-12）

每天按控制台保存的北京时间浇水一次，目标 30 秒。开关和开始时间保存在 D1，关闭网页后仍然运行。当天不会重复启动，达到设备每日上限时跳过。手动浇水和土壤自动模式独立于定时计划。

现有 ESP32 的 `water` 指令固定运行 60 秒。云端从发送启动指令时开始计时，30 秒时发 `stop`，2 秒后仍未确认停泵则再发一次停止指令。即使启动响应丢失或中途关闭计划也会尝试停泵。网络延迟会影响实际时长，断网或云端中断时仍由固件在约 60 秒停泵。

停泵后设备等待 90 秒渗透复测。只有定时任务发过停止指令、设备确认开关泵、报告时长在 28–32 秒内、复测结果为 `VERIFIED/MANUAL_STOP` 且恢复空闲，才记为完成。超时或提前停止不补浇。正常完成时恢复原先开启的土壤自动模式。

运行 `npm test` 可在 Node.js 22.13+ 上用内存 SQLite 和模拟设备验证，不会启动真实水泵。
