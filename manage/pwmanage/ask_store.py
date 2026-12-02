"""Ask chat sessions: one JSON file each under state/ask/<env>/, written here and never sent anywhere."""
import json
import os
import re
import time
import uuid
from pathlib import Path

from .search import UserError

STATE_DIR = Path(os.environ.get("MANAGE_STATE_DIR") or Path(__file__).resolve().parents[1] / "state")
MAX_SESSIONS = 200
MAX_TURNS = 50
TITLE_MAX = 60
ID = re.compile(r"^[0-9a-f]{32}$")
ENV_NAMES = ("stage", "prod")


class Store:
    def __init__(self, root=None):
        self.root = Path(root) if root else STATE_DIR / "ask"

    def _dir(self, env):
        if env not in ENV_NAMES:
            raise UserError("unknown environment")
        return self.root / env

    def _path(self, env, sid):
        # The id becomes a file name: only 32 hex characters pass, so no path can leave the folder.
        if not isinstance(sid, str) or not ID.match(sid):
            raise UserError("bad session id")
        return self._dir(env) / f"{sid}.json"

    def _write(self, env, session):
        path = self._path(env, session["id"])
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(session, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
        os.replace(tmp, path)  # a crash mid-write never leaves half a session

    def load(self, env, sid) -> dict:
        path = self._path(env, sid)
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise UserError("that chat does not exist")
        except ValueError:
            raise UserError("that chat file is damaged")

    def save(self, env, session):
        session["updated"] = time.time()
        self._write(env, session)

    def _all(self, env):
        folder = self._dir(env)
        found = []
        for path in folder.glob("*.json") if folder.is_dir() else []:
            try:
                found.append(json.loads(path.read_text(encoding="utf-8")))
            except ValueError:
                continue
        return found

    def create(self, env, question, actor) -> dict:
        existing = self._all(env)
        if len(existing) >= MAX_SESSIONS:
            archived = sorted((s for s in existing if s.get("archived")), key=lambda s: s.get("updated", 0))
            if not archived:
                raise UserError(f"this environment already has {MAX_SESSIONS} chats: archive or delete one first")
            self.delete(env, archived[0]["id"])
        title = " ".join(question.split())[:TITLE_MAX]
        now = time.time()
        session = {"id": uuid.uuid4().hex, "env": env, "title": title, "created": now, "updated": now,
                   "archived": False, "actor": actor, "turns": []}
        self._write(env, session)
        return session

    def add_turn(self, env, session, turn) -> dict:
        if len(session["turns"]) >= MAX_TURNS:
            raise UserError(f"this chat has {MAX_TURNS} questions already: start a new chat")
        turn["id"] = uuid.uuid4().hex
        turn["asked"] = time.time()
        session["turns"].append(turn)
        self.save(env, session)
        return turn

    def summaries(self, env, search="", archived=False):
        needle = (search or "").strip().lower()
        out = []
        for s in self._all(env):
            if bool(s.get("archived")) != bool(archived):
                continue
            questions = [t.get("question", "") for t in s.get("turns", [])]
            if needle and needle not in " ".join([s.get("title", ""), *questions]).lower():
                continue
            out.append({"id": s["id"], "title": s.get("title", ""), "first_question": questions[0] if questions else "",
                        "turns": len(questions), "updated": s.get("updated", 0), "archived": bool(s.get("archived"))})
        return sorted(out, key=lambda s: s["updated"], reverse=True)

    def rename(self, env, sid, title):
        title = " ".join(str(title or "").split())[:TITLE_MAX]
        if not title:
            raise UserError("the title cannot be empty")
        session = self.load(env, sid)
        session["title"] = title
        self.save(env, session)

    def set_archived(self, env, sid, value):
        session = self.load(env, sid)
        session["archived"] = bool(value)
        self.save(env, session)

    def delete(self, env, sid):
        path = self._path(env, sid)
        if not path.is_file():
            raise UserError("that chat does not exist")
        path.unlink()
