"""Read-only traffic and error figures for one environment, from CloudWatch (no backend change needed).

API Gateway and Lambda metrics give totals; the register Lambda's log lines give recent traffic and, because only
that route logs the ball's MAC, a per-ball view of register attempts. Identify and user-count calls are not in it.
"""
import datetime as dt
import json
import re

import boto3

from .config import REGION

MAC = re.compile(r"\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b")
MAX_HOURS = 24 * 14
MAX_EVENTS = 3000  # log events scanned per request: bounds the cost and the answer time
SHOWN_LINES = 60
SHOWN_BALLS = 25
SKIP = ("START RequestId", "END RequestId", "REPORT RequestId", "INIT_START", "XRAY TraceId")

# Per environment: the API Gateway (name, stage) pairs, the Lambda function-name prefix and the register log group prefix.
ENV_SOURCES = {
    "prod": {"apis": [("registration-v2", "live", "v2 + v3 API"), ("registration", "Prod", "v1 API")],
             "functions": ("registration-v2-", "registration-RegisterSensorFunction"), "skip": "registration-v2-stage-",
             "logs": ["registration-v2-RegisterLogGroup", "/aws/lambda/registration-RegisterSensorFunction"]},
    "stage": {"apis": [("registration-v2-stage", "live", "v2 + v3 API")],
              "functions": ("registration-v2-stage-",), "skip": None,
              "logs": ["registration-v2-stage-RegisterLogGroup"]},
}


def _period(hours: int) -> int:
    return 300 if hours <= 3 else 3600 if hours <= 72 else 86400


def _series(cloudwatch, queries, start, end):
    """{id: [(iso time, value)]} for GetMetricData queries, oldest first."""
    out = {}
    for i in range(0, len(queries), 400):  # GetMetricData takes at most 500 queries
        token = None
        while True:
            kwargs = {"MetricDataQueries": queries[i:i + 400], "StartTime": start, "EndTime": end, "ScanBy": "TimestampAscending"}
            if token:
                kwargs["NextToken"] = token
            page = cloudwatch.get_metric_data(**kwargs)
            for r in page["MetricDataResults"]:
                out.setdefault(r["Id"], []).extend((t.isoformat(), float(v)) for t, v in zip(r["Timestamps"], r["Values"]))
            token = page.get("NextToken")
            if not token:
                break
    return out


def _query(qid, namespace, metric, dims, period, stat="Sum"):
    return {"Id": qid, "MetricStat": {"Metric": {"Namespace": namespace, "MetricName": metric,
            "Dimensions": [{"Name": k, "Value": v} for k, v in dims]}, "Period": period, "Stat": stat}}


def _functions(cloudwatch, source):
    names = set()
    for page in cloudwatch.get_paginator("list_metrics").paginate(Namespace="AWS/Lambda", MetricName="Invocations"):
        for m in page["Metrics"]:
            if len(m["Dimensions"]) == 1 and m["Dimensions"][0]["Name"] == "FunctionName":
                names.add(m["Dimensions"][0]["Value"])
    keep = [n for n in sorted(names) if n.startswith(source["functions"]) and not (source["skip"] and n.startswith(source["skip"]))]
    return keep


def _label(function: str) -> str:
    kind = "authorizer" if "Authorizer" in function else "register"
    return f"{kind} ({'v1' if function.startswith('registration-Register') else 'v2/v3'})"


def overview(cloudwatch, source, hours: int) -> dict:
    end = dt.datetime.now(dt.UTC)
    start = end - dt.timedelta(hours=hours)
    period = _period(hours)
    queries, apis, funcs = [], [], _functions(cloudwatch, source)
    for n, (name, stage, label) in enumerate(source["apis"]):
        dims = [("ApiName", name), ("Stage", stage)]
        for key, metric, stat in (("count", "Count", "Sum"), ("e4", "4XXError", "Sum"), ("e5", "5XXError", "Sum"), ("lat", "Latency", "Average")):
            queries.append(_query(f"a{n}{key}", "AWS/ApiGateway", metric, dims, period, stat))
        apis.append((n, label))
    for n, fn in enumerate(funcs):
        for key, metric, stat in (("inv", "Invocations", "Sum"), ("err", "Errors", "Sum"), ("thr", "Throttles", "Sum"), ("dur", "Duration", "Average")):
            queries.append(_query(f"f{n}{key}", "AWS/Lambda", metric, [("FunctionName", fn)], period, stat))
    data = _series(cloudwatch, queries, start, end) if queries else {}
    total = lambda qid: int(sum(v for _, v in data.get(qid, [])))
    avg = lambda qid: round(sum(v for _, v in data.get(qid, [])) / len(data[qid]), 1) if data.get(qid) else None
    return {
        "period_seconds": period,
        "apis": [{"label": label, "requests": total(f"a{n}count"), "errors_4xx": total(f"a{n}e4"), "errors_5xx": total(f"a{n}e5"),
                  "avg_latency_ms": avg(f"a{n}lat"), "series": {"requests": data.get(f"a{n}count", []), "errors_4xx": data.get(f"a{n}e4", []), "errors_5xx": data.get(f"a{n}e5", [])}}
                 for n, label in apis],
        "lambdas": [{"label": _label(fn), "invocations": total(f"f{n}inv"), "errors": total(f"f{n}err"), "throttles": total(f"f{n}thr"),
                     "avg_duration_ms": avg(f"f{n}dur")} for n, fn in enumerate(funcs)],
    }


def _log_groups(logs, source):
    found = []
    for prefix in source["logs"]:
        for page in logs.get_paginator("describe_log_groups").paginate(logGroupNamePrefix=prefix):
            found += [g["logGroupName"] for g in page["logGroups"]]
    return found


def _events(logs, groups, hours):
    start = int((dt.datetime.now(dt.UTC) - dt.timedelta(hours=hours)).timestamp() * 1000)
    events = []
    for group in groups:
        for page in logs.get_paginator("filter_log_events").paginate(logGroupName=group, startTime=start, PaginationConfig={"MaxItems": MAX_EVENTS}):
            events += page["events"]
    events.sort(key=lambda e: e["timestamp"])
    return events


def _parse(event):
    """{time, level, message, ball} from one log line, or None for the Lambda platform lines."""
    raw = event["message"].strip()
    if raw.startswith(SKIP):
        return None
    level, message = "INFO", raw
    if raw.startswith("{"):
        try:
            body = json.loads(raw)
            # Lambda's own events, the embedded-metric lines and the cold-start boilerplate are not traffic.
            if str(body.get("type", "")).startswith("platform.") or "_aws" in body:
                return None
            if str(body.get("message", "")).startswith(("Found credentials", "successfully patched")):
                return None
            level, message = str(body.get("level", "INFO")).upper(), str(body.get("message", raw))
        except ValueError:
            pass
    # The MAC is searched in the whole raw line: it can sit in the message or in a structured field.
    mac = MAC.search(event["message"])
    return {"time": dt.datetime.fromtimestamp(event["timestamp"] / 1000, dt.UTC).isoformat(), "level": level,
            "message": message[:300], "ball": mac.group(0).upper() if mac else None}


def traffic(logs, source, hours: int, level: str | None) -> dict:
    lines = [p for p in map(_parse, _events(logs, _log_groups(logs, source), hours)) if p]
    balls = {}
    for line in lines:
        if line["ball"]:
            b = balls.setdefault(line["ball"], {"ball": line["ball"], "lines": 0, "warnings": 0, "errors": 0, "last": line["time"]})
            b["lines"] += 1
            b["warnings"] += line["level"] == "WARNING"
            b["errors"] += line["level"] in ("ERROR", "CRITICAL")
            b["last"] = line["time"]
    ranked = sorted(balls.values(), key=lambda b: (b["errors"], b["warnings"], b["lines"]), reverse=True)[:SHOWN_BALLS]
    shown = [l for l in lines if not level or level == "ALL" or l["level"] == level]
    return {"lines": shown[-SHOWN_LINES:][::-1], "balls": ranked, "scanned": len(lines), "capped": len(lines) >= MAX_EVENTS}


def collect(env_name: str, hours, level=None, cloudwatch=None, logs=None) -> dict:
    hours = max(1, min(int(hours or 24), MAX_HOURS))
    source = ENV_SOURCES[env_name]
    cloudwatch = cloudwatch or boto3.client("cloudwatch", region_name=REGION)
    logs = logs or boto3.client("logs", region_name=REGION)
    return {"hours": hours, **overview(cloudwatch, source, hours), "traffic": traffic(logs, source, hours, level)}
