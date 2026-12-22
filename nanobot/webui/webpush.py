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
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from uuid import uuid4

from loguru import logger

if TYPE_CHECKING:
    from nanobot.webui.notifications import Notice, TaskIdentity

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
    text = re.sub(r"```[\s\S]*?(?:```|\Z)", " ", raw)
    text = re.sub(r"<(think(?:ing)?|thought)(?:\s[^>]*)?>[\s\S]*?(?:</\1>|\Z)", "", text, flags=re.IGNORECASE)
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
    preview_synced: bool


@cache
def _notification_strings() -> dict[str, dict[str, str]]:
    return json.loads(Path(__file__).with_name("notification_copy.json").read_text(encoding="utf-8"))


def notification_copy(locale: str, kind: str) -> str:
    copies = _notification_strings()
    return (copies.get(locale) or copies.get(locale.split("-")[0]) or copies["en"])[kind]


@dataclass(frozen=True)
class TaskSettlement:
    automatic: bool | None
    requested: bool
    conditional: bool
    title: str | None
    summary: str | None


@dataclass(frozen=True)
class PendingPush:
    subscription: Subscription
    payload: str | Notice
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
        from nanobot.webui.notifications import NotificationManager

        self.notifications = NotificationManager(self)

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
                    previews INTEGER NOT NULL DEFAULT 0,
                    preview_synced INTEGER NOT NULL DEFAULT 0,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS notification_policy (
                    id INTEGER PRIMARY KEY CHECK(id=1),
                    automatic INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS notification_tasks (
                    chat_id TEXT NOT NULL, generation TEXT NOT NULL, turn_id TEXT NOT NULL,
                    title TEXT, summary TEXT, requested INTEGER NOT NULL, conditional INTEGER NOT NULL,
                    settled INTEGER NOT NULL DEFAULT 0, expires_at REAL NOT NULL,
                    PRIMARY KEY (chat_id, generation, turn_id)
                );
                CREATE INDEX IF NOT EXISTS notification_tasks_expiry ON notification_tasks(expires_at);
                CREATE TABLE IF NOT EXISTS notification_milestones (id TEXT PRIMARY KEY, expires_at REAL NOT NULL);
                CREATE INDEX IF NOT EXISTS notification_milestones_expiry ON notification_milestones(expires_at);
                -- An unbound legacy watch cannot be safely matched to an outcome.
                DROP TABLE IF EXISTS watches;
                DROP TABLE IF EXISTS sent_milestones;
                """
            )
            if "preview_synced" not in {row[1] for row in conn.execute("PRAGMA table_info(subscriptions)")}:
                # Preserve the old choice for reconciliation, but send generic content until synced.
                conn.execute("ALTER TABLE subscriptions ADD COLUMN preview_synced INTEGER NOT NULL DEFAULT 0")

    # -- subscriptions ---------------------------------------------------
    def subscribe(self, *, endpoint: str, keys: Mapping[str, str], device_id: str,
                  locale: str = "en", previews: bool = False) -> None:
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
                "INSERT INTO subscriptions (endpoint, keys_json, device_id, locale, previews, enabled, preview_synced, updated_at)"
                " VALUES (?, ?, ?, ?, ?, 1, 1, ?)"
                " ON CONFLICT(endpoint) DO UPDATE SET keys_json=excluded.keys_json,"
                " device_id=excluded.device_id, locale=excluded.locale,"
                " previews=excluded.previews, enabled=1, preview_synced=1, updated_at=excluded.updated_at",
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
            cur = conn.execute("UPDATE subscriptions SET previews=?, preview_synced=1, updated_at=? WHERE endpoint=?",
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
                previews=bool(row["previews"]), enabled=bool(row["enabled"]), preview_synced=bool(row["preview_synced"]),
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
            "device": ({"previews": device.previews, **({"preview_synced": False} if not device.preview_synced else {})}
                       if device is not None else None),
        }

    # -- centralized notification policy ---------------------------------
    @staticmethod
    def _automatic(conn: sqlite3.Connection) -> bool | None:
        row = conn.execute("SELECT automatic FROM notification_policy WHERE id=1").fetchone()
        return None if row is None else bool(row["automatic"])

    def automatic_policy(self, automatic: bool | None = None) -> bool | None:
        with self._lock, self._connect() as conn:
            if automatic is not None:
                conn.execute("INSERT OR REPLACE INTO notification_policy (id, automatic) VALUES (1, ?)", (int(automatic),))
            return self._automatic(conn)

    def set_device_previews(self, device: str, previews: bool) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE subscriptions SET previews=?, preview_synced=1 WHERE device_id=?", (int(previews), device))

    def arm_task(self, task: TaskIdentity, *, title: str | None, summary: str | None,
                 conditional: bool, confirmed: bool) -> bool:
        now = self._clock()
        with self._lock, self._connect() as conn:
            self._prune_tasks(conn, now)
            return conn.execute(
                "INSERT INTO notification_tasks (chat_id, generation, turn_id, title, summary, requested, conditional, expires_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id, generation, turn_id) DO UPDATE SET"
                " title=COALESCE(excluded.title, notification_tasks.title),"
                " summary=COALESCE(excluded.summary, notification_tasks.summary), expires_at=excluded.expires_at,"
                " requested=CASE WHEN notification_tasks.conditional AND NOT excluded.conditional"
                " THEN notification_tasks.requested ELSE excluded.requested END,"
                " conditional=MAX(notification_tasks.conditional, excluded.conditional) WHERE settled=0",
                (task.chat_id, task.generation, task.turn_id, title, summary,
                 int(not conditional or confirmed), int(conditional), now + WATCH_TTL_SECONDS),
            ).rowcount > 0

    def has_task_watch(self, task: TaskIdentity) -> bool:
        with self._lock, self._connect() as conn:
            return conn.execute(
                "SELECT 1 FROM notification_tasks WHERE chat_id=? AND generation=? AND turn_id=?"
                " AND requested=1 AND settled=0 AND expires_at>?",
                (task.chat_id, task.generation, task.turn_id, self._clock()),
            ).fetchone() is not None

    def clear_chat_watches(self, chat_id: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM notification_tasks WHERE chat_id=?", (chat_id,))

    @staticmethod
    def _prune_tasks(conn: sqlite3.Connection, now: float) -> None:
        conn.execute("DELETE FROM notification_tasks WHERE expires_at<=? AND (settled OR NOT conditional)", (now,))
        # An expired request no longer opts in, but the explicit restriction still applies to its task.
        conn.execute("UPDATE notification_tasks SET requested=0, title=NULL, summary=NULL"
                     " WHERE expires_at<=? AND conditional AND NOT settled AND (requested OR title IS NOT NULL OR summary IS NOT NULL)",
                     (now,))

    def settle_task(self, task: TaskIdentity) -> TaskSettlement | None:
        now = self._clock()
        key = (task.chat_id, task.generation, task.turn_id)
        with self._lock, self._connect() as conn:
            self._prune_tasks(conn, now)
            row = conn.execute(
                "SELECT * FROM notification_tasks WHERE chat_id=? AND generation=? AND turn_id=?", key,
            ).fetchone()
            if row and row["settled"]:
                return None
            conn.execute(
                "INSERT INTO notification_tasks (chat_id, generation, turn_id, requested, conditional, settled, expires_at)"
                " VALUES (?, ?, ?, 0, 0, 1, ?) ON CONFLICT(chat_id, generation, turn_id) DO UPDATE SET"
                " settled=1, title=NULL, summary=NULL, expires_at=excluded.expires_at", (*key, now + WATCH_TTL_SECONDS),
            )
            return TaskSettlement(self._automatic(conn), bool(row and row["requested"]),
                                  bool(row and row["conditional"]), row["title"] if row else None,
                                  row["summary"] if row else None)

    def claim_milestone(self, notice_id: str) -> bool:
        now = self._clock()
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM notification_milestones WHERE expires_at<=?", (now,))
            return conn.execute("INSERT OR IGNORE INTO notification_milestones VALUES (?, ?)",
                                (notice_id, now + WATCH_TTL_SECONDS)).rowcount > 0

    def subscriptions(self) -> list[Subscription]:
        return self._subscriptions()

    def enqueue_notice(self, subscription: Subscription, notice: Notice) -> None:
        if self._queue is not None:
            try:
                self._queue.put_nowait(PendingPush(subscription, notice))
            except asyncio.QueueFull:
                logger.warning("Web Push queue full; dropping notice")

    # -- delivery --------------------------------------------------------
    def start(self) -> None:
        if self._worker is None:
            self._queue = asyncio.Queue(maxsize=64)
            self._worker = asyncio.create_task(self._drain())
            self.notifications.running = True

    async def stop(self) -> None:
        await self.notifications.close()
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

    async def _send_one(self, sub: Subscription, payload: str | Notice, *, attempts: int) -> int:
        claims: dict[str, str | int] = {"sub": self._contact, "exp": int(self._clock()) + 3600}
        status = 0
        for attempt in range(attempts):
            # Recheck revocation and preview privacy at send time, including on retries.
            current = await asyncio.to_thread(self._subscriptions, sub.endpoint)
            if not current or current[0].device_id != sub.device_id or current[0].keys != sub.keys:
                return 410
            fresh = current[0]
            info = {"endpoint": fresh.endpoint, "keys": fresh.keys}
            if not isinstance(payload, str) and not await self.notifications.can_push(payload):
                return 0
            data = payload if isinstance(payload, str) else json.dumps(
                payload.payload(previews=fresh.previews and sub.previews and fresh.preview_synced and sub.preview_synced,
                                locale=fresh.locale), ensure_ascii=False,
            )
            try:
                status = await asyncio.to_thread(self._sender, info, data, self._private_pem, claims)
            except Exception:
                # Transport exceptions can include the private subscription URL.
                logger.warning("Web Push sender raised a transport or configuration error")
                status = 0
            if status in (404, 410):
                await asyncio.to_thread(self._forget_expired, fresh)
                return status
            if 200 <= status < 300:
                return status
            if attempt + 1 < attempts:
                await asyncio.sleep(0.5 * (attempt + 1))
        logger.warning("Web Push send failed (provider status {})", status)
        return status

    def _forget_expired(self, sub: Subscription) -> None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT keys_json, device_id FROM subscriptions WHERE endpoint=?", (sub.endpoint,)).fetchone()
            if row is not None and row["device_id"] == sub.device_id and json.loads(row["keys_json"]) == sub.keys:
                conn.execute("DELETE FROM subscriptions WHERE endpoint=?", (sub.endpoint,))

    async def send_test(self, endpoint: str) -> int | None:
        """Return the provider status for this device only, or None if it cannot be queued."""
        subs = await asyncio.to_thread(self._subscriptions, endpoint)
        queue = self._queue
        if not subs:
            return 410
        if queue is None or queue.full():
            return None
        result: asyncio.Future[int] = asyncio.get_running_loop().create_future()
        payload = json.dumps({"title": "nanobot", "body": notification_copy(subs[0].locale, "test"),
                              "url": "/#/settings?section=notifications", "key": f"webpush:test:{uuid4()}"})
        queue.put_nowait(PendingPush(subs[0], payload, result))
        return await asyncio.wait_for(result, timeout=15)
