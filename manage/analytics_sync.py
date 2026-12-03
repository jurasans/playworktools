"""Copy the Firebase analytics export (BigQuery sandbox) into the local SQLite archive that keeps history past BigQuery's expiry (WI-5).

Run by hand or by the daily task: python analytics_sync.py. Needs `gcloud auth application-default login` once.
"""
import json
import sys

from pwmanage import analytics_db
from pwmanage.search import UserError


def main():
    try:
        print(json.dumps({"ok": True, **analytics_db.sync()}))
    except UserError as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
