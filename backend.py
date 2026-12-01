import hashlib
import hmac
import json
import os
import re
import secrets
import signal
import sqlite3
import sys
import time
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PYTHON_BACKEND_PORT", "5001"))
DB_PATH = Path(os.environ.get("NOTES_DB_PATH", str(Path(__file__).resolve().parent / "data" / "notes.db")))
MAX_BODY_BYTES = 1_048_576  # 1 MB
SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
ALLOWED_CATEGORIES = ("Personal", "Work", "Ideas", "Reading")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TAG_SANITIZE_RE = re.compile(r"[^a-z0-9\-_ ]+")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with get_connection() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'Personal',
                pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS tags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE (user_id, name)
            );

            CREATE TABLE IF NOT EXISTS note_tags (
                note_id INTEGER NOT NULL,
                tag_id INTEGER NOT NULL,
                PRIMARY KEY (note_id, tag_id),
                FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE,
                FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
            CREATE INDEX IF NOT EXISTS idx_notes_user_updated ON notes(user_id, pinned DESC, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_tags_user_name ON tags(user_id, name);
            """
        )
        conn.commit()


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${derived.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        scheme, salt_hex, expected_hex = stored_hash.split("$", 2)
        if scheme != "scrypt":
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(expected_hex)
        derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
        return hmac.compare_digest(derived, expected)
    except (ValueError, TypeError):
        return False


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def normalize_tags(raw_tags: object) -> list[str]:
    if raw_tags is None:
        return []
    if not isinstance(raw_tags, list):
        raise ValueError("Tags must be a list of strings.")
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_tags:
        if not isinstance(item, str):
            raise ValueError("Each tag must be a string.")
        text = item.strip().lstrip("#").lower()
        text = TAG_SANITIZE_RE.sub("", text).strip()
        text = re.sub(r"\s+", "-", text)
        if not text:
            continue
        if len(text) > 32:
            text = text[:32]
        if text not in seen:
            seen.add(text)
            cleaned.append(text)
        if len(cleaned) >= 10:
            break
    return cleaned


def sync_note_tags(conn: sqlite3.Connection, user_id: int, note_id: int, tag_names: list[str]) -> None:
    conn.execute("DELETE FROM note_tags WHERE note_id = ?", (note_id,))
    for tag_name in tag_names:
        conn.execute(
            "INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)",
            (user_id, tag_name),
        )
        row = conn.execute(
            "SELECT id FROM tags WHERE user_id = ? AND name = ?",
            (user_id, tag_name),
        ).fetchone()
        if row is not None:
            conn.execute(
                "INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)",
                (note_id, row["id"]),
            )
    conn.execute(
        """
        DELETE FROM tags
        WHERE user_id = ?
          AND id NOT IN (SELECT DISTINCT tag_id FROM note_tags)
        """,
        (user_id,),
    )


def fetch_note_by_id(conn: sqlite3.Connection, user_id: int, note_id: int) -> dict | None:
    row = conn.execute(
        """
        SELECT id, user_id, title, content, category, pinned, created_at, updated_at
        FROM notes
        WHERE id = ? AND user_id = ?
        """,
        (note_id, user_id),
    ).fetchone()
    if row is None:
        return None
    tag_rows = conn.execute(
        """
        SELECT t.name
        FROM tags t
        INNER JOIN note_tags nt ON nt.tag_id = t.id
        WHERE nt.note_id = ?
        ORDER BY t.name ASC
        """,
        (note_id,),
    ).fetchall()
    return {
        "id": row["id"],
        "title": row["title"],
        "content": row["content"],
        "category": row["category"],
        "pinned": bool(row["pinned"]),
        "tags": [t["name"] for t in tag_rows],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def fetch_notes_for_user(
    conn: sqlite3.Connection,
    user_id: int,
    query: str = "",
    category: str = "",
) -> list[dict]:
    sql = """
        SELECT DISTINCT n.id, n.title, n.content, n.category, n.pinned, n.created_at, n.updated_at
        FROM notes n
        LEFT JOIN note_tags nt ON nt.note_id = n.id
        LEFT JOIN tags t ON t.id = nt.tag_id
        WHERE n.user_id = ?
    """
    params: list[object] = [user_id]

    if category and category != "All":
        sql += " AND n.category = ?"
        params.append(category)

    if query:
        like_pattern = f"%{query.lower()}%"
        sql += " AND (LOWER(n.title) LIKE ? OR LOWER(COALESCE(t.name, '')) LIKE ?)"
        params.extend([like_pattern, like_pattern])

    sql += " ORDER BY n.pinned DESC, n.updated_at DESC, n.id DESC"
    rows = conn.execute(sql, tuple(params)).fetchall()

    note_ids = [row["id"] for row in rows]
    tags_by_note: dict[int, list[str]] = {nid: [] for nid in note_ids}
    if note_ids:
        placeholders = ",".join("?" for _ in note_ids)
        tag_rows = conn.execute(
            f"""
            SELECT nt.note_id, t.name
            FROM note_tags nt
            INNER JOIN tags t ON t.id = nt.tag_id
            WHERE nt.note_id IN ({placeholders})
            ORDER BY t.name ASC
            """,
            tuple(note_ids),
        ).fetchall()
        for tr in tag_rows:
            tags_by_note[tr["note_id"]].append(tr["name"])

    return [
        {
            "id": row["id"],
            "title": row["title"],
            "content": row["content"],
            "category": row["category"],
            "pinned": bool(row["pinned"]),
            "tags": tags_by_note.get(row["id"], []),
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }
        for row in rows
    ]


class NotesRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def send_json(self, status: int, payload: dict) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(encoded)

    def read_json_body(self) -> dict:
        content_length_raw = self.headers.get("Content-Length")
        if content_length_raw is None:
            return {}
        try:
            content_length = int(content_length_raw)
        except ValueError:
            raise ValueError("Invalid Content-Length header.")
        if content_length < 0:
            raise ValueError("Invalid Content-Length value.")
        if content_length > MAX_BODY_BYTES:
            raise OverflowError("Request body exceeds 1 MB limit.")
        if content_length == 0:
            return {}
        raw = self.rfile.read(content_length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("Request body must be valid JSON.")
        if not isinstance(parsed, dict):
            raise ValueError("JSON payload must be an object.")
        return parsed

    def authenticate_request(self) -> tuple[dict, str] | None:
        auth_header = self.headers.get("Authorization", "")
        if not auth_header.startswith("Bearer "):
            return None
        token = auth_header[7:].strip()
        if not token:
            return None
        token_digest = hash_token(token)
        now_ts = int(time.time())
        with get_connection() as conn:
            conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now_ts,))
            row = conn.execute(
                """
                SELECT u.id, u.name, u.email, u.created_at
                FROM sessions s
                INNER JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.expires_at > ?
                """,
                (token_digest, now_ts),
            ).fetchone()
            conn.commit()
        if row is None:
            return None
        user = {
            "id": row["id"],
            "name": row["name"],
            "email": row["email"],
            "createdAt": row["created_at"],
        }
        return user, token_digest

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        try:
            if path == "/api/health":
                self.send_json(HTTPStatus.OK, {"ok": True, "engine": "python-sqlite"})
                return

            if path == "/api/auth/status":
                with get_connection() as conn:
                    count_row = conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()
                    has_users = bool(count_row and count_row["cnt"] > 0)
                self.send_json(HTTPStatus.OK, {"hasUsers": has_users})
                return

            if path == "/api/auth/me":
                auth = self.authenticate_request()
                if auth is None:
                    self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Authentication required."})
                    return
                user, _ = auth
                self.send_json(HTTPStatus.OK, {"user": user})
                return

            if path == "/api/notes":
                auth = self.authenticate_request()
                if auth is None:
                    self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Authentication required."})
                    return
                user, _ = auth
                query = (qs.get("q", [""])[0] or "").strip()
                category = (qs.get("category", [""])[0] or "").strip()
                if category and category != "All" and category not in ALLOWED_CATEGORIES:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid category filter."})
                    return
                with get_connection() as conn:
                    notes = fetch_notes_for_user(conn, user["id"], query=query, category=category)
                self.send_json(HTTPStatus.OK, {"notes": notes})
                return

            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
        except Exception:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Unexpected server error."})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            body = self.read_json_body()
        except OverflowError as exc:
            self.send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": str(exc)})
            return
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        try:
            if path == "/api/auth/register":
                name = body.get("name")
                email = body.get("email")
                password = body.get("password")
                if not isinstance(name, str) or not (1 <= len(name.strip()) <= 80):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Full name must be 1 to 80 characters."})
                    return
                if not isinstance(email, str) or not EMAIL_RE.match(email.strip().lower()) or len(email.strip()) > 160:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter a valid email address."})
                    return
                if not isinstance(password, str) or len(password) < 8 or len(password) > 128:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Password must be 8 to 128 characters."})
                    return

                clean_name = name.strip()
                clean_email = email.strip().lower()
                pw_hash = hash_password(password)
                now_iso = utc_now_iso()
                raw_token = secrets.token_urlsafe(32)
                token_digest = hash_token(raw_token)
                expires_at = int(time.time()) + SESSION_TTL_SECONDS

                with get_connection() as conn:
                    existing = conn.execute("SELECT id FROM users WHERE email = ?", (clean_email,)).fetchone()
                    if existing is not None:
                        self.send_json(HTTPStatus.CONFLICT, {"error": "An account with this email already exists."})
                        return
                    cur = conn.execute(
                        "INSERT INTO users (name, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
                        (clean_name, clean_email, pw_hash, now_iso),
                    )
                    user_id = cur.lastrowid
                    conn.execute(
                        "INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
                        (user_id, token_digest, expires_at, now_iso),
                    )
                    conn.commit()

                self.send_json(
                    HTTPStatus.CREATED,
                    {
                        "token": raw_token,
                        "user": {
                            "id": user_id,
                            "name": clean_name,
                            "email": clean_email,
                            "createdAt": now_iso,
                        },
                    },
                )
                return

            if path == "/api/auth/login":
                email = body.get("email")
                password = body.get("password")
                if not isinstance(email, str) or not isinstance(password, str) or not email.strip() or not password:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Email and password are required."})
                    return
                clean_email = email.strip().lower()
                with get_connection() as conn:
                    user_row = conn.execute(
                        "SELECT id, name, email, password_hash, created_at FROM users WHERE email = ?",
                        (clean_email,),
                    ).fetchone()
                    if user_row is None or not verify_password(password, user_row["password_hash"]):
                        self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid email or password."})
                        return
                    raw_token = secrets.token_urlsafe(32)
                    token_digest = hash_token(raw_token)
                    expires_at = int(time.time()) + SESSION_TTL_SECONDS
                    now_iso = utc_now_iso()
                    conn.execute(
                        "INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
                        (user_row["id"], token_digest, expires_at, now_iso),
                    )
                    conn.commit()

                self.send_json(
                    HTTPStatus.OK,
                    {
                        "token": raw_token,
                        "user": {
                            "id": user_row["id"],
                            "name": user_row["name"],
                            "email": user_row["email"],
                            "createdAt": user_row["created_at"],
                        },
                    },
                )
                return

            if path == "/api/auth/logout":
                auth = self.authenticate_request()
                if auth is not None:
                    _, token_digest = auth
                    with get_connection() as conn:
                        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest,))
                        conn.commit()
                self.send_json(HTTPStatus.OK, {"ok": True})
                return

            if path == "/api/notes":
                auth = self.authenticate_request()
                if auth is None:
                    self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Authentication required."})
                    return
                user, _ = auth

                title = body.get("title")
                content = body.get("content")
                category = body.get("category", "Personal")
                pinned = body.get("pinned", False)
                raw_tags = body.get("tags", [])

                if not isinstance(title, str) or not (1 <= len(title.strip()) <= 160):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Title must be 1 to 160 characters."})
                    return
                if not isinstance(content, str) or not (1 <= len(content.strip()) <= 20000):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Note content must be 1 to 20,000 characters."})
                    return
                if not isinstance(category, str) or category not in ALLOWED_CATEGORIES:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Category must be Personal, Work, Ideas, or Reading."})
                    return
                if not isinstance(pinned, bool):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Pinned must be a boolean."})
                    return
                try:
                    clean_tags = normalize_tags(raw_tags)
                except ValueError as exc:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                    return

                now_iso = utc_now_iso()
                with get_connection() as conn:
                    cur = conn.execute(
                        """
                        INSERT INTO notes (user_id, title, content, category, pinned, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (user["id"], title.strip(), content.strip(), category, 1 if pinned else 0, now_iso, now_iso),
                    )
                    note_id = cur.lastrowid
                    sync_note_tags(conn, user["id"], note_id, clean_tags)
                    conn.commit()
                    created = fetch_note_by_id(conn, user["id"], note_id)

                self.send_json(HTTPStatus.CREATED, {"note": created})
                return

            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
        except Exception:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Unexpected server error."})

    def do_PUT(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if not path.startswith("/api/notes/"):
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
            return

        note_id_str = path[len("/api/notes/"):].strip("/")
        if not note_id_str.isdigit():
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid note ID."})
            return
        note_id = int(note_id_str)

        auth = self.authenticate_request()
        if auth is None:
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Authentication required."})
            return
        user, _ = auth

        try:
            body = self.read_json_body()
        except OverflowError as exc:
            self.send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": str(exc)})
            return
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        try:
            with get_connection() as conn:
                existing = fetch_note_by_id(conn, user["id"], note_id)
                if existing is None:
                    self.send_json(HTTPStatus.NOT_FOUND, {"error": "Note not found."})
                    return

                title = body.get("title", existing["title"])
                content = body.get("content", existing["content"])
                category = body.get("category", existing["category"])
                pinned = body.get("pinned", existing["pinned"])
                raw_tags = body.get("tags", existing["tags"])

                if not isinstance(title, str) or not (1 <= len(title.strip()) <= 160):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Title must be 1 to 160 characters."})
                    return
                if not isinstance(content, str) or not (1 <= len(content.strip()) <= 20000):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Note content must be 1 to 20,000 characters."})
                    return
                if not isinstance(category, str) or category not in ALLOWED_CATEGORIES:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Category must be Personal, Work, Ideas, or Reading."})
                    return
                if not isinstance(pinned, bool):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Pinned must be a boolean."})
                    return
                try:
                    clean_tags = normalize_tags(raw_tags)
                except ValueError as exc:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                    return

                now_iso = utc_now_iso()
                conn.execute(
                    """
                    UPDATE notes
                    SET title = ?, content = ?, category = ?, pinned = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (title.strip(), content.strip(), category, 1 if pinned else 0, now_iso, note_id, user["id"]),
                )
                sync_note_tags(conn, user["id"], note_id, clean_tags)
                conn.commit()
                updated = fetch_note_by_id(conn, user["id"], note_id)

            self.send_json(HTTPStatus.OK, {"note": updated})
        except Exception:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Unexpected server error."})

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if not path.startswith("/api/notes/"):
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
            return

        note_id_str = path[len("/api/notes/"):].strip("/")
        if not note_id_str.isdigit():
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid note ID."})
            return
        note_id = int(note_id_str)

        auth = self.authenticate_request()
        if auth is None:
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Authentication required."})
            return
        user, _ = auth

        try:
            with get_connection() as conn:
                cur = conn.execute(
                    "DELETE FROM notes WHERE id = ? AND user_id = ?",
                    (note_id, user["id"]),
                )
                conn.execute(
                    """
                    DELETE FROM tags
                    WHERE user_id = ?
                      AND id NOT IN (SELECT DISTINCT tag_id FROM note_tags)
                    """,
                    (user["id"],),
                )
                conn.commit()
            if cur.rowcount == 0:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Note not found."})
                return
            self.send_json(HTTPStatus.OK, {"deleted": True, "id": note_id})
        except Exception:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Unexpected server error."})


def main() -> None:
    init_db()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), NotesRequestHandler)

    def handle_shutdown(signum: int, _frame: object) -> None:
        server.shutdown()
        server.server_close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, handle_shutdown)
    signal.signal(signal.SIGINT, handle_shutdown)

    print(f"Python notes backend listening on http://127.0.0.1:{PORT} (db: {DB_PATH})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
