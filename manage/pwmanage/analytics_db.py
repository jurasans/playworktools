"""Local copy of the Firebase analytics export (WI-5): one SQLite file that Ask reads read-only and the sync script fills."""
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
COLUMNS = ("event_key", "event_date", "event_timestamp", "event_name", "platform", "app_version", "params")
MEANINGS = {
    "events.event_date": "the day of the event as YYYY-MM-DD (UTC, as Firebase exports it)",
    "events.event_timestamp": "microseconds since 1970-01-01 UTC",
    "events.event_name": "the analytics event, for example app_open",
    "events.platform": "ANDROID, IOS or WEB",
    "events.app_version": "the app version that sent the event",
    "events.params": "JSON object of the event's parameters; read one with json_extract(params, '$.name'), for example '$.sensorMacId'",
}
# Forbidden on top of Ask's list for SQLite; mode=ro is the real wall.
SQLITE_FORBIDDEN = ("PRAGMA", "ATTACH", "DETACH", "REPLACE", "LOAD_EXTENSION", "REINDEX", "ANALYZE")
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


def status() -> dict:
    out = {"ok": True, "set_up": is_set_up(), "configured": bool(bq_config()), "data_up_to": None, "rows": 0, "last_sync": None}
    if out["set_up"]:
        conn = open_readonly()
        try:
            out["data_up_to"] = conn.execute("SELECT MAX(event_date) FROM events").fetchone()[0]
            out["rows"] = conn.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            out["last_sync"] = dict(conn.execute("SELECT key, value FROM sync_meta")).get("last_sync")
        finally:
            conn.close()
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
            "params": json.dumps(params, sort_keys=True, default=str)}


def _writable():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute("CREATE TABLE IF NOT EXISTS events (event_key TEXT PRIMARY KEY, event_date TEXT, event_timestamp INTEGER, "
                 "event_name TEXT, platform TEXT, app_version TEXT, params TEXT) WITHOUT ROWID")
    conn.execute("CREATE INDEX IF NOT EXISTS events_by_day ON events (event_date, event_name)")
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
    return time.strftime("%Y%m%d", time.gmtime(time.mktime(time.strptime(newest, "%Y-%m-%d")) - 86400))


def sync(fetch=None) -> dict:
    """Copy the export into the local file. `fetch(config, from_day)` yields raw rows (the BigQuery client by default)."""
    config = bq_config()
    if not config:
        raise UserError(NOT_SET_UP)
    rows = [flatten(r) for r in (fetch or _bigquery_rows)(config, resume_day())]
    copied = upsert(rows)
    days = sorted({r["event_date"] for r in rows})
    return {"rows": copied, "date_from": days[0] if days else None, "date_to": days[-1] if days else None, "data_up_to": data_up_to()}


def _bigquery_rows(config, from_day):
    """Rows of the daily events_* tables from `from_day` on, read with the owner's own Google login (no key file)."""
    try:
        from google.cloud import bigquery
    except ImportError:
        raise UserError("google-cloud-bigquery is not installed: pip install google-cloud-bigquery, then gcloud auth application-default login")
    client = bigquery.Client(project=config["project"])
    sql = (f"SELECT event_date, event_timestamp, event_name, platform, app_info.version AS app_version, user_pseudo_id, "
           f"event_bundle_sequence_id, event_params FROM `{config['project']}.{config['dataset']}.events_*`")
    job_config = None
    if from_day:
        sql += " WHERE _TABLE_SUFFIX >= @from_day"
        job_config = bigquery.QueryJobConfig(query_parameters=[bigquery.ScalarQueryParameter("from_day", "STRING", from_day)])
    for row in client.query(sql, job_config=job_config).result():
        item = dict(row.items())
        item["event_params"] = [{"key": p["key"], "value": dict(p["value"].items())} for p in (item.get("event_params") or [])]
        yield item
