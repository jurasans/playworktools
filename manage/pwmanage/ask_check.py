"""Statement check for Ask (WI-4): Claude's SQL is untrusted, so this runs before anything touches the database."""
import re

from .config import MAX_ROWS
from .search import UserError

# The READ ONLY transaction is the real wall; these words keep obviously wrong statements from even being shown.
FORBIDDEN = ("INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "GRANT", "REVOKE", "TRUNCATE", "COPY", "CALL",
             "SET", "INTO", "MERGE", "VACUUM", "LOCK", "EXECUTE", "PREPARE", "COMMIT", "ROLLBACK", "BEGIN", "START",
             "FETCH", "PG_SLEEP", "DO")
WORD = re.compile(r"[A-Za-z_][A-Za-z_0-9$]*")
LIMIT_VALUE = re.compile(r"\s*(\d+)\b")


def _scan(sql: str):
    """(clean, masked): comments become one space; masked also blanks string/identifier bodies, same length as clean."""
    clean, masked, i, n = [], [], 0, len(sql)
    while i < n:
        c = sql[i]
        if sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end < 0 else end
            clean.append(" "), masked.append(" ")
        elif sql.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:  # PostgreSQL block comments nest
                if sql.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif sql.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            if depth:
                raise UserError("unterminated comment")
            clean.append(" "), masked.append(" ")
        elif c in "'\"`":
            j = i + 1
            while True:
                if j >= n:
                    raise UserError("unterminated quote")
                if sql[j] == c:
                    if sql[j + 1:j + 2] == c:  # doubled quote is an escaped quote
                        j += 2
                        continue
                    break
                j += 1
            body = sql[i:j + 1]
            clean.append(body)
            masked.append(c + "x" * (len(body) - 2) + c)
            i = j + 1
        elif c == "$" and re.match(r"\$[A-Za-z_0-9]*\$", sql[i:]):
            raise UserError("dollar-quoted text is not allowed")
        else:
            clean.append(c), masked.append(c)
            i += 1
    return "".join(clean), "".join(masked)


def _top_level_limit(masked: str):
    """Position and text of the last LIMIT outside parentheses, or None."""
    depth, last = 0, None
    for m in re.finditer(r"[()]|[A-Za-z_][A-Za-z_0-9$]*", masked):
        t = m.group(0)
        if t == "(":
            depth += 1
        elif t == ")":
            depth -= 1
        elif depth == 0 and t.upper() == "LIMIT":
            last = m
    return last


def check_statement(sql, extra_forbidden=()) -> str:
    """The statement to run and to show: one SELECT/WITH, comments removed, LIMIT forced to MAX_ROWS or less."""
    if not isinstance(sql, str) or not sql.strip():
        raise UserError("no statement was generated")
    if len(sql) > 8000:
        raise UserError("the statement is too long")
    clean, masked = _scan(sql)
    clean, masked = clean.strip(), masked.strip()
    if masked.endswith(";"):  # one trailing semicolon is harmless; any other makes a second statement
        clean, masked = clean[:-1].rstrip(), masked[:-1].rstrip()
    if ";" in masked:
        raise UserError("only one statement is allowed (no ';')")
    first = WORD.match(masked)
    if not first or first.group(0).upper() not in ("SELECT", "WITH"):
        raise UserError("only a SELECT (or WITH ... SELECT) statement is allowed")
    for word in WORD.findall(masked):
        if word.upper() in FORBIDDEN or word.upper() in extra_forbidden:
            raise UserError(f"the word {word.upper()} is not allowed in a question")
    limit = _top_level_limit(masked)
    if limit is None:
        return f"{clean} LIMIT {MAX_ROWS}"
    value = LIMIT_VALUE.match(masked, limit.end())
    if not value:
        raise UserError("LIMIT must be a plain number")
    count = min(int(value.group(1)), MAX_ROWS)
    return f"{clean[:limit.end()]} {count}{clean[value.end():]}"
