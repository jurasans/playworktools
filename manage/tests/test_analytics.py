import json
import sqlite3

import pytest

from conftest import FakeConn
from pwmanage import analytics_db, ask, service
from pwmanage.ask_check import check_statement
from pwmanage.ask_store import Store
from pwmanage.search import UserError


class FakeAudit:
    def __init__(self):
        self.lines = []

    def write(self, event):
        self.lines.append(event)


@pytest.fixture(autouse=True)
def local_file(tmp_path, monkeypatch):
    monkeypatch.setattr(analytics_db, "STATE_DIR", tmp_path / "analytics")
    monkeypatch.setattr(analytics_db, "DB_PATH", tmp_path / "analytics" / "events.sqlite")
    monkeypatch.setattr(analytics_db, "CONFIG_PATH", tmp_path / "analytics" / "config.json")
    monkeypatch.delenv("PLAYWORK_BQ_PROJECT", raising=False)
    monkeypatch.delenv("PLAYWORK_BQ_DATASET", raising=False)


def raw(day="20261201", stamp=1, name="app_open", **extra):
    return {"event_date": day, "event_timestamp": stamp, "event_name": name, "platform": "ANDROID", "app_version": "1.2",
            "user_pseudo_id": "u1", "event_bundle_sequence_id": 1,
            "event_params": [{"key": "sensorMacId", "value": {"string_value": "AA:BB"}}, {"key": "n", "value": {"int_value": 3}}], **extra}


def seed(*rows):
    analytics_db.upsert([analytics_db.flatten(r) for r in rows])


def test_flatten_makes_columns_and_json_params():
    row = analytics_db.flatten(raw())
    assert (row["event_date"], row["event_name"], row["platform"], row["app_version"]) == ("2026-12-01", "app_open", "ANDROID", "1.2")
    assert json.loads(row["params"]) == {"sensorMacId": "AA:BB", "n": 3}


def test_rerunning_a_day_does_not_duplicate_and_old_rows_stay():
    seed(raw(day="20261001", stamp=5), raw(stamp=7))
    seed(raw(stamp=7))  # the same day copied again
    conn = analytics_db.open_readonly()
    assert conn.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 2
    assert analytics_db.data_up_to() == "2026-12-01"


def test_sync_copies_from_the_day_before_the_newest_and_reports_the_range():
    analytics_db.CONFIG_PATH.parent.mkdir(parents=True)
    analytics_db.CONFIG_PATH.write_text(json.dumps({"project": "p", "dataset": "d"}))
    seen = []

    def fetch(config, from_day):
        seen.append((config, from_day))
        return [raw(day="20261130", stamp=1), raw(day="20261201", stamp=2)]
    first = analytics_db.sync(fetch)
    second = analytics_db.sync(fetch)
    assert seen == [({"project": "p", "dataset": "d"}, None), ({"project": "p", "dataset": "d"}, "20261129")]
    assert (first["rows"], first["date_from"], first["date_to"], first["data_up_to"]) == (2, "2026-11-30", "2026-12-01", "2026-12-01")
    assert second["rows"] == 2 and analytics_db.status()["rows"] == 2


def test_sync_before_the_link_says_not_set_up():
    with pytest.raises(UserError, match="not set up yet"):
        analytics_db.sync(lambda *a: [])


@pytest.mark.parametrize("sql", ["PRAGMA writable_schema=1", "SELECT 1; SELECT 2", "ATTACH DATABASE 'x' AS y", "DELETE FROM events",
                                 "SELECT load_extension('x')", "WITH x AS (SELECT 1) UPDATE events SET event_name='a'"])
def test_statement_check_refuses_writes_for_the_local_file(sql):
    with pytest.raises(UserError):
        check_statement(sql, analytics_db.SQLITE_FORBIDDEN)


def test_the_file_is_read_only_whatever_the_statement():
    seed(raw())
    conn = analytics_db.open_readonly()
    with pytest.raises(sqlite3.OperationalError):
        conn.execute("INSERT INTO events (event_key) VALUES ('x')")
    with pytest.raises(UserError):
        analytics_db.run_query("SELECT * FROM missing", 5, 10)


def ask_analytics(store, sql, audit=None):
    plan = {"source": "analytics", "sql": sql, "explanation": "Counts events."}
    audit = audit if audit is not None else FakeAudit()
    return service.handle({"env": "stage", "actor": "admin", "op": "ask_plan", "question": "how many opens?", "plan": plan},
                          connect=lambda env: FakeConn(), audit=audit, store=store)


def test_a_question_before_the_export_exists_is_refused_with_the_reason(tmp_path):
    answer = ask_analytics(Store(tmp_path / "ask"), "SELECT COUNT(*) FROM events")
    turn = answer["session"]["turns"][0]
    assert turn["status"] == "refused" and "not set up yet" in turn["error"]


def test_an_analytics_question_runs_on_the_file_and_repeats_the_data_date(tmp_path):
    seed(raw(stamp=1), raw(stamp=2, name="session_start"))
    store, audit = Store(tmp_path / "ask"), FakeAudit()
    answer = ask_analytics(store, "SELECT event_name, COUNT(*) AS n FROM events GROUP BY event_name", audit)
    sid, tid = answer["session"]["id"], answer["turn"]
    ran = service.handle({"env": "stage", "actor": "admin", "op": "ask_run", "session": sid, "turn": tid},
                         connect=lambda env: FakeConn(), audit=audit, store=store)
    turn = ran["session"]["turns"][0]
    assert turn["status"] == "done" and turn["row_count"] == 2 and turn["sql"].endswith("LIMIT 200")
    assert "Analytics data up to 2026-12-01" in turn["summary"]
    assert "analytics query on the local export" in turn["details_md"]
    assert audit.lines[-1]["source"] == "analytics" and audit.lines[-1]["rows"] == 2


def test_context_offers_the_local_schema():
    seed(raw())
    answer = service.handle({"env": "stage", "actor": "a", "op": "ask_context"}, connect=lambda env: FakeConn([("information_schema", {"rows": [("sensors", "id", "text")]})]), audit=FakeAudit())
    assert [c[0] for c in answer["analytics_schema"]["events"]] == ["event_date", "event_timestamp", "event_name", "platform", "app_version", "params"]


def test_sync_op_audits_the_range_and_a_failure_is_audited_too(monkeypatch):
    audit = FakeAudit()
    monkeypatch.setattr(analytics_db, "sync", lambda: {"rows": 4, "date_from": "2026-11-30", "date_to": "2026-12-01", "data_up_to": "2026-12-01"})
    ok = service.handle({"env": "stage", "actor": "admin", "op": "analytics_sync"}, audit=audit)
    assert ok["ok"] and ok["rows"] == 4
    assert audit.lines[-1]["op"] == "analytics_sync" and audit.lines[-1]["status"] == "success" and audit.lines[-1]["rows"] == 4

    def boom():
        raise RuntimeError("gcloud login expired")
    monkeypatch.setattr(analytics_db, "sync", boom)
    bad = service.handle({"env": "stage", "actor": "admin", "op": "analytics_sync"}, audit=audit)
    assert not bad["ok"] and audit.lines[-1]["stage"] == "failed" and audit.lines[-1]["op"] == "analytics_sync"
