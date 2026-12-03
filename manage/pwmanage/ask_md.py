"""Markdown the Ask chat shows and stores: the session file keeps this source, the page renders it safely."""
import datetime as dt
import decimal
import re

from .config import MAX_ROWS

CELL_MAX = 200


def cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif isinstance(value, (dt.datetime, dt.date)):
        text = value.isoformat()
    elif isinstance(value, decimal.Decimal):
        text = format(value, "f")
    elif isinstance(value, (bytes, bytearray)):
        text = f"<{len(value)} bytes>"
    else:
        text = str(value)
    # A pipe or a line break would split the table cell, so both are escaped.
    text = text.replace("\\", "\\\\").replace("|", "\\|").replace("\r", " ").replace("\n", " ")
    return text if len(text) <= CELL_MAX else text[:CELL_MAX - 1] + "…"


def json_value(value):
    """Rows are stored as plain JSON values, so a stored answer reads the same as the one that was shown."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (dt.datetime, dt.date)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return format(value, "f")
    return str(value)


def table(columns, rows, total=None) -> str:
    if not columns:
        return "_No columns returned._"
    if not rows:
        return "_No rows matched._"
    head = "| " + " | ".join(cell(c) for c in columns) + " |"
    rule = "| " + " | ".join("---" for _ in columns) + " |"
    body = ["| " + " | ".join(cell(v) for v in row) + " |" for row in rows[:MAX_ROWS]]
    out = "\n".join([head, rule, *body])
    if len(rows) >= MAX_ROWS or (total and total > len(rows)):
        out += f"\n\n_Showing the first {len(rows)} rows; more matched._"
    return out


SENT_ROWS = 50
_MASKED = re.compile(r"(^|_)(user|device)_(pseudo_)?id$", re.I)


def masked_rows(columns, rows, limit=SENT_ROWS):
    """The part of a result Claude may see to write the answer: at most 50 rows, user_id and device_id values masked."""
    hide = [bool(_MASKED.search(str(c))) for c in columns]
    return [[("<masked>" if h and v is not None else v) for h, v in zip(hide, row)] for row in rows[:limit]]


def sql_block(sql: str) -> str:
    return "```sql\n" + sql.replace("```", "'''") + "\n```"


def params_list(plan) -> str:
    return f"- source: CloudWatch metrics\n- hours: {plan.get('hours')}\n- level: {plan.get('level')}"


def metrics_tables(result) -> str:
    parts = [f"_Window: last {result.get('hours')} hours._"]
    if result.get("apis"):
        parts.append("**API Gateway**\n\n" + table(["API", "Requests", "4xx", "5xx", "Avg latency ms"],
                     [[a["label"], a["requests"], a["errors_4xx"], a["errors_5xx"], a["avg_latency_ms"]] for a in result["apis"]]))
    if result.get("lambdas"):
        parts.append("**Lambda**\n\n" + table(["Function", "Invocations", "Errors", "Throttles", "Avg duration ms"],
                     [[x["label"], x["invocations"], x["errors"], x["throttles"], x["avg_duration_ms"]] for x in result["lambdas"]]))
    traffic = result.get("traffic") or {}
    if traffic.get("balls"):
        parts.append("**Register log lines per ball**\n\n" + table(["Ball", "Lines", "Warnings", "Errors", "Last seen"],
                     [[b["ball"], b["lines"], b["warnings"], b["errors"], b["last"]] for b in traffic["balls"]]))
    if traffic.get("lines"):
        parts.append("**Recent log lines**\n\n" + table(["Time", "Level", "Ball", "Message"],
                     [[x["time"], x["level"], x["ball"], x["message"]] for x in traffic["lines"]]))
    return "\n\n".join(parts)


def _until(turn) -> str:
    """Every analytics answer says how fresh its source is."""
    if (turn.get("plan") or {}).get("source") != "analytics":
        return ""
    return f"\n\n_Analytics data up to {turn.get('data_up_to') or 'unknown'}; only users who gave analytics consent are counted._"


def _tool(turn) -> str:
    plan = turn.get("plan") or {}
    if plan.get("source") != "analytics":
        return "database query, read-only"
    if plan.get("store", "archive") == "archive":  # a turn stored before BigQuery existed has no store
        return "analytics query on the local archive (SQLite, opened read-only)"
    size = turn.get("bytes_processed")
    return "analytics query on BigQuery (SELECT only, dry-run checked, 1 GB cap)" + ("" if size is None else f"; {size:,} bytes processed")


def summary(turn) -> str:
    """The natural answer Claude wrote from the (masked) result, else one plain sentence built from the result."""
    plan = turn.get("plan") or {}
    if turn.get("error"):
        return f"{'Not run' if turn.get('status') == 'refused' else 'Failed'}: {turn['error']}"
    if turn.get("status") != "done":
        return ""
    if turn.get("answer_text"):
        return turn["answer_text"] + _until(turn)
    if plan.get("source") == "metrics":
        return f"Traffic and errors for the last {plan.get('hours')} hours (level {plan.get('level')})."
    count = turn.get("row_count") or 0
    return ("No rows matched." if not count else f"Found {count} row{'' if count == 1 else 's'}.") + _until(turn)


def _sent_note(turn) -> str:
    sent = turn.get("sent_rows")
    if sent is None:
        return "no rows were sent to Claude."
    return (f"the result ({sent} of {turn.get('row_count') or 0} rows, only the asked columns, user_id and device_id masked) "
            "was sent to Claude to write the answer above" + ("." if turn.get("answer_text") else ", which did not answer, so the line above is the worker's."))


def details_markdown(turn) -> str:
    """What ran and how the answer was made, for the folded panel under the answer."""
    plan = turn.get("plan") or {}
    parts = []
    if turn.get("sql"):
        parts.append(f"**Tool:** {_tool(turn)}\n\n" + sql_block(turn["sql"]))
    elif plan.get("source") == "metrics":
        parts.append("**Tool:** CloudWatch metrics\n\n" + params_list(plan))
    else:
        parts.append("**Tool:** none ran")
    if turn.get("status") == "done":
        until = f" Data up to {turn['data_up_to']}." if turn.get("data_up_to") else ""
        parts.append(f"**Result:** {turn.get('row_count') or 0} rows, fetched {turn.get('fetched_at')}.{until}")
    parts.append("**How the response was generated:** Claude planned the query from the schema and the earlier plans only; "
                 "the worker checked it and ran it read-only. The table is the database's rows, formatted; "
                 + _sent_note(turn))
    if turn.get("explanation"):
        parts.append("**Why this query:** " + turn["explanation"])
    return "\n\n".join(parts)


def turn_markdown(turn) -> str:
    """The answer, then how it was answered, as one Markdown text (Copy / Export use it)."""
    parts = []
    if summary(turn):
        parts.append(summary(turn))
    if turn.get("answer_md"):
        parts.append(turn["answer_md"])
    parts.append("### How this was answered\n\n" + details_markdown(turn))
    return "\n\n".join(parts)


def session_markdown(session) -> str:
    out = [f"# {session.get('title') or 'Ask'}", f"_Environment: {session.get('env')}._"]
    for turn in session.get("turns", []):
        question = " ".join(str(turn.get("question", "")).split())  # one line, or the heading would break
        out.append(f"## {question}\n\n{turn_markdown(turn)}")
    return "\n\n".join(out) + "\n"
