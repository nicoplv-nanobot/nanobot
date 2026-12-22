from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import sqlite3
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from loguru import logger

MAX_TITLE_CHARS = 60
MAX_BODY_CHARS = 120
MAX_BODY_LINES = 2
WATCH_TTL_SECONDS = 6 * 60 * 60
MAX_SEND_ATTEMPTS = 2

# VAPID contact URI: override with NANOBOT_WEBPUSH_CONTACT before enabling.
DEFAULT_VAPID_CONTACT = "mailto:nanobot@localhost"

Sender = Callable[[dict[str, Any], str, str, dict[str, str]], int]


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def preview_excerpt(raw: str | None, *, max_chars: int = MAX_BODY_CHARS, max_lines: int = MAX_BODY_LINES) -> str | None:
    """Plain-text preview matching webui/src/lib/notification-excerpt.ts limits."""
    if not raw:
        return None
    text = re.sub(r"```[\s\S]*?```", " ", raw)
    text = re.sub(r"<(think(?:ing)?|thought)(?:\s[^>]*)?>[\s\S]*?</\1>", "", text, flags=re.IGNORECASE)
    lines: list[str] = []
    for line in text.splitlines():
        line = re.sub(r"^(?:>\s*)+", "", line.strip())
        line = re.sub(r"^(?:#{1,6}|[-+*]|\d+[.)])\s+", "", line)
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            lines.append(line)
    if not lines:
        return None
    joined = " ".join(lines[:max_lines])
    chars = list(joined)
    if len(chars) > max_chars or len(lines) > max_lines:
        return "".join(chars[: max_chars - 1]).rstrip() + "…"
    return joined


@dataclass(frozen=True)
class Subscription:
    endpoint: str
    keys: dict[str, str]
    device_id: str
    locale: str
    previews: bool
    enabled: bool


@dataclass(frozen=True)
class Watch:
    chat_id: str
    turn_id: str | None
    title: str | None
    summary: str | None
    expires_at: float


def _default_sender(subscription_info: dict[str, Any], payload: str, private_key_pem: str, claims: dict[str, str]) -> int:
    from pywebpush import Vapid01, WebPushException, webpush  # type: ignore[import-not-found]

    vapid = Vapid01.from_pem(private_key_pem.encode())
    vapid.subject = claims["sub"]
    try:
        response = webpush(
            subscription_info=subscription_info,
            data=payload,
            vapid_private_key=vapid,
            vapid_claims=claims,
            ttl=60,
            timeout=10,
            headers={"Urgency": "high"},
        )
    except WebPushException as exc:
        status = getattr(exc, "response", None)
        return int(getattr(status, "status_code", 0) or 0)
    return int(getattr(response, "status_code", 200))


class WebPushService:
    """Gateway-owned Web Push sender: VAPID keys, subscriptions, one-shot watches.

    State lives under ``<state_dir>/webpush.db`` (and ``vapid.json``), i.e.
    ``~/.nanobot/webui/`` for the gateway — outside the workspace and Git.
    Sending is best-effort and never blocks or retries the chat turn.
    """

    _instances: dict[str, WebPushService] = {}
    _instances_lock = threading.Lock()

    @classmethod
    def instance(cls, state_dir: Path | None = None) -> WebPushService:
        """Shared instance for the gateway and the notify_user tool."""
        if state_dir is None:
            from nanobot.config.loader import get_config_path
            state_dir = get_config_path().parent / "webui"
        key = str(Path(state_dir))
        with cls._instances_lock:
            if key not in cls._instances:
                cls._instances[key] = cls(state_dir)
            return cls._instances[key]

    def __init__(
        self,
        state_dir: Path,
        *,
        sender: Sender | None = None,
        vapid_contact: str | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._state_dir = Path(state_dir)
        self._db_path = self._state_dir / "webpush.db"
        self._keys_path = self._state_dir / "vapid.json"
        self._sender: Sender = sender or _default_sender
        self._contact = vapid_contact or os.environ.get("NANOBOT_WEBPUSH_CONTACT") or DEFAULT_VAPID_CONTACT
        self._clock = clock
        self._lock = threading.Lock()
        self._queue: asyncio.Queue[tuple[Subscription, str]] | None = None
        self._worker: asyncio.Task[None] | None = None
        self._private_pem, self._public_key = self._load_or_create_keys()
        self._state_dir.mkdir(parents=True, exist_ok=True)
        self._init_db()

    # -- keys ------------------------------------------------------------
    @staticmethod
    def _public_key_b64(public_key: Any) -> str:
        # Uncompressed P-256 point: 0x04 prefix + X + Y (65 bytes). Without
        # the prefix, PushManager.subscribe() rejects the key as invalid.
        numbers = public_key.public_numbers()
        return _b64url(b"\x04" + numbers.x.to_bytes(32, "big") + numbers.y.to_bytes(32, "big"))

    def _load_or_create_keys(self) -> tuple[str, str]:
        if self._keys_path.exists():
            data = json.loads(self._keys_path.read_text())
            pem = str(data["private_pem"])
            # Derive the public key from the private key rather than trusting
            # the stored value (older files lack the 0x04 prefix).
            from cryptography.hazmat.primitives import serialization

            key = serialization.load_pem_private_key(pem.encode(), password=None)
            return pem, self._public_key_b64(key.public_key())
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec

        key = ec.generate_private_key(ec.SECP256R1())
        pem = key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode()
        public = self._public_key_b64(key.public_key())
        self._state_dir.mkdir(parents=True, exist_ok=True)
        self._keys_path.write_text(json.dumps({"private_pem": pem, "public_key": public}))
        os.chmod(self._keys_path, 0o600)
        return pem, public

    @property
    def public_key(self) -> str:
        return self._public_key

    # -- storage ---------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path, timeout=5)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS subscriptions (
                    endpoint TEXT PRIMARY KEY,
                    keys_json TEXT NOT NULL,
                    device_id TEXT NOT NULL,
                    locale TEXT NOT NULL DEFAULT 'en',
                    previews INTEGER NOT NULL DEFAULT 1,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS watches (
                    chat_id TEXT PRIMARY KEY,
                    turn_id TEXT,
                    title TEXT,
                    summary TEXT,
                    expires_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sent_milestones (
                    chat_id TEXT NOT NULL,
                    milestone_id TEXT NOT NULL,
                    PRIMARY KEY (chat_id, milestone_id)
                );
                """
            )

    # -- subscriptions ---------------------------------------------------
    def subscribe(self, *, endpoint: str, keys: Mapping[str, str], device_id: str,
                  locale: str = "en", previews: bool = True) -> None:
        if not endpoint.startswith("https://") or "p256dh" not in keys or "auth" not in keys:
            raise ValueError("invalid push subscription")
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO subscriptions (endpoint, keys_json, device_id, locale, previews, enabled, updated_at)"
                " VALUES (?, ?, ?, ?, ?, 1, ?)"
                " ON CONFLICT(endpoint) DO UPDATE SET keys_json=excluded.keys_json,"
                " device_id=excluded.device_id, locale=excluded.locale,"
                " previews=excluded.previews, enabled=1, updated_at=excluded.updated_at",
                (endpoint, json.dumps(dict(keys)), device_id[:128], locale[:16], int(previews), self._clock()),
            )

    def unsubscribe(self, endpoint: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM subscriptions WHERE endpoint=?", (endpoint,))

    def set_enabled(self, endpoint: str, enabled: bool) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("UPDATE subscriptions SET enabled=?, updated_at=? WHERE endpoint=?",
                               (int(enabled), self._clock(), endpoint))
            return cur.rowcount > 0

    def set_previews(self, endpoint: str, previews: bool) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("UPDATE subscriptions SET previews=?, updated_at=? WHERE endpoint=?",
                               (int(previews), self._clock(), endpoint))
            return cur.rowcount > 0

    def _subscriptions(self) -> list[Subscription]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM subscriptions WHERE enabled=1").fetchall()
        return [
            Subscription(
                endpoint=row["endpoint"], keys=json.loads(row["keys_json"]),
                device_id=row["device_id"], locale=row["locale"],
                previews=bool(row["previews"]), enabled=bool(row["enabled"]),
            )
            for row in rows
        ]

    def has_enabled_subscriptions(self) -> bool:
        return bool(self._subscriptions())

    def status(self) -> dict[str, Any]:
        subs = self._subscriptions()
        return {"enabled": True, "public_key": self._public_key, "device_count": len(subs)}

    # -- watches ---------------------------------------------------------
    def arm_watch(self, chat_id: str, *, turn_id: str | None = None,
                  title: str | None = None, summary: str | None = None) -> bool:
        """Arm (or upsert) the one-shot watch for this chat. False if no device can receive."""
        if not self.has_enabled_subscriptions():
            return False
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO watches (chat_id, turn_id, title, summary, expires_at) VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT(chat_id) DO UPDATE SET turn_id=excluded.turn_id,"
                " title=excluded.title, summary=excluded.summary, expires_at=excluded.expires_at",
                (chat_id, turn_id, preview_excerpt(title, max_chars=MAX_TITLE_CHARS, max_lines=1),
                 preview_excerpt(summary), self._clock() + WATCH_TTL_SECONDS),
            )
        return True

    def cancel_watch(self, chat_id: str) -> bool:
        with self._lock, self._connect() as conn:
            return conn.execute("DELETE FROM watches WHERE chat_id=?", (chat_id,)).rowcount > 0

    def has_watch(self, chat_id: str) -> bool:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT 1 FROM watches WHERE chat_id=? AND expires_at>?", (chat_id, self._clock())).fetchone()
            return row is not None

    def _take_watch(self, chat_id: str, turn_id: str | None) -> Watch | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM watches WHERE chat_id=?", (chat_id,)).fetchone()
            if row is None or row["expires_at"] <= self._clock():
                if row is not None:
                    conn.execute("DELETE FROM watches WHERE chat_id=?", (chat_id,))
                return None
            if row["turn_id"] and turn_id and row["turn_id"] != turn_id:
                return None  # watch belongs to a different (still running) task
            conn.execute("DELETE FROM watches WHERE chat_id=?", (chat_id,))
            return Watch(chat_id=row["chat_id"], turn_id=row["turn_id"], title=row["title"],
                         summary=row["summary"], expires_at=row["expires_at"])

    # -- delivery --------------------------------------------------------
    def start(self) -> None:
        if self._worker is None:
            self._queue = asyncio.Queue(maxsize=64)
            self._worker = asyncio.create_task(self._drain())

    async def stop(self) -> None:
        if self._worker is not None:
            self._worker.cancel()
            try:
                await self._worker
            except asyncio.CancelledError:
                pass
            self._worker = None

    async def _drain(self) -> None:
        assert self._queue is not None
        while True:
            sub, payload = await self._queue.get()
            try:
                await self._send_one(sub, payload)
            finally:
                self._queue.task_done()

    async def _send_one(self, sub: Subscription, payload: str) -> None:
        info = {"endpoint": sub.endpoint, "keys": sub.keys}
        claims = {"sub": self._contact, "exp": int(self._clock()) + 3600}
        for attempt in range(MAX_SEND_ATTEMPTS):
            try:
                status = await asyncio.to_thread(self._sender, info, payload, self._private_pem, claims)
            except Exception:
                logger.exception("webpush send failed for device {}", sub.device_id)
                status = 0
            if status in (404, 410):
                self.unsubscribe(sub.endpoint)
                return
            if 200 <= status < 300:
                return
            if attempt + 1 < MAX_SEND_ATTEMPTS:
                await asyncio.sleep(0.5 * (attempt + 1))
        logger.warning("webpush send exhausted for device {} (last status {})", sub.device_id, status)

    def _enqueue(self, payload: dict[str, Any]) -> None:
        if self._queue is None:
            return
        for sub in self._subscriptions():
            body = payload["body"] if sub.previews else payload.get("generic_body", "nanobot")
            item = {"title": payload["title"], "body": body, "url": payload["url"],
                    "key": payload["key"], "tag": payload["key"]}
            try:
                self._queue.put_nowait((sub, json.dumps(item, ensure_ascii=False)))
            except asyncio.QueueFull:
                logger.warning("webpush queue full; dropping notice for device {}", sub.device_id)

    # -- public entry points ---------------------------------------------
    async def on_turn_end(self, chat_id: str, *, turn_id: str | None = None,
                          outcome: str = "completed", answer_text: str | None = None,
                          title: str | None = None, summary: str | None = None) -> bool:
        """Consume a watch for this chat, if any. Returns True when a push was queued."""
        watch = self._take_watch(chat_id, turn_id)
        if watch is None:
            return False
        if outcome == "cancelled":
            return False
        failed = outcome != "completed"
        body = preview_excerpt(summary or watch.summary or answer_text)
        generic = "Task failed" if failed else "Task needs your input" if body and "?" in body else "Task completed"
        self._enqueue({
            "title": preview_excerpt(title or watch.title, max_chars=MAX_TITLE_CHARS, max_lines=1) or "nanobot",
            "body": body or generic,
            "generic_body": generic,
            "url": f"/#/chat/{chat_id}",
            "key": f"webpush:{chat_id}:{turn_id or 'watch'}",
        })
        return True

    async def notify_now(self, chat_id: str, *, title: str, body: str,
                         milestone_id: str | None = None) -> bool:
        """Immediate alert for a condition already reached. Deduped by milestone_id."""
        if milestone_id:
            with self._lock, self._connect() as conn:
                if conn.execute("SELECT 1 FROM sent_milestones WHERE chat_id=? AND milestone_id=?",
                                (chat_id, milestone_id)).fetchone():
                    return False
                conn.execute("INSERT INTO sent_milestones (chat_id, milestone_id) VALUES (?, ?)",
                             (chat_id, milestone_id))
        self._enqueue({
            "title": preview_excerpt(title, max_chars=MAX_TITLE_CHARS, max_lines=1) or "nanobot",
            "body": preview_excerpt(body) or title,
            "generic_body": title,
            "url": f"/#/chat/{chat_id}",
            "key": f"webpush:{chat_id}:{milestone_id or 'now'}",
        })
        return True

    async def send_test(self, endpoint: str) -> bool:
        subs = [s for s in self._subscriptions() if s.endpoint == endpoint]
        if not subs:
            return False
        self._enqueue({"title": "nanobot", "body": "Test notification.",
                       "generic_body": "Test notification.", "url": "/#/settings?section=notifications", "key": "webpush:test"})
        return True
