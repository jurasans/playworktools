r"""One-off: remove the MOCK-DELETE-ME-* rows from sensor_devices (needs the ADMIN connection).

    tools\manage\.venv\Scripts\python.exe tools\manage\delete_mock_devices.py prod

Only rows whose device_id starts with MOCK-DELETE-ME- are touched; it prints them first and deletes nothing else.
"""
import sys
from pathlib import Path

# A file path as argv[0] puts this folder on sys.path, so it works from any working directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pwmanage import db  # noqa: E402
from pwmanage.config import env_for  # noqa: E402

env = sys.argv[1] if len(sys.argv) > 1 else sys.exit("usage: delete_mock_devices.py stage|prod")
conn = db.connect(env_for(env), admin=True)
cur = conn.cursor()
cur.execute("SELECT sensor_id, device_id, user_count FROM sensor_devices WHERE device_id LIKE 'MOCK-DELETE-ME-%'")
rows = cur.fetchall()
for row in rows:
    print("will delete:", row)
cur.execute("DELETE FROM sensor_devices WHERE device_id LIKE 'MOCK-DELETE-ME-%'")
conn.commit()
print(f"deleted {len(rows)} row(s) on {env}")
