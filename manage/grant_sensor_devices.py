r"""One-off: let the manage tool's read-only role read sensor_devices on the given cluster (needs the ADMIN connection).

    tools\manage\.venv\Scripts\python.exe tools\manage\grant_sensor_devices.py prod

Needed once per cluster after migration 003; without it the Capacity column is blank. Read-only grant, safe to repeat.
"""
import sys
from pathlib import Path

# A file path as argv[0] puts this folder on sys.path, so it works from any working directory (no -c quoting).
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pwmanage import db  # noqa: E402
from pwmanage.config import ROLE, env_for  # noqa: E402

env = sys.argv[1] if len(sys.argv) > 1 else sys.exit("usage: grant_sensor_devices.py stage|prod")
conn = db.connect(env_for(env), admin=True)
conn.cursor().execute(f"GRANT SELECT ON sensor_devices TO {ROLE}")
conn.commit()
print(f"granted SELECT on sensor_devices to {ROLE} on {env}")
