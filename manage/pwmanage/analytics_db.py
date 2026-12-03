"""Firebase analytics for Ask (WI-5): BigQuery is the live source for the last 60 days, a local SQLite archive keeps older history."""
import calendar
import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path

from .search import UserError

STATE_DIR = Path(__file__).resolve().parents[1] / "state" / "analytics"
DB_PATH = STATE_DIR / "events.sqlite"
CONFIG_PATH = STATE_DIR / "config.json"
NOT_SET_UP = "analytics export not set up yet"
OPS = ("analytics_status", "analytics_sync")
COLUMNS = ("event_key", "event_date", "event_timestamp", "event_name", "platform", "app_version", "sensor_mac", "params")
BQ_WINDOW_DAYS = 60
BQ_MAX_BYTES = 10 ** 9  # 1 GB billed at most per statement
STALE_SYNC_DAYS = 30
NOT_DELIVERED = "The analytics export is linked, but Google has not delivered the first day yet (it can take about a day)."
BQ_COLUMNS = [["event_date", "STRING"], ["event_timestamp", "INT64"], ["event_name", "STRING"], ["platform", "STRING"],
              ["app_info.version", "STRING"], ["user_pseudo_id", "STRING"],
              ["event_params", "ARRAY<STRUCT<key STRING, value STRUCT<string_value STRING, int_value INT64, float_value FLOAT64, double_value FLOAT64>>>"]]
BQ_MEANINGS = {
    "event_date": "the day of the event as a STRING YYYYMMDD (UTC)",
    "event_timestamp": "microseconds since 1970-01-01 UTC",
    "event_name": "the analytics event, for example app_open",
    "platform": "ANDROID, IOS or WEB",
    "event_params": "read one parameter with (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sensorMacId'); use value.int_value for numbers",
    "table": "filter the days with WHERE _TABLE_SUFFIX BETWEEN '20261101' AND '20261201' (YYYYMMDD) so only those days are scanned; a statement may never read more than 1 GB",
}
MEANINGS = {
    "events.event_date": "the day of the event as YYYY-MM-DD (UTC, as Firebase exports it)",
    "events.event_timestamp": "microseconds since 1970-01-01 UTC",
    "events.event_name": "the analytics event, for example app_open",
    "events.platform": "ANDROID, IOS or WEB",
    "events.app_version": "the app version that sent the event",
    "events.sensor_mac": "the ball's MAC address (the sensorMacId parameter), indexed together with event_date and event_name",
    "events.params": "JSON object of the event's parameters; read one with json_extract(params, '$.name'), for example '$.sensorMacId'",
}
# Forbidden on top of Ask's list for SQLite; mode=ro is the real wall.
SQLITE_FORBIDDEN = ("PRAGMA", "ATTACH", "DETACH", "REPLACE", "LOAD_EXTENSION", "REINDEX", "ANALYZE")
# BigQuery's dry run is the real wall (SELECT only, this dataset only); these keep other statement kinds from being shown.
BIGQUERY_FORBIDDEN = ("EXPORT", "LOAD", "ASSERT", "DECLARE", "MERGE", "TEMP", "TEMPORARY")
ARCHIVE_EMPTY = "the local archive has no data yet: run Sync now first"
_lock = threading.Lock()


def is_set_up() -> bool:
    return DB_PATH.exists()


def open_readonly():
    """The file opened read-only: SQLite itself refuses any write, whatever the statement says."""
    if not is_set_up():
        raise UserError(NOT_SET_UP)
    conn = sqlite3.connect(f"file:{DB_PATH.as_posix()}?mode=ro", uri=True, check_same_thread=False)
    conn.execute("PRAGMA query_only = ON")
    return conn


def schema():
    """{table: [[column, type], ...]} of the local file, or None before the first sync."""
    if not is_set_up():
        return None
    conn = open_readonly()
    try:
        return {"events": [[r[1], r[2]] for r in conn.execute("PRAGMA table_info(events)") if r[1] != "event_key"]}
    finally:
        conn.close()


def data_up_to():
    """The last event day copied (YYYY-MM-DD), or None."""
    if not is_set_up():
        return None
    conn = open_readonly()
    try:
        return conn.execute("SELECT MAX(event_date) FROM events").fetchone()[0]
    finally:
        conn.close()


def sync_age_days(last_sync):
    """Whole days since the last successful sync stamp, or None when there was none."""
    try:
        then = calendar.timegm(time.strptime(str(last_sync).replace(" UTC", ""), "%Y-%m-%d %H:%M:%S"))
    except ValueError:
        return None
    return max(0, int((time.time() - then) // 86400))


def status() -> dict:
    out = {"ok": True, "set_up": is_set_up(), "configured": bool(bq_config()), "data_up_to": None, "rows": 0, "last_sync": None,
           "sync_age_days": None, "stale": False}
    if out["set_up"]:
        conn = open_readonly()
        try:
            out["data_up_to"] = conn.execute("SELECT MAX(event_date) FROM events").fetchone()[0]
            out["rows"] = conn.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            out["last_sync"] = dict(conn.execute("SELECT key, value FROM sync_meta")).get("last_sync")
        finally:
            conn.close()
        out["sync_age_days"] = sync_age_days(out["last_sync"])
        # Days older than BigQuery's expiry are only kept by the archive, so a long gap means days at risk.
        out["stale"] = out["sync_age_days"] is None or out["sync_age_days"] > STALE_SYNC_DAYS
    return out


def run_query(sql, seconds, max_rows):
    """(columns, rows) of an already checked statement on the read-only file; stopped after `seconds`."""
    conn = open_readonly()
    timer = threading.Timer(seconds, conn.interrupt)
    timer.start()
    try:
        cur = conn.execute(sql)
        columns = [c[0] for c in (cur.description or [])]
        return columns, [list(r) for r in cur.fetchmany(max_rows)]
    except sqlite3.OperationalError as error:
        if "interrupted" in str(error):
            raise TimeoutError(f"the statement took longer than {seconds} seconds and was stopped")
        raise UserError(f"the statement failed: {error}")
    except sqlite3.DatabaseError as error:
        raise UserError(f"the statement failed: {error}")
    finally:
        timer.cancel()
        conn.close()


def bq_config():
    """{project, dataset} from the environment or state/analytics/config.json; empty when not linked yet."""
    project, dataset = os.environ.get("PLAYWORK_BQ_PROJECT"), os.environ.get("PLAYWORK_BQ_DATASET")
    if not (project and dataset) and CONFIG_PATH.exists():
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            project, dataset = data.get("project"), data.get("dataset")
        except ValueError:
            return {}
    return {"project": project, "dataset": dataset} if project and dataset else {}


def _param_value(value):
    if not isinstance(value, dict):
        return value
    for key in ("string_value", "int_value", "float_value", "double_value"):
        if value.get(key) is not None:
            return value[key]
    return None


def flatten(row) -> dict:
    """One BigQuery GA4 export row to the local columns; parameters become one JSON object."""
    params = {item.get("key"): _param_value(item.get("value")) for item in row.get("event_params") or []}
    day = str(row.get("event_date") or "")
    day = f"{day[:4]}-{day[4:6]}-{day[6:8]}" if len(day) == 8 and day.isdigit() else day
    stamp = int(row.get("event_timestamp") or 0)
    # The pseudo id and bundle sequence only make the key unique; they are not stored as columns.
    ident = "|".join(str(x) for x in (day, stamp, row.get("event_name"), row.get("user_pseudo_id"),
                                      row.get("event_bundle_sequence_id"), json.dumps(params, sort_keys=True, default=str)))
    return {"event_key": hashlib.sha256(ident.encode()).hexdigest(), "event_date": day, "event_timestamp": stamp,
            "event_name": row.get("event_name"), "platform": row.get("platform"), "app_version": row.get("app_version"),
            "sensor_mac": params.get("sensorMacId"), "params": json.dumps(params, sort_keys=True, default=str)}


def _writable():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute("CREATE TABLE IF NOT EXISTS events (event_key TEXT PRIMARY KEY, event_date TEXT, event_timestamp INTEGER, "
                 "event_name TEXT, platform TEXT, app_version TEXT, sensor_mac TEXT, params TEXT) WITHOUT ROWID")
    if "sensor_mac" not in [r[1] for r in conn.execute("PRAGMA table_info(events)")]:  # a file made before the column existed
        conn.execute("ALTER TABLE events ADD COLUMN sensor_mac TEXT")
        conn.execute("UPDATE events SET sensor_mac = json_extract(params, '$.sensorMacId')")
    conn.execute("DROP INDEX IF EXISTS events_by_day")
    conn.execute("CREATE INDEX IF NOT EXISTS events_by_mac ON events (sensor_mac, event_date, event_name)")
    conn.execute("CREATE INDEX IF NOT EXISTS events_by_date ON events (event_date, event_name)")
    conn.execute("CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT)")
    return conn


def upsert(rows, stamp=None) -> int:
    """Insert or replace by key: re-running a day never duplicates, and nothing is ever deleted (history outlives BigQuery's expiry)."""
    with _lock:
        conn = _writable()
        try:
            conn.executemany(f"INSERT OR REPLACE INTO events ({', '.join(COLUMNS)}) VALUES ({', '.join('?' for _ in COLUMNS)})",
                             [tuple(r[c] for c in COLUMNS) for r in rows])
            conn.execute("INSERT OR REPLACE INTO sync_meta VALUES ('last_sync', ?)",
                         (stamp or time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),))
            conn.commit()
            return len(rows)
        finally:
            conn.close()


def resume_day():
    """Day to copy from (YYYYMMDD): the day before the newest copied one, because the last export day can still grow."""
    newest = data_up_to()
    if not newest:
        return None
    return time.strftime("%Y%m%d", time.gmtime(calendar.timegm(time.strptime(newest, "%Y-%m-%d")) - 86400))


def sync(fetch=None) -> dict:
    """Copy the export into the archive. `fetch(config, from_day)` yields raw rows (the BigQuery client by default).

    Starts the day before the newest archived one, so a missed sync catches up on every day BigQuery still has.
    """
    config = bq_config()
    if not config:
        raise UserError(NOT_SET_UP)
    rows = [flatten(r) for r in (fetch or _bigquery_rows)(config, resume_day())]
    copied = upsert(rows)
    days = sorted({r["event_date"] for r in rows})
    return {"rows": copied, "date_from": days[0] if days else None, "date_to": days[-1] if days else None, "data_up_to": data_up_to()}


def _client(config):
    """(bigquery module, client) on the owner's own Google login; tests replace this."""
    try:
        from google.cloud import bigquery
    except ImportError:
        raise UserError("google-cloud-bigquery is not installed: pip install google-cloud-bigquery, then gcloud auth application-default login")
    return bigquery, bigquery.Client(project=config["project"])


def _is_missing(error) -> bool:
    return type(error).__name__ == "NotFound"


def _bigquery_rows(config, from_day):
    """Rows of the daily events_* tables from `from_day` on, read with the owner's own Google login (no key file)."""
    bigquery, client = _client(config)
    sql = (f"SELECT event_date, event_timestamp, event_name, platform, app_info.version AS app_version, user_pseudo_id, "
           f"event_bundle_sequence_id, event_params FROM `{config['project']}.{config['dataset']}.events_*`")
    job_config = None
    if from_day:
        sql += " WHERE _TABLE_SUFFIX >= @from_day"
        job_config = bigquery.QueryJobConfig(query_parameters=[bigquery.ScalarQueryParameter("from_day", "STRING", from_day)])
    try:
        for row in client.query(sql, job_config=job_config).result():
            item = dict(row.items())
            item["event_params"] = [{"key": p["key"], "value": dict(p["value"].items())} for p in (item.get("event_params") or [])]
            yield item
    except Exception as error:
        if _is_missing(error):
            raise UserError(NOT_DELIVERED)
        raise


def bigquery_info():
    """What the planner needs about the live source, or None when the export is not linked in config."""
    config = bq_config()
    if not config:
        return None
    return {"table": f"`{config['project']}.{config['dataset']}.events_*`", "columns": BQ_COLUMNS, "meanings": BQ_MEANINGS,
            "window_days": BQ_WINDOW_DAYS}


def bigquery_data_up_to(client, config):
    """Newest day with a finished daily table (YYYY-MM-DD), from table names only (free, no scan)."""
    try:
        days = [t.table_id[7:] for t in client.list_tables(f"{config['project']}.{config['dataset']}")
                if t.table_id.startswith("events_") and t.table_id[7:].isdigit()]
    except Exception as error:
        if _is_missing(error):
            raise UserError(NOT_DELIVERED)
        raise
    if not days:
        raise UserError(NOT_DELIVERED)
    day = max(days)
    return f"{day[:4]}-{day[4:6]}-{day[6:8]}"


def run_bigquery(sql, seconds, max_rows):
    """(columns, rows, bytes_processed, data_up_to) of an already checked SELECT.

    A dry run first: only a SELECT that reads this one dataset goes on; the real run is capped at BQ_MAX_BYTES billed.
    """
    config = bq_config()
    if not config:
        raise UserError(NOT_SET_UP)
    bigquery, client = _client(config)
    try:
        dry = client.query(sql, job_config=bigquery.QueryJobConfig(dry_run=True, use_query_cache=False))
        if (dry.statement_type or "SELECT") != "SELECT":
            raise UserError("only a SELECT statement is allowed")
        for ref in dry.referenced_tables or []:
            if (ref.project, ref.dataset_id) != (config["project"], config["dataset"]):
                raise UserError("the statement reads a table outside the analytics dataset")
        job = client.query(sql, job_config=bigquery.QueryJobConfig(maximum_bytes_billed=BQ_MAX_BYTES))
        result = job.result(timeout=seconds)
        columns = [f.name for f in result.schema]
        rows = []
        for row in result:
            rows.append(list(row.values()))
            if len(rows) >= max_rows:
                break
        return columns, rows, job.total_bytes_processed or 0, bigquery_data_up_to(client, config)
    except UserError:
        raise
    except Exception as error:
        if _is_missing(error):
            raise UserError(NOT_DELIVERED)
        text = str(error)
        if "bytesBilledLimitExceeded" in text or "bytes billed" in text.lower():
            raise UserError("the statement would read more than 1 GB: narrow the days with _TABLE_SUFFIX")
        if type(error).__name__ in ("Forbidden", "BadRequest"):
            raise UserError(f"BigQuery refused the statement: {text[:300]}")
        raise
