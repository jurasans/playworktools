"""Markdown the Ask chat shows and stores: the session file keeps this source, the page renders it safely."""
import datetime as dt
import decimal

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


def summary(turn) -> str:
    """One plain sentence built from the result; rows never go to Claude, so it cannot write this."""
    plan = turn.get("plan") or {}
    if turn.get("error"):
        return f"{'Not run' if turn.get('status') == 'refused' else 'Failed'}: {turn['error']}"
    if turn.get("status") != "done":
        return ""
    if plan.get("source") == "metrics":
        return f"Traffic and errors for the last {plan.get('hours')} hours (level {plan.get('level')})."
    count = turn.get("row_count") or 0
    return "No rows matched." if not count else f"Found {count} row{'' if count == 1 else 's'}."


def details_markdown(turn) -> str:
    """What ran and how the answer was made, for the folded panel under the answer."""
    plan = turn.get("plan") or {}
    parts = []
    if turn.get("sql"):
        parts.append("**Tool:** database query, read-only\n\n" + sql_block(turn["sql"]))
    elif plan.get("source") == "metrics":
        parts.append("**Tool:** CloudWatch metrics\n\n" + params_list(plan))
    else:
        parts.append("**Tool:** none ran")
    if turn.get("status") == "done":
        parts.append(f"**Result:** {turn.get('row_count') or 0} rows, fetched {turn.get('fetched_at')}.")
    parts.append("**How the response was generated:** Claude planned the query from the schema and the earlier plans only; "
                 "the worker checked it and ran it in a read-only transaction. The table is the database's rows, formatted; "
                 "no rows were sent to Claude.")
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
