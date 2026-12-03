# Manage (S-19)

A thin admin tool for the license database: browse balls (sensors) and customers, and change a closed list of values. It runs as Python scripts on this PC, reached from spec-web at `/manage` (admin login plus a second password). No Lambda, no API Gateway, no stack changes.

## Pieces

- `pwmanage/` Python: `search.py` (reads), `actions.py` (the whitelisted writes), `service.py` (one request in, one answer out, audit), `audit.py` (CloudWatch Logs), `setup_role.py` (one-time DB role), `cli.py` (JSON on stdin, JSON on stdout).
- `web/routes.mjs` + `web/page.html`: the page and its API inside spec-web. `web/run-python.mjs` starts the scripts.
- `tests/`: `pytest` (fake connection) and `web/routes.test.mjs` (`node --test`). `tests/stage_integration.py` is a manual run against **stage only**.

## Setup

```bash
python -m venv .venv && .venv/Scripts/python.exe -m pip install -r requirements.txt
.venv/Scripts/python.exe -m pwmanage.setup_role stage --iam-arn <your IAM user or role ARN>   # needs dsql:DbConnectAdmin
```

`setup_role` creates the DB role `playwork_manage` (SELECT on licenses, sensors, customers; UPDATE only on `licenses.license_type` and `sensors.license_id/device_id/customer_id`; INSERT, UPDATE on customers; nothing else, no DELETE, no users/devices). Use `prod` only when you mean it. Cluster ids can be overridden with `MANAGE_STAGE_CLUSTER` / `MANAGE_PROD_CLUSTER`.

spec-web needs `MANAGE_PASSWORD`. When spec-web runs in Docker it also needs `HOST_RUNNER_TOKEN` (24+ characters, the same value the host-runner is started with), because the scripts need Python and your AWS credentials, which only the host has:

```bash
HOST_RUNNER_TOKEN=<long random value> npm run spec:host-runner
```

Without Docker (`node tools/spec-web/server.mjs`) spec-web starts the scripts itself.

## Behaviour

- Passwords: unlock per browser session and per environment, 15 minutes idle, 5 wrong tries lock out for 15 minutes. Switching environment locks again.
- Search: partial MAC from anywhere (case, `:` and `-` ignored), sorted, at most 200 rows, 2+ characters (empty lists all). Customers by id and `invoice_no`. Type `v1`, `v2` or `v3` to list balls by API version (`sensors.version`; empty counts as v1); each row shows its tag. Click a column heading to sort by it (click again to reverse); sorting is done in the database, so it holds across pages.
- Connection: one worker process keeps one DB connection per unlocked environment and closes it when the page locks, switches environment or goes idle.
- Create new balls: the page's dialog adds balls (MAC id, license, optional customer; a comma list fills rows) in one transaction, 200 at most. Needs `INSERT (id, license_id, customer_id)` on sensors, which `setup_role` grants.
- Writes: move a ball to another license, clear a ball's device, set a ball's customer, create/edit customers (not `id`). A preview is required before an apply, every change carries the value the person saw (stale rows are refused), and a batch is all-or-nothing.
- Audit: CloudWatch Logs `/playwork/manage/<env>`, one stream per day, 365 days. A write is logged before it runs and refused if it cannot be logged.
- Prod shows a flashing red page with warnings; stage is green. Prod's Yes button waits 2 seconds.

## Ask (WI-4)

A side panel on the manage page (minimized, half or full) answers plain-language, read-only questions. `web/ask-plan.mjs` asks the Claude CLI (`claude-sonnet-5-5`, medium effort, 20 s) for a JSON plan from the schema and earlier plans only, never rows; in Docker the host-runner's `POST /manage/plan` does it. `pwmanage/ask_check.py` checks the statement (one SELECT/WITH, LIMIT at most 200), `pwmanage/ask.py` runs it in `START TRANSACTION READ ONLY` on the existing role (15 s) and `pwmanage/ask_store.py` keeps chats as JSON under `state/ask/<env>/` (gitignored, on this PC only). Analytics questions (WI-5) are answered from BigQuery directly (last 60 days), or from the local archive for older history, see below. Limits: one question at a time, 20 per unlock per 15 minutes. Tests: `tests/test_ask*.py`, `web/routes.test.mjs`, `web/ask-plan.test.mjs`; none call Claude or AWS.


## Analytics source (WI-5)

Two stores, never joined. **BigQuery** (`<project>.<dataset>.events_*`) is queried directly for anything within the last 60 days, the default when a question gives no period: every statement passes the statement check, then a dry run (SELECT only, tables of that one dataset only), then runs with a 1 GB billed cap, the 15 s limit and the 200-row cap, on your own `gcloud` login (no key file). The **local archive** `state/analytics/events.sqlite` (gitignored, opened `mode=ro`) keeps history past the sandbox's table expiry and is used only for questions older than 60 days; `analytics_sync.py` fills it (`pwmanage/analytics_db.py` holds the flatten/upsert logic; rows are never deleted; the ball MAC is its own indexed column `sensor_mac`). *How this was answered* shows the store, the statement, the bytes processed (BigQuery) and *data up to <date>*.

One-time setup: link Firebase to BigQuery in the Firebase console (Project settings, Integrations; the no-cost sandbox, no billing), `pip install google-cloud-bigquery`, `gcloud auth application-default login`, then put `{"project": "<gcp project>", "dataset": "analytics_<property id>"}` in `state/analytics/config.json` (or set `PLAYWORK_BQ_PROJECT` / `PLAYWORK_BQ_DATASET`). Until the config exists Ask answers "analytics export not set up yet"; while Google has not delivered the first day, Ask and Sync now say so in plain words. Sync (archive only) runs through the host-runner (`POST /manage/analytics-sync`): the **Sync now** button in the Ask panel, and the daily Windows task installed with `powershell -File tools\spec\install-analytics-sync-task.ps1` (task `Playwork analytics sync`, 03:30; `-Remove` undoes it). It catches up on every day BigQuery still has, and the panel warns when the last sync is older than 30 days (days may be lost); Ask never syncs by itself. Each sync is audited as `analytics_sync`. Tests: `tests/test_analytics.py` (fake BigQuery client, no live call), `web/routes.test.mjs`.
