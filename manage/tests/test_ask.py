import json
import time

import pytest

from conftest import FakeConn
from pwmanage import ask, ask_md, service
from pwmanage.ask_store import Store
from pwmanage.config import ENVS
from pwmanage.search import UserError


class FakeAudit:
    def __init__(self):
        self.lines = []

    def write(self, event):
        self.lines.append(event)


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path / "ask")


def call(request, conn=None, store=None, audit=None):
    conn = conn or FakeConn()
    audit = audit if audit is not None else FakeAudit()
    answer = service.handle({"env": "stage", "actor": "admin", **request}, connect=lambda env: conn, audit=audit, store=store)
    return answer, conn, audit


def ask_db(store, sql="SELECT id FROM sensors", question="which balls?", session=None, conn=None):
    plan = {"source": "db", "sql": sql, "explanation": "Lists balls."}
    return call({"op": "ask_plan", "question": question, "plan": plan, "session": session}, conn, store)


# plan parser (the fake CLI is the raw text it would print)
def test_parse_plan_from_cli_text():
    raw = 'Sure!\n{"source":"db","sql":"SELECT 1","explanation":"x"}\nbye'
    assert ask.parse_plan(raw) == {"source": "db", "sql": "SELECT 1", "explanation": "x"}


@pytest.mark.parametrize("raw", ["no json here", "{not json}", "[1]", {"source": "db"}, {"source": "db", "sql": 5}])
def test_parse_plan_refuses_bad_replies(raw):
    with pytest.raises(UserError):
        ask.parse_plan(raw)


def test_firebase_and_unknown_sources_are_not_available():
    for source in ("firebase", "whatever", None):
        plan = ask.parse_plan({"source": source, "sql": "SELECT 1"})
        assert plan["source"] == "unsupported" and "not available" in plan["why"]


def test_explanation_is_cut_to_400():
    assert len(ask.parse_plan({"source": "unsupported", "why": "w", "explanation": "x" * 900})["explanation"]) == 400


@pytest.mark.parametrize("hours", [0, -1, 337, "abc", None, 1.5, True, float("inf"), "1e999"])
def test_metrics_hours_are_validated(hours):
    with pytest.raises(UserError):
        ask.parse_plan({"source": "metrics", "hours": hours, "level": "ALL"})


def test_metrics_level_is_validated_and_defaults():
    assert ask.parse_plan({"source": "metrics", "hours": "24"})["level"] == "ALL"
    assert ask.parse_plan({"source": "metrics", "hours": 3, "level": "error"})["level"] == "ERROR"
    with pytest.raises(UserError):
        ask.parse_plan({"source": "metrics", "hours": 3, "level": "; DROP"})


# running
def test_run_uses_a_read_only_transaction_and_rolls_back(store):
    conn = FakeConn([("FROM sensors", {"columns": ["id"], "rows": [("AA",), ("BB",)]})])
    answer, _, audit = ask_db(store, conn=conn)
    assert answer["ok"]
    sid, tid = answer["session"]["id"], answer["turn"]
    assert answer["session"]["turns"][0]["status"] == "planned" and conn.executed == []  # shown before it runs
    answer, conn, audit = call({"op": "ask_run", "session": sid, "turn": tid}, conn, store)
    sql = conn.sql()
    assert sql[0] == "START TRANSACTION READ ONLY" and sql[-1] == "ROLLBACK" and sql[1].endswith("LIMIT 200")
    assert not any("SET TRANSACTION" in s for s in sql)
    assert conn.autocommit is False and conn.closed
    turn = answer["session"]["turns"][0]
    assert turn["status"] == "done" and turn["rows"] == [["AA"], ["BB"]] and "| AA |" in turn["answer_md"]
    assert turn["summary"] == "Found 2 rows." and turn["markdown"].startswith("Found 2 rows.")
    assert "read-only" in turn["details_md"] and "SELECT" in turn["details_md"] and "no rows were sent to Claude" in turn["details_md"]
    assert turn["markdown"].index("| AA |") < turn["markdown"].index("How this was answered")
    assert audit.lines[-1]["op"] == "ask" and audit.lines[-1]["rows"] == 2 and audit.lines[-1]["who"]["user"] == "admin"


def test_the_result_sent_to_claude_is_masked_capped_and_audited(store):
    rows = [(f"M{i}", f"user{i}", None) for i in range(80)]
    conn = FakeConn([("FROM sensors", {"columns": ["id", "user_id", "device_id"], "rows": rows})])
    answer, _, _ = ask_db(store, "SELECT id, user_id, device_id FROM sensors", conn=conn)
    sid, tid = answer["session"]["id"], answer["turn"]
    call({"op": "ask_run", "session": sid, "turn": tid}, conn, store)
    got, *_ = call({"op": "ask_payload", "session": sid, "turn": tid}, conn, store)
    payload = got["payload"]
    assert len(payload["rows"]) == 50 and payload["row_count"] == 80
    assert payload["rows"][0] == ["M0", "<masked>", None] and "user1" not in str(payload)
    done, _, audit = call({"op": "ask_answer", "session": sid, "turn": tid, "text": "80 balls: M0, M1 ..."}, conn, store)
    turn = done["session"]["turns"][0]
    assert turn["summary"] == "80 balls: M0, M1 ..." and turn["markdown"].startswith("80 balls")
    assert "50 of 80 rows" in turn["details_md"] and "no rows were sent" not in turn["details_md"]
    assert audit.lines[-1]["sent_to_claude"] is True and audit.lines[-1]["sent_rows"] == 50 and audit.lines[-1]["answered"]


def test_without_an_answer_the_worker_sentence_stays_and_the_send_is_still_recorded(store):
    conn = FakeConn([("FROM sensors", {"columns": ["id"], "rows": [("AA",)]})])
    answer, _, _ = ask_db(store, conn=conn)
    sid, tid = answer["session"]["id"], answer["turn"]
    call({"op": "ask_run", "session": sid, "turn": tid}, conn, store)
    done, _, audit = call({"op": "ask_answer", "session": sid, "turn": tid, "text": ""}, conn, store)
    assert done["session"]["turns"][0]["summary"] == "Found 1 row." and audit.lines[-1]["answered"] is False


def test_a_statement_that_fails_the_check_is_refused_and_never_runs(store):
    conn = FakeConn()
    answer, _, audit = ask_db(store, "DELETE FROM sensors", conn=conn)
    turn = answer["session"]["turns"][0]
    assert turn["status"] == "refused" and "SELECT" in turn["error"] and conn.executed == []
    assert audit.lines[0]["question"] == "which balls?"
    answer, *_ = call({"op": "ask_run", "session": answer["session"]["id"], "turn": answer["turn"]}, conn, store)
    assert not answer["ok"] and conn.executed == []


def test_a_stored_statement_is_rechecked_on_run_again(store):
    answer, *_ = ask_db(store)
    sid = answer["session"]["id"]
    path = store._path("stage", sid)
    data = json.loads(path.read_text())
    data["turns"][0]["sql"] = "DELETE FROM sensors"  # a hand-edited session file must not run
    path.write_text(json.dumps(data))
    conn = FakeConn()
    answer, *_ = call({"op": "ask_rerun", "session": sid, "turn": data["turns"][0]["id"]}, conn, store)
    assert answer["session"]["turns"][-1]["status"] == "refused" and conn.executed == []


def test_run_again_adds_a_new_turn(store):
    conn = FakeConn([("FROM sensors", {"columns": ["id"], "rows": [("AA",)]})])
    answer, *_ = ask_db(store, conn=conn)
    sid, tid = answer["session"]["id"], answer["turn"]
    call({"op": "ask_run", "session": sid, "turn": tid}, conn, store)
    answer, *_ = call({"op": "ask_rerun", "session": sid, "turn": tid}, conn, store)
    turns = answer["session"]["turns"]
    assert len(turns) == 2 and turns[1]["status"] == "done" and turns[1]["rerun_of"] == tid
    again, *_ = call({"op": "ask_run", "session": sid, "turn": tid}, conn, store)
    assert not again["ok"]  # an answered turn is never refreshed in place


def test_statement_timeout_stops_and_marks_the_turn(store, monkeypatch):
    monkeypatch.setattr(ask, "STATEMENT_SECONDS", 0.05)

    class Slow(FakeConn):
        def cursor(self):
            cur = super().cursor()
            run = cur.execute

            def execute(sql, params=()):
                if sql.startswith("SELECT"):
                    time.sleep(0.4)
                return run(sql, params)
            cur.execute = execute
            return cur
    conn = Slow()
    conn.kill = lambda: setattr(conn, "killed", True)
    answer, *_ = ask_db(store, conn=conn)
    answer, *_ = call({"op": "ask_run", "session": answer["session"]["id"], "turn": answer["turn"]}, conn, store)
    assert answer["kind"] == "timeout" and conn.killed
    listed = call({"op": "ask_sessions"}, store=store)[0]["sessions"]
    assert listed[0]["turns"] == 1


def test_metrics_turn_runs_collect(store, monkeypatch):
    seen = []
    result = {"apis": [{"label": "v2", "requests": 4, "errors_4xx": 0, "errors_5xx": 1, "avg_latency_ms": 9}],
              "lambdas": [], "traffic": {"balls": [], "lines": []}}

    def fake(env, hours, level):
        seen.append((env, hours, level))
        return {"hours": hours, **result}
    monkeypatch.setattr(ask.metrics, "collect", fake)
    plan = {"source": "metrics", "hours": 24, "level": "ERROR", "explanation": "5xx"}
    answer, *_ = call({"op": "ask_plan", "question": "5xx yesterday", "plan": plan}, store=store)
    run, *_ = call({"op": "ask_run", "session": answer["session"]["id"], "turn": answer["turn"]}, store=store)
    assert seen == [("stage", 24, "ERROR")] and "| v2 | 4 | 0 | 1 | 9 |" in run["session"]["turns"][0]["answer_md"]


def test_context_has_schema_and_history_but_never_rows(store):
    conn = FakeConn([("information_schema", {"rows": [("sensors", "id", "text"), ("sensors", "version", "integer")]}),
                     ("FROM sensors", {"columns": ["id"], "rows": [("SECRET-ROW",)]})])
    answer, *_ = ask_db(store, conn=conn)
    sid = answer["session"]["id"]
    call({"op": "ask_run", "session": sid, "turn": answer["turn"]}, conn, store)
    ctx = ask.dispatch({"op": "ask_context", "session": sid}, "stage", lambda env: conn, ENVS["stage"], store)[0]
    assert ctx["schema"] == {"sensors": [["id", "text"], ["version", "integer"]]}
    assert ctx["history"][0]["question"] == "which balls?" and ctx["history"][0]["plan"]["sql"].startswith("SELECT id")
    assert "SECRET-ROW" not in json.dumps(ctx)


# sessions
def test_create_continue_rename_archive_restore_delete(store):
    answer, *_ = ask_db(store, question="x" * 100)
    sid = answer["session"]["id"]
    assert len(answer["session"]["title"]) == 60
    second, *_ = ask_db(store, question="and prod?", session=sid)
    assert len(second["session"]["turns"]) == 2 and second["session"]["id"] == sid
    call({"op": "ask_rename", "session": sid, "title": "My chat"}, store=store)
    assert call({"op": "ask_sessions"}, store=store)[0]["sessions"][0]["title"] == "My chat"
    call({"op": "ask_archive", "session": sid}, store=store)
    assert call({"op": "ask_sessions"}, store=store)[0]["sessions"] == []
    assert len(call({"op": "ask_sessions", "archived": True}, store=store)[0]["sessions"]) == 1
    call({"op": "ask_restore", "session": sid}, store=store)
    assert len(call({"op": "ask_sessions"}, store=store)[0]["sessions"]) == 1
    answer, _, audit = call({"op": "ask_delete", "session": sid}, store=store)
    assert answer["ok"] and not store._path("stage", sid).exists()
    assert audit.lines[-1]["op"] == "ask_delete" and audit.lines[-1]["session"] == sid and "question" not in audit.lines[-1]
    assert not call({"op": "ask_open", "session": sid}, store=store)[0]["ok"]


def test_search_by_text(store):
    ask_db(store, question="premium balls")
    ask_db(store, question="customers named Bob")
    found = call({"op": "ask_sessions", "search": "BOB"}, store=store)[0]["sessions"]
    assert [s["first_question"] for s in found] == ["customers named Bob"]


@pytest.mark.parametrize("bad", ["../../etc/passwd", "..\\x", "a" * 32, "ABCDEF" * 5 + "AB", "", None, "/abs"])
def test_a_session_id_cannot_leave_the_folder(store, bad):
    for op in ("ask_open", "ask_delete", "ask_archive", "ask_export"):
        answer, *_ = call({"op": op, "session": bad}, store=store)
        assert not answer["ok"]
    planned = call({"op": "ask_plan", "question": "q", "plan": {"source": "unsupported"}, "session": bad}, store=store)[0]
    assert bad in (None, "") or not planned["ok"]


def test_turn_cap(store, monkeypatch):
    monkeypatch.setattr("pwmanage.ask_store.MAX_TURNS", 3)
    sid = ask_db(store)[0]["session"]["id"]
    ask_db(store, session=sid)
    ask_db(store, session=sid)
    answer = ask_db(store, session=sid)[0]
    assert not answer["ok"] and "questions already" in answer["error"]


def test_session_cap_removes_oldest_archived_else_refuses(store, monkeypatch):
    monkeypatch.setattr("pwmanage.ask_store.MAX_SESSIONS", 2)
    a = ask_db(store, question="a")[0]["session"]["id"]
    b = ask_db(store, question="b")[0]["session"]["id"]
    refused = ask_db(store, question="c")[0]
    assert not refused["ok"] and "archive or delete" in refused["error"]
    call({"op": "ask_archive", "session": a}, store=store)
    assert ask_db(store, question="c")[0]["ok"]
    assert not store._path("stage", a).exists() and store._path("stage", b).exists()


def test_sessions_are_per_environment(store):
    ask_db(store)
    assert call({"op": "ask_sessions", "env": "prod"}, store=store)[0]["sessions"] == []


# markdown
def test_table_escapes_pipes_and_newlines_and_cuts_long_cells():
    md = ask_md.table(["a|b"], [["x|y\nz"], ["q" * 500]])
    lines = md.splitlines()
    assert lines[0] == "| a\\|b |" and lines[2] == "| x\\|y z |"
    assert lines[3].endswith("… |") and len(lines[3]) < 220


def test_row_cap_line():
    md = ask_md.table(["n"], [[i] for i in range(200)])
    assert "Showing the first 200 rows; more matched" in md
    assert "more matched" not in ask_md.table(["n"], [[1]])


def test_raw_html_and_javascript_links_are_stored_as_written(store):
    # The page renders them inert; the file keeps the source untouched.
    plan = {"source": "unsupported", "why": "<img src=x onerror=alert(1)> [x](javascript:alert(1))"}
    answer, *_ = call({"op": "ask_plan", "question": "q", "plan": plan}, store=store)
    assert "<img src=x" in answer["session"]["turns"][0]["markdown"]


def test_export_is_the_markdown_source(store):
    conn = FakeConn([("FROM sensors", {"columns": ["id"], "rows": [("AA",)]})])
    answer, *_ = ask_db(store, question="which\nballs?", conn=conn)
    sid = answer["session"]["id"]
    call({"op": "ask_run", "session": sid, "turn": answer["turn"]}, conn, store)
    md = call({"op": "ask_export", "session": sid}, store=store)[0]["markdown"]
    assert md.startswith("# which balls?") and "## which balls?" in md and "```sql" in md and "| AA |" in md
