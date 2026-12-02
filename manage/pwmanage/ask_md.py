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


def turn_markdown(turn) -> str:
    """Explanation, statement (or parameters) and answer, as one Markdown text (Copy / Export use it)."""
    plan = turn.get("plan") or {}
    parts = []
    if turn.get("explanation"):
        parts.append(turn["explanation"])
    if turn.get("sql"):
        parts.append(sql_block(turn["sql"]))
    elif plan.get("source") == "metrics":
        parts.append(params_list(plan))
    if turn.get("error"):
        parts.append(f"**Not run:** {turn['error']}")
    if turn.get("answer_md"):
        stamp = f"_Fetched {turn['fetched_at']}._\n\n" if turn.get("fetched_at") else ""
        parts.append(stamp + turn["answer_md"])
    return "\n\n".join(parts)


def session_markdown(session) -> str:
    out = [f"# {session.get('title') or 'Ask'}", f"_Environment: {session.get('env')}._"]
    for turn in session.get("turns", []):
        question = " ".join(str(turn.get("question", "")).split())  # one line, or the heading would break
        out.append(f"## {question}\n\n{turn_markdown(turn)}")
    return "\n\n".join(out) + "\n"
