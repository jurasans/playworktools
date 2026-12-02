"""Ask (WI-4): plain-language read-only questions. Claude only plans; everything it says is checked here.

Rows never leave this process except to the page: the planner gets the schema and earlier plans, never answers.
"""
import json
import re
import threading
import time

from . import metrics
from .ask_check import check_statement
from .ask_md import details_markdown, json_value, metrics_tables, session_markdown, summary, table, turn_markdown
from .ask_store import Store
from .config import MAX_ROWS
from .search import UserError

OPS = ("ask_context", "ask_plan", "ask_run", "ask_rerun", "ask_sessions", "ask_open", "ask_rename",
       "ask_archive", "ask_restore", "ask_delete", "ask_export")
TABLES = ("licenses", "sensors", "customers", "sensor_devices")
STATEMENT_SECONDS = 15
EXPLANATION_MAX = 400
QUESTION_MAX = 1000
LEVELS = ("ALL", "INFO", "WARNING", "ERROR", "CRITICAL")
NOT_AVAILABLE = "This question needs data Ask does not have (analytics or Firebase events are not available here)."

# What the column names alone do not say; sent to the planner next to the schema.
MEANINGS = {
    "licenses.license_type": "the app tier: 1 MyPlayBall (1 user), 2 Basic (50 users), 3 and above Premium (unlimited)",
    "licenses.max_users": "optional override of the users a licence allows; empty means the tier's default",
    "sensors.id": "the ball's Bluetooth MAC address",
    "sensors.license_id": "the licence the ball belongs to (licenses.id)",
    "sensors.device_id": "the tablet currently linked to the ball; empty when none",
    "sensors.customer_id": "the customer that owns the ball (customers.id, which is the customer's name)",
    "sensors.version": "API version the ball last used (empty counts as 1)",
    "sensor_devices.sensor_id": "a ball (sensors.id); one row per tablet that registered it",
    "sensor_devices.user_count": "how many users that tablet reported for the ball; sum over the ball for its total",
}


class Timeout(UserError):
    """The statement ran past its limit and its connection was dropped."""


def parse_plan(raw) -> dict:
    """Plan dict from the planner's reply (a dict, or text holding one JSON object), validated; never trusts it."""
    if isinstance(raw, str):
        found = re.search(r"\{[\s\S]*\}", raw)
        if not found:
            raise UserError("the planner did not answer with a plan")
        try:
            raw = json.loads(found.group(0))
        except ValueError:
            raise UserError("the planner's plan was not valid JSON")
    if not isinstance(raw, dict):
        raise UserError("the planner's plan was not an object")
    explanation = str(raw.get("explanation") or "").strip()[:EXPLANATION_MAX]
    source = raw.get("source")
    if source == "db":
        sql = raw.get("sql")
        if not isinstance(sql, str):
            raise UserError("the plan has no statement")
        return {"source": "db", "sql": sql, "explanation": explanation}
    if source == "metrics":
        return {"source": "metrics", "hours": _hours(raw.get("hours")), "level": _level(raw.get("level")), "explanation": explanation}
    why = str(raw.get("why") or "").strip()[:EXPLANATION_MAX] if source == "unsupported" else ""
    return {"source": "unsupported", "why": why or NOT_AVAILABLE, "explanation": explanation}


def _hours(value) -> int:
    try:
        hours = int(value) if not isinstance(value, bool) and float(value) == int(float(value)) else None
    except (TypeError, ValueError, OverflowError):
        hours = None
    if hours is None or not 1 <= hours <= metrics.MAX_HOURS:
        raise UserError(f"hours must be a whole number from 1 to {metrics.MAX_HOURS}")
    return hours


def _level(value) -> str:
    level = str(value or "ALL").upper()
    if level not in LEVELS:
        raise UserError(f"level must be one of {', '.join(LEVELS)}")
    return level


def _schema(conn):
    cur = conn.cursor()
    marks = ", ".join("%s" for _ in TABLES)
    cur.execute(f"SELECT table_name, column_name, data_type FROM information_schema.columns "
                f"WHERE table_schema = 'public' AND table_name IN ({marks}) ORDER BY table_name, ordinal_position", list(TABLES))
    schema = {}
    for name, column, kind in cur.fetchall():
        schema.setdefault(name, []).append([column, kind])
    return schema


def _history(session):
    """Earlier questions and the plans they produced: never rows."""
    out = []
    for turn in session["turns"]:
        plan = turn.get("plan") or {}
        out.append({"question": turn.get("question"), "plan": {k: v for k, v in plan.items() if k != "explanation"}})
    return out


def _view(session):
    return {**session, "turns": [{**t, "markdown": turn_markdown(t), "summary": summary(t), "details_md": details_markdown(t)} for t in session["turns"]]}


def _timed(fn, seconds, on_timeout=None):
    box = {}

    def target():
        try:
            box["value"] = fn()
        except BaseException as error:  # handed back to the caller's thread
            box["error"] = error
    worker = threading.Thread(target=target, daemon=True)
    worker.start()
    worker.join(seconds)
    if worker.is_alive():
        if on_timeout:
            on_timeout()
        raise Timeout(f"the statement took longer than {seconds} seconds and was stopped")
    if "error" in box:
        raise box["error"]
    return box["value"]


def run_readonly(conn, sql):
    """START TRANSACTION READ ONLY in autocommit mode: pg8000 would already have opened a normal transaction."""
    conn.rollback()
    conn.autocommit = True
    cur = conn.cursor()
    try:
        cur.execute("START TRANSACTION READ ONLY")
        cur.execute(sql)
        columns = [c[0] for c in (cur.description or [])]
        rows = [[json_value(v) for v in row] for row in cur.fetchall()[:MAX_ROWS]]
    finally:
        try:
            cur.execute("ROLLBACK")
        except Exception:
            pass
        conn.autocommit = False
    return columns, rows


def _execute(turn, env_name, conn):
    plan = turn["plan"]
    if plan["source"] == "db":
        sql = check_statement(turn["sql"])  # re-checked on every run, a stored statement included
        turn["sql"] = sql
        columns, rows = _timed(lambda: run_readonly(conn, sql), STATEMENT_SECONDS, getattr(conn, "kill", None))
        turn.update(columns=columns, rows=rows, row_count=len(rows), answer_md=table(columns, rows))
    else:
        result = _timed(lambda: metrics.collect(env_name, plan["hours"], plan["level"]), STATEMENT_SECONDS)
        turn.update(row_count=len(result["apis"]) + len(result["lambdas"]) + len(result["traffic"]["balls"]),
                    answer_md=metrics_tables(result))
    turn.update(status="done", error=None, fetched_at=time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()))


def _audit_of(turn, session_id):
    plan = turn["plan"]
    return {"session": session_id, "question": turn["question"], "source": plan["source"],
            "statement": turn.get("sql"), "hours": plan.get("hours"), "level": plan.get("level"),
            "rows": turn.get("row_count"), "status": turn["status"], "error": turn.get("error")}


def dispatch(request, env_name, connect, env, store=None):
    """(answer, audit line or None). Never trusts the plan; the environment was already unlock-checked by the caller."""
    op, store = request.get("op"), store or Store()
    if op == "ask_sessions":
        return {"ok": True, "sessions": store.summaries(env_name, request.get("search"), request.get("archived"))}, None
    if op == "ask_open":
        return {"ok": True, "session": _view(store.load(env_name, request.get("session")))}, None
    if op == "ask_export":
        return {"ok": True, "markdown": session_markdown(store.load(env_name, request.get("session")))}, None
    if op == "ask_rename":
        store.rename(env_name, request.get("session"), request.get("title"))
        return {"ok": True}, None
    if op in ("ask_archive", "ask_restore"):
        store.set_archived(env_name, request.get("session"), op == "ask_archive")
        return {"ok": True}, {"session": request.get("session")}
    if op == "ask_delete":
        store.delete(env_name, request.get("session"))
        return {"ok": True}, {"session": request.get("session")}
    if op == "ask_context":
        session = store.load(env_name, request["session"]) if request.get("session") else None
        conn = connect(env)
        try:
            schema = _schema(conn)
        finally:
            conn.close()
        return {"ok": True, "schema": schema, "meanings": MEANINGS, "history": _history(session) if session else []}, None
    if op == "ask_plan":
        return _plan_turn(request, env_name, store)
    session = store.load(env_name, request.get("session"))
    turn = next((t for t in session["turns"] if t["id"] == request.get("turn")), None)
    if turn is None:
        raise UserError("that question does not exist")
    if op == "ask_rerun":
        if turn.get("plan", {}).get("source") not in ("db", "metrics") or turn.get("status") == "refused":
            raise UserError("that question has nothing to run again")
        copy = {k: turn[k] for k in ("question", "plan", "explanation", "sql") if k in turn}
        copy.update(status="planned", rerun_of=turn["id"], actor=str(request.get("actor") or "unknown"))
        turn = store.add_turn(env_name, session, copy)
    elif turn.get("status") != "planned":
        raise UserError("that question was already run: use Run again")
    return _run_turn(request, env_name, connect, env, store, session, turn)


def _plan_turn(request, env_name, store):
    question = " ".join(str(request.get("question") or "").split())
    if not question:
        raise UserError("type a question first")
    if len(question) > QUESTION_MAX:
        raise UserError(f"the question is longer than {QUESTION_MAX} characters")
    actor = str(request.get("actor") or "unknown")
    session = store.load(env_name, request["session"]) if request.get("session") else None
    if session and len(session["turns"]) >= 50:
        raise UserError("this chat has 50 questions already: start a new chat")
    turn = {"question": question, "actor": actor, "status": "planned"}
    try:
        plan = parse_plan(request.get("plan"))
        turn["plan"], turn["explanation"] = plan, plan.get("explanation", "")
        if plan["source"] == "db":
            turn["sql"] = check_statement(plan["sql"])
        elif plan["source"] == "unsupported":
            turn.update(status="refused", error=plan["why"])
    except UserError as error:  # the statement is still shown (when there is one) with the reason it was refused
        turn.setdefault("plan", {"source": "refused"})
        if isinstance(request.get("plan"), dict) and isinstance(request["plan"].get("sql"), str):
            turn["sql"] = request["plan"]["sql"][:8000]
        turn.update(status="refused", error=str(error))
    if session is None:
        session = store.create(env_name, question, actor)
    store.add_turn(env_name, session, turn)
    return {"ok": True, "session": _view(session), "turn": turn["id"]}, _audit_of(turn, session["id"])


def _run_turn(request, env_name, connect, env, store, session, turn):
    conn = connect(env) if turn["plan"]["source"] == "db" else None
    try:
        try:
            _execute(turn, env_name, conn)
        except Timeout as error:
            turn.update(status="failed", error=str(error))
            store.save(env_name, session)
            raise
        except UserError as error:
            turn.update(status="refused", error=str(error))
    finally:
        if conn is not None:
            conn.close()
    store.save(env_name, session)
    return {"ok": True, "session": _view(session), "turn": turn["id"]}, _audit_of(turn, session["id"])
