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
    assert seen == [({"project": "p", "dataset": "d"}, None), ({"project": "p", "dataset": "d"}, "20261130")]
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


def ask_analytics(store, sql, audit=None, kind="archive"):
    plan = {"source": "analytics", "store": kind, "sql": sql, "explanation": "Counts events."}
    audit = audit if audit is not None else FakeAudit()
    return service.handle({"env": "stage", "actor": "admin", "op": "ask_plan", "question": "how many opens?", "plan": plan},
                          connect=lambda env: FakeConn(), audit=audit, store=store)


def test_an_archive_question_before_the_first_sync_is_refused_with_the_reason(tmp_path):
    answer = ask_analytics(Store(tmp_path / "ask"), "SELECT COUNT(*) FROM events")
    turn = answer["session"]["turns"][0]
    assert turn["status"] == "refused" and "no data yet" in turn["error"]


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
    assert "analytics query on the local archive" in turn["details_md"] and "Data up to 2026-12-01" in turn["details_md"]
    assert audit.lines[-1]["source"] == "analytics" and audit.lines[-1]["rows"] == 2


def test_context_offers_the_local_schema():
    seed(raw())
    answer = service.handle({"env": "stage", "actor": "a", "op": "ask_context"}, connect=lambda env: FakeConn([("information_schema", {"rows": [("sensors", "id", "text")]})]), audit=FakeAudit())
    assert [c[0] for c in answer["analytics_schema"]["events"]] == ["event_date", "event_timestamp", "event_name", "platform", "app_version", "sensor_mac", "params"]
    assert answer["bigquery"] is None  # no config: the live source is not offered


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


# ---- BigQuery (live) source and archive details; no real Google call anywhere ----
class FakeRow:
    def __init__(self, values):
        self._v = values

    def values(self):
        return self._v


class FakeResult:
    def __init__(self, columns, rows):
        self.schema = [type("F", (), {"name": c}) for c in columns]
        self._rows = rows

    def __iter__(self):
        return iter(FakeRow(r) for r in self._rows)


class FakeJob:
    def __init__(self, statement_type="SELECT", tables=(("p", "d"),), columns=("event_name", "n"), rows=(("app_open", 3),), billed=2048):
        self.statement_type, self.total_bytes_processed = statement_type, billed
        self.referenced_tables = [type("T", (), {"project": a, "dataset_id": b}) for a, b in tables]
        self._result = FakeResult(columns, rows)

    def result(self, timeout=None):
        return self._result


class FakeBQ:
    def __init__(self, dry=None, error=None, tables=("events_20261130", "events_20261201", "events_intraday_20261202")):
        self.dry, self.error, self.calls, self.table_ids = dry or FakeJob(), error, [], tables

    def query(self, sql, job_config=None):
        self.calls.append((sql, job_config))
        if self.error:
            raise self.error
        return self.dry

    def list_tables(self, dataset):
        if self.error:
            raise self.error
        return [type("T", (), {"table_id": t}) for t in self.table_ids]


class FakeConfig:
    def __init__(self, **kw):
        self.kw = kw


FAKE_MODULE = type("bq", (), {"QueryJobConfig": FakeConfig, "ScalarQueryParameter": lambda *a: a})


class NotFound(Exception):
    pass


@pytest.fixture
def linked(monkeypatch):
    monkeypatch.setenv("PLAYWORK_BQ_PROJECT", "p")
    monkeypatch.setenv("PLAYWORK_BQ_DATASET", "d")
    fake = FakeBQ()
    monkeypatch.setattr(analytics_db, "_client", lambda config: (FAKE_MODULE, fake))
    return fake


def test_a_bigquery_question_answers_with_no_archive_file_and_shows_bytes_and_date(tmp_path, linked):
    store, audit = Store(tmp_path / "ask"), FakeAudit()
    assert not analytics_db.is_set_up()
    answer = ask_analytics(store, "SELECT event_name, COUNT(*) AS n FROM `p.d.events_*` GROUP BY event_name", audit, kind="bigquery")
    ran = service.handle({"env": "stage", "actor": "admin", "op": "ask_run", "session": answer["session"]["id"], "turn": answer["turn"]},
                         connect=lambda env: FakeConn(), audit=audit, store=store)
    turn = ran["session"]["turns"][0]
    assert turn["status"] == "done" and turn["rows"] == [["app_open", 3]] and turn["bytes_processed"] == 2048
    assert turn["plan"]["store"] == "bigquery" and turn["data_up_to"] == "2026-12-01"  # the intraday table is not a finished day
    assert "BigQuery" in turn["details_md"] and "2,048 bytes processed" in turn["details_md"] and "Data up to 2026-12-01" in turn["details_md"]
    dry, real = linked.calls
    assert dry[1].kw == {"dry_run": True, "use_query_cache": False} and real[1].kw == {"maximum_bytes_billed": 10 ** 9}


def test_the_plan_defaults_to_bigquery_and_names_the_archive_only_when_asked():
    assert ask.parse_plan({"source": "analytics", "sql": "SELECT 1"})["store"] == "bigquery"
    assert ask.parse_plan({"source": "analytics", "store": "archive", "sql": "SELECT 1"})["store"] == "archive"
    assert ask.parse_plan({"source": "analytics", "store": "x", "sql": "SELECT 1"})["store"] == "bigquery"


@pytest.mark.parametrize("job,why", [(FakeJob(statement_type="DELETE"), "only a SELECT"),
                                     (FakeJob(tables=(("p", "d"), ("other", "ds"))), "outside the analytics dataset")])
def test_the_dry_run_refuses_other_statements_and_other_datasets(linked, job, why):
    linked.dry = job
    with pytest.raises(UserError, match=why):
        analytics_db.run_bigquery("SELECT 1", 5, 10)
    assert len(linked.calls) == 1  # the real run never started


def test_rows_are_capped_and_a_missing_dataset_says_google_has_not_delivered(linked):
    linked.dry = FakeJob(columns=("n",), rows=[(i,) for i in range(500)])
    columns, rows, size, _ = analytics_db.run_bigquery("SELECT n FROM x", 5, 200)
    assert columns == ["n"] and len(rows) == 200 and size == 2048
    linked.error = NotFound("404 Not found: Dataset p:d")
    with pytest.raises(UserError, match="has not delivered the first day yet") as caught:
        analytics_db.run_bigquery("SELECT 1", 5, 10)
    assert "404" not in str(caught.value)


def test_a_dataset_with_no_daily_table_yet_says_the_same(linked):
    linked.table_ids = ("events_intraday_20261202",)
    with pytest.raises(UserError, match="has not delivered the first day yet"):
        analytics_db.run_bigquery("SELECT 1", 5, 10)


def test_sync_says_not_delivered_in_plain_words_and_bigquery_questions_need_the_link(tmp_path, monkeypatch, linked):
    class Boom:
        def query(self, *a, **k):
            raise NotFound("404 Not found: Dataset p:d was not found")
    monkeypatch.setattr(analytics_db, "_client", lambda config: (FAKE_MODULE, Boom()))
    with pytest.raises(UserError, match="has not delivered the first day yet"):
        analytics_db.sync()
    monkeypatch.delenv("PLAYWORK_BQ_PROJECT")
    refused = ask_analytics(Store(tmp_path / "ask"), "SELECT 1", kind="bigquery")["session"]["turns"][0]
    assert refused["status"] == "refused" and "not set up yet" in refused["error"]


@pytest.mark.parametrize("sql", ["EXPORT DATA OPTIONS(uri='x') AS SELECT 1", "SELECT 1; DROP TABLE x", "SELECT `a;b` FROM t; SELECT 2",
                                 "DECLARE x INT64"])
def test_the_statement_check_still_runs_before_the_dry_run(sql):
    with pytest.raises(UserError):
        check_statement(sql, analytics_db.BIGQUERY_FORBIDDEN)


def test_a_backtick_table_name_is_accepted():
    assert check_statement("SELECT * FROM `p.d.events_*` WHERE x = 1", analytics_db.BIGQUERY_FORBIDDEN).endswith("LIMIT 200")


def test_the_archive_has_a_mac_column_indexed_with_date_and_name_and_an_old_file_is_migrated():
    seed(raw())
    conn = analytics_db.open_readonly()
    assert conn.execute("SELECT sensor_mac FROM events").fetchone()[0] == "AA:BB"
    assert [r[2] for r in conn.execute("PRAGMA index_info(events_by_mac)")] == ["sensor_mac", "event_date", "event_name"]
    conn.close()
    old = sqlite3.connect(analytics_db.DB_PATH)
    old.execute("DROP INDEX events_by_mac")
    old.execute("ALTER TABLE events DROP COLUMN sensor_mac")
    old.commit()
    old.close()
    seed(raw(stamp=9))
    conn = analytics_db.open_readonly()
    assert [r[0] for r in conn.execute("SELECT sensor_mac FROM events")] == ["AA:BB", "AA:BB"]


def test_a_sync_after_a_long_gap_copies_every_day_that_is_still_there():
    analytics_db.CONFIG_PATH.parent.mkdir(parents=True)
    analytics_db.CONFIG_PATH.write_text(json.dumps({"project": "p", "dataset": "d"}))
    seed(raw(day="20261001", stamp=1))
    seen = []
    analytics_db.sync(lambda config, from_day: seen.append(from_day) or [raw(day="20261120", stamp=2), raw(day="20261201", stamp=3)])
    assert seen == ["20260930"] and analytics_db.status()["rows"] == 3


def test_status_warns_when_the_last_sync_is_older_than_30_days():
    seed(raw())
    assert analytics_db.status()["stale"] is False
    conn = sqlite3.connect(analytics_db.DB_PATH)
    conn.execute("UPDATE sync_meta SET value = '2020-01-01 00:00:00 UTC' WHERE key = 'last_sync'")
    conn.commit()
    conn.close()
    status = analytics_db.status()
    assert status["stale"] is True and status["sync_age_days"] > 30


def test_the_pseudo_id_column_is_masked_for_claude():
    from pwmanage.ask_md import masked_rows
    assert masked_rows(["user_pseudo_id", "n"], [["abc", 1]]) == [["<masked>", 1]]
