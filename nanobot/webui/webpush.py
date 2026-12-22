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
from urllib.parse import quote, urlsplit

from loguru import logger

from nanobot.webui.session_identity import webui_session_key

MAX_TITLE_CHARS = 60
MAX_BODY_CHARS = 120
MAX_BODY_LINES = 2
WATCH_TTL_SECONDS = 6 * 60 * 60
MAX_SEND_ATTEMPTS = 2
# This rollout supports Chrome on Android and desktop (Firebase Cloud Messaging).
FCM_HOST = "fcm.googleapis.com"

# VAPID contact URI: override with NANOBOT_WEBPUSH_CONTACT before enabling.
DEFAULT_VAPID_CONTACT = "mailto:nanobot@localhost"

Sender = Callable[[dict[str, Any], str, str, dict[str, str | int]], int]


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _valid_endpoint(endpoint: str) -> bool:
    if len(endpoint) > 2048 or any(ord(char) <= 32 or ord(char) >= 127 for char in endpoint):
        return False
    try:
        url = urlsplit(endpoint)
        return (url.scheme == "https" and url.netloc == FCM_HOST and not url.query and not url.fragment
                and re.fullmatch(r"/fcm/send/[A-Za-z0-9_:.-]+", url.path) is not None)
    except ValueError:
        return False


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


@dataclass(frozen=True)
class PendingPush:
    subscription: Subscription
    payload: str
    result: asyncio.Future[int] | None = None


def _default_sender(subscription_info: dict[str, Any], payload: str, private_key_pem: str,
                    claims: dict[str, str | int]) -> int:
    import requests
    from pywebpush import Vapid01, WebPushException, webpush  # type: ignore[import-not-found]

    if not _valid_endpoint(subscription_info["endpoint"]):
        return 400  # Also enforce for registrations saved by older builds.
    vapid = Vapid01.from_pem(private_key_pem.encode())
    vapid.subject = str(claims["sub"])
    try:
        with requests.Session() as session:
            session.max_redirects = 0
            response = webpush(
                subscription_info=subscription_info,
                data=payload,
                vapid_private_key=vapid,
                vapid_claims=claims,
                ttl=60,
                timeout=10,
                headers={"Urgency": "high"},
                requests_session=session,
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
        self._queue: asyncio.Queue[PendingPush] | None = None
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
        if not _valid_endpoint(endpoint) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", device_id):
            raise ValueError("invalid or unsupported push subscription")
        for name, length in (("p256dh", 65), ("auth", 16)):
            value = keys.get(name)
            if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{%d}={0,2}" % ((length * 8 + 5) // 6), value):
                raise ValueError("invalid push subscription keys")
            decoded = base64.urlsafe_b64decode(value.rstrip("=") + "==")
            if name == "p256dh" and not decoded.startswith(b"\x04"):
                raise ValueError("invalid push subscription key format")
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM subscriptions WHERE device_id=? AND endpoint<>?", (device_id, endpoint))
            conn.execute(
                "INSERT INTO subscriptions (endpoint, keys_json, device_id, locale, previews, enabled, updated_at)"
                " VALUES (?, ?, ?, ?, ?, 1, ?)"
                " ON CONFLICT(endpoint) DO UPDATE SET keys_json=excluded.keys_json,"
                " device_id=excluded.device_id, locale=excluded.locale,"
                " previews=excluded.previews, enabled=1, updated_at=excluded.updated_at",
                (endpoint, json.dumps({name: keys[name] for name in ("p256dh", "auth")}),
                 device_id, locale[:16], int(previews), self._clock()),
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

    def _subscriptions(self, endpoint: str | None = None) -> list[Subscription]:
        with self._lock, self._connect() as conn:
            if endpoint is None:
                rows = conn.execute("SELECT * FROM subscriptions WHERE enabled=1").fetchall()
            else:
                rows = conn.execute("SELECT * FROM subscriptions WHERE enabled=1 AND endpoint=?", (endpoint,)).fetchall()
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

    def status(self, endpoint: str | None = None) -> dict[str, Any]:
        subs = self._subscriptions()
        device = next((sub for sub in subs if sub.endpoint == endpoint), None)
        return {
            "enabled": self._worker is not None,
            "public_key": self._public_key,
            "device_count": len(subs),
            "device": {"previews": device.previews} if device is not None else None,
        }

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
            if row["turn_id"] and row["turn_id"] != turn_id:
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
            self._queue = None

    async def _drain(self) -> None:
        assert self._queue is not None
        queue = self._queue
        while True:
            job = await queue.get()
            try:
                if job.result is None or not job.result.done():
                    # Respect revocation even when the message was queued before it.
                    if not self._subscriptions(job.subscription.endpoint):
                        status = 410
                    else:
                        status = await self._send_one(job.subscription, job.payload,
                                                      attempts=1 if job.result is not None else MAX_SEND_ATTEMPTS)
                    if job.result is not None and not job.result.done():
                        job.result.set_result(status)
            except Exception:
                logger.exception("Web Push queue job failed")
                if job.result is not None and not job.result.done():
                    job.result.set_result(0)
            finally:
                queue.task_done()

    async def _send_one(self, sub: Subscription, payload: str, *, attempts: int) -> int:
        info = {"endpoint": sub.endpoint, "keys": sub.keys}
        claims: dict[str, str | int] = {"sub": self._contact, "exp": int(self._clock()) + 3600}
        status = 0
        for attempt in range(attempts):
            try:
                status = await asyncio.to_thread(self._sender, info, payload, self._private_pem, claims)
            except Exception:
                # Transport exceptions can include the private subscription URL.
                logger.warning("Web Push sender raised a transport or configuration error")
                status = 0
            if status in (404, 410):
                self.unsubscribe(sub.endpoint)
                return status
            if 200 <= status < 300:
                return status
            if attempt + 1 < attempts:
                await asyncio.sleep(0.5 * (attempt + 1))
        logger.warning("Web Push send failed (provider status {})", status)
        return status

    def _enqueue(self, payload: dict[str, str]) -> bool:
        if self._queue is None:
            return False
        queued = False
        for sub in self._subscriptions():
            item = {"title": payload["title"] if sub.previews else "nanobot",
                    "body": payload["body"] if sub.previews else payload["generic_body"],
                    "url": payload["url"], "key": payload["key"]}
            try:
                self._queue.put_nowait(PendingPush(sub, json.dumps(item, ensure_ascii=False)))
                queued = True
            except asyncio.QueueFull:
                logger.warning("Web Push queue full; dropping notice")
                break
        return queued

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
        return self._enqueue({
            "title": preview_excerpt(title or watch.title, max_chars=MAX_TITLE_CHARS, max_lines=1) or "nanobot",
            "body": body or generic,
            "generic_body": generic,
            "url": f"/#/chat/{quote(webui_session_key(chat_id), safe='')}",
            "key": f"webpush:{chat_id}:{turn_id or 'watch'}",
        })

    async def notify_now(self, chat_id: str, *, title: str, body: str,
                         milestone_id: str | None = None) -> bool:
        """Immediate alert for a condition already reached. Deduped by milestone_id."""
        if self._queue is None or self._queue.full() or not self.has_enabled_subscriptions():
            return False
        if milestone_id:
            with self._lock, self._connect() as conn:
                if not conn.execute("INSERT OR IGNORE INTO sent_milestones (chat_id, milestone_id) VALUES (?, ?)",
                                    (chat_id, milestone_id)).rowcount:
                    return False
        return self._enqueue({
            "title": preview_excerpt(title, max_chars=MAX_TITLE_CHARS, max_lines=1) or "nanobot",
            "body": preview_excerpt(body) or "New task update",
            "generic_body": "New task update",
            "url": f"/#/chat/{quote(webui_session_key(chat_id), safe='')}",
            "key": f"webpush:{chat_id}:{milestone_id or 'now'}",
        })

    async def send_test(self, endpoint: str) -> int | None:
        """Return the provider status for this device only, or None if it cannot be queued."""
        subs = self._subscriptions(endpoint)
        queue = self._queue
        if not subs:
            return 410
        if queue is None or queue.full():
            return None
        result: asyncio.Future[int] = asyncio.get_running_loop().create_future()
        payload = json.dumps({"title": "nanobot", "body": "Test notification.",
                              "url": "/#/settings?section=notifications", "key": "webpush:test"})
        queue.put_nowait(PendingPush(subs[0], payload, result))
        return await asyncio.wait_for(result, timeout=15)
