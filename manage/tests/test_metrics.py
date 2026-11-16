import datetime as dt

from pwmanage import metrics

NOW = dt.datetime.now(dt.UTC)


class FakePaginator:
    def __init__(self, pages):
        self.pages = pages

    def paginate(self, **kwargs):
        prefix = kwargs.get("logGroupNamePrefix")
        if prefix:  # only the group whose name starts with the prefix is found, like the real call
            return iter([{"logGroups": [g for p in self.pages for g in p["logGroups"] if g["logGroupName"].startswith(prefix)]}])
        return iter(self.pages)


class FakeCloudWatch:
    def __init__(self, functions):
        self.functions = functions

    def get_paginator(self, _):
        return FakePaginator([{"Metrics": [{"Dimensions": [{"Name": "FunctionName", "Value": f}]} for f in self.functions]}])

    def get_metric_data(self, MetricDataQueries, **_):
        return {"MetricDataResults": [{"Id": q["Id"], "Timestamps": [NOW], "Values": [3.0]} for q in MetricDataQueries]}


class FakeLogs:
    def __init__(self, messages):
        self.messages = messages

    def get_paginator(self, name):
        if name == "describe_log_groups":
            return FakePaginator([{"logGroups": [{"logGroupName": "registration-v2-RegisterLogGroupX"}]}])
        events = [{"timestamp": int(NOW.timestamp() * 1000) + i, "message": m} for i, m in enumerate(self.messages)]
        return FakePaginator([{"events": events}])


def test_overview_keeps_only_this_environments_lambdas():
    cw = FakeCloudWatch(["registration-v2-RegisterFunctionA", "registration-v2-stage-RegisterFunctionB", "other-fn"])
    out = metrics.overview(cw, metrics.ENV_SOURCES["prod"], 24)
    assert [l["label"] for l in out["lambdas"]] == ["register (v2/v3)"]
    assert out["apis"][0]["requests"] == 3 and out["apis"][0]["errors_5xx"] == 3


def test_traffic_groups_register_lines_per_ball_and_skips_platform_lines():
    lines = ['START RequestId: abc',
             '{"level":"INFO","message":"register request AA:BB:CC:DD:EE:01"}',
             '{"level":"WARNING","message":"Device mismatch for aa:bb:cc:dd:ee:01"}',
             '{"level":"INFO","message":"no ball here"}']
    out = metrics.traffic(FakeLogs(lines), metrics.ENV_SOURCES["prod"], 24, "ALL")
    assert out["scanned"] == 3
    assert [(b["ball"], b["lines"], b["warnings"]) for b in out["balls"]] == [("AA:BB:CC:DD:EE:01", 2, 1)]
    only_warnings = metrics.traffic(FakeLogs(lines), metrics.ENV_SOURCES["prod"], 24, "WARNING")
    assert [l["level"] for l in only_warnings["lines"]] == ["WARNING"]


def test_hours_are_clamped_and_period_grows_with_the_window():
    assert metrics._period(1) == 300 and metrics._period(24) == 3600 and metrics._period(168) == 86400
    out = metrics.collect("stage", 99999, cloudwatch=FakeCloudWatch([]), logs=FakeLogs([]))
    assert out["hours"] == metrics.MAX_HOURS
