import pytest

from pwmanage.ask_check import check_statement
from pwmanage.search import UserError


@pytest.mark.parametrize("sql", [
    "UPDATE sensors SET device_id = NULL",
    "DELETE FROM sensors",
    "INSERT INTO customers (id) VALUES ('x')",
    "DROP TABLE sensors",
    "SELECT 1; SELECT 2",
    "SELECT 1; DROP TABLE sensors",
    "SELECT 1 /* ; */ ; DELETE FROM sensors",
    "SELECT 1 -- hi\n; DELETE FROM sensors",
    "WITH x AS (DELETE FROM sensors RETURNING *) SELECT * FROM x",
    "SELECT * INTO newtable FROM sensors",
    "SELECT * FROM sensors FOR UPDATE",
    "SET ROLE admin",
    "EXPLAIN SELECT 1",
    "SELECT pg_sleep(100)",
    "SELECT $$ x $$",
    "SELECT 'unterminated",
    "SELECT 1 /* unterminated",
    "SELECT * FROM sensors LIMIT ALL",
    "",
    None,
])
def test_rejected(sql):
    with pytest.raises(UserError):
        check_statement(sql)


def test_comment_cannot_hide_a_second_statement():
    # The line comment ends at the newline, so the DROP is real code and is caught.
    with pytest.raises(UserError):
        check_statement("SELECT 1 -- x\nDROP TABLE sensors")
    out = check_statement("SELECT 1 /* DROP TABLE x; */")
    assert "DROP" not in out and ";" not in out


def test_words_inside_strings_and_names_are_fine():
    sql = check_statement("SELECT updated_at, 'drop; set' AS note FROM sensors WHERE name = 'a''b'")
    assert "'drop; set'" in sql and "'a''b'" in sql


def test_missing_limit_is_added_and_big_limit_is_cut():
    assert check_statement("SELECT id FROM sensors").endswith("LIMIT 200")
    assert check_statement("SELECT id FROM sensors;").endswith("LIMIT 200")
    assert check_statement("SELECT id FROM sensors LIMIT 5000") == "SELECT id FROM sensors LIMIT 200"
    assert check_statement("select id from sensors limit 7 offset 3") == "select id from sensors limit 7 offset 3"


def test_inner_limit_does_not_count_for_the_outer_query():
    sql = check_statement("WITH x AS (SELECT id FROM sensors LIMIT 3) SELECT * FROM x")
    assert sql.endswith(") SELECT * FROM x LIMIT 200")


def test_with_select_is_allowed():
    assert check_statement("WITH x AS (SELECT 1 AS a) SELECT a FROM x").startswith("WITH")
