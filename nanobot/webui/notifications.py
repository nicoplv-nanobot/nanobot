from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Awaitable, Callable, Collection, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal
from urllib.parse import quote
from uuid import NAMESPACE_URL, uuid5

from loguru import logger

from nanobot.webui.session_identity import webui_display_session_key
from nanobot.webui.webpush import (
    MAX_TITLE_CHARS,
    WATCH_TTL_SECONDS,
    notification_copy,
    preview_excerpt,
)

if TYPE_CHECKING:
    from nanobot.webui.webpush import Subscription, WebPushService

Outcome = Literal["completed", "failed", "input_required", "cancelled"]
NoticeKind = Literal["completed", "failed", "input_required", "milestone"]
SendOffer = Callable[[object, dict[str, object]], Awaitable[None]]
_DEVICE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
PRESENCE_TTL = 15.0
ACK_TIMEOUT = 1.5
MAX_PENDING_EVENTS = 64


@dataclass(frozen=True)
class TaskIdentity:
    chat_id: str
    generation: str
    turn_id: str


@dataclass(frozen=True)
class TaskOutcome:
    task: TaskIdentity
    outcome: Outcome
    answer: str | None = None
    automatic: bool = True
    local_audience: Collection[object] | None = None
    temporary: bool = False


@dataclass(frozen=True)
class Notice:
    task: TaskIdentity
    kind: NoticeKind
    title: str | None = None
    summary: str | None = None
    milestone_id: str | None = None
    local_audience: Collection[object] | None = None
    temporary: bool = False

    @property
    def id(self) -> str:
        identity = repr((self.task.chat_id, self.task.generation, self.task.turn_id, self.milestone_id))
        return f"notice:{uuid5(NAMESPACE_URL, identity)}"

    def payload(self, *, previews: bool, locale: str) -> dict[str, str]:
        route = (f"temporary/{quote(self.task.chat_id, safe='')}" if self.temporary else
                 f"chat/{quote(webui_display_session_key(self.task.chat_id), safe='')}")
        return {
            "key": self.id, "url": f"/#/{route}",
            "title": (self.title if previews else None) or "nanobot",
            "body": (self.summary if previews else None) or notification_copy(locale, self.kind),
        }


@dataclass(frozen=True)
class BrowserPresence:
    device: str
    chat: str | None
    visible: bool
    focused: bool
    browser: bool
    legacy_automatic: bool
    previews: bool
    locale: str
    seen_at: float
    send: SendOffer

    def reads(self, chat: str) -> bool:
        return self.chat == chat and self.visible and self.focused


class NotificationManager:
    """One eligibility decision, then live delivery or push fallback per installation."""

    def __init__(self, push: WebPushService, *, monotonic: Callable[[], float] = time.monotonic) -> None:
        self.push = push
        self._monotonic = monotonic
        self._clients: dict[object, BrowserPresence] = {}
        self._acks: dict[tuple[object, str], tuple[str, asyncio.Future[str]]] = {}
        self._pending: set[asyncio.Task[None]] = set()
        self._local_settled: dict[TaskIdentity, float] = {}
        self._settle_lock = asyncio.Lock()
        self.is_current: Callable[[TaskIdentity], Awaitable[bool]] | None = None
        self.running = False

    async def close(self) -> None:
        self.running = False
        self._clients.clear()
        jobs = tuple(self._pending)
        for job in jobs:
            job.cancel()
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        self._local_settled.clear()

    def update_client(self, connection: object, fields: Mapping[str, object], *, send: SendOffer) -> None:
        device = fields.get("device_id")
        if not isinstance(device, str) or not _DEVICE_ID.fullmatch(device):
            raise ValueError("invalid notification device ID")
        previous = self._clients.get(connection)
        if previous is not None and previous.device != device:
            self.disconnect(connection)
        chat, locale = fields.get("chat_id"), fields.get("locale")
        self._clients[connection] = BrowserPresence(
            device=device, chat=chat if isinstance(chat, str) and len(chat) <= 2739 else None,
            visible=fields.get("visible") is True, focused=fields.get("focused") is True,
            browser=fields.get("browser") is True, legacy_automatic=fields.get("legacy_automatic") is True,
            previews=fields.get("previews") is True, locale=locale[:16] if isinstance(locale, str) else "en",
            seen_at=self._monotonic(), send=send,
        )

    def disconnect(self, connection: object) -> None:
        self._clients.pop(connection, None)
        for (offered_connection, _), (_, future) in self._acks.items():
            if offered_connection is connection and not future.done():
                future.set_result("failed")

    def acknowledge(self, connection: object, fields: Mapping[str, object]) -> bool:
        notice, status = fields.get("notice_id"), fields.get("status")
        if not isinstance(notice, str) or not isinstance(status, str) or status not in (
            "submitted", "in_app", "handled", "failed",
        ):
            return False
        ticket = self._acks.get((connection, notice))
        if ticket is None or ticket[0] != fields.get("device_id") or ticket[1].done():
            return False
        ticket[1].set_result(status)
        return True

    def _fresh(self, audience: Collection[object] | None = None) -> dict[object, BrowserPresence]:
        limit = self._monotonic() - PRESENCE_TTL
        return {connection: client for connection, client in self._clients.items()
                if client.seen_at >= limit and (audience is None or connection in audience)}

    async def routes(self) -> Literal["background", "live", "none"]:
        if self.running:
            if await asyncio.to_thread(self.push.has_enabled_subscriptions):
                return "background"
            if any(client.browser for client in self._fresh().values()):
                return "live"
        return "none"

    async def arm(self, task: TaskIdentity, *, title: str = "", summary: str = "", conditional: bool = False,
                  confirmed: bool = False) -> Literal["background", "live", "none", "settled"]:
        route = await self.routes()
        # A restriction is useful even without a route: automatic mode must not override it.
        if route == "none" and not conditional:
            return route
        armed = await asyncio.to_thread(self.push.arm_task, task, title=preview_excerpt(title, max_chars=MAX_TITLE_CHARS, max_lines=1),
                                        summary=preview_excerpt(summary), conditional=conditional,
                                        confirmed=confirmed and route != "none")
        return route if armed else "settled"

    async def milestone(self, task: TaskIdentity, *, milestone_id: str, title: str, summary: str) -> bool:
        if await self.routes() == "none" or len(self._pending) >= MAX_PENDING_EVENTS:
            return False
        notice = Notice(task, "milestone", preview_excerpt(title, max_chars=MAX_TITLE_CHARS, max_lines=1),
                        preview_excerpt(summary), milestone_id)
        if not await asyncio.to_thread(self.push.claim_milestone, notice.id):
            return False
        return self._launch(lambda: self._dispatch(notice, live_only=False))

    def outcome(self, event: TaskOutcome) -> None:
        if self.running:
            self._launch(lambda: self._outcome(event))

    def _launch(self, work: Callable[[], Awaitable[None]]) -> bool:
        # Limit outstanding acknowledgment waits in addition to the push sender queue.
        async def isolated() -> None:
            try:
                await work()
            except Exception:
                logger.exception("Notification handling failed")

        if len(self._pending) >= MAX_PENDING_EVENTS:
            logger.warning("Notification manager busy; dropping notice")
            return False
        job = asyncio.create_task(isolated())
        self._pending.add(job)
        job.add_done_callback(self._pending.discard)
        return True

    async def _outcome(self, event: TaskOutcome) -> None:
        if event.local_audience is not None:
            now = self._monotonic()
            self._local_settled = {task: expires for task, expires in self._local_settled.items() if expires > now}
            if event.task in self._local_settled or not event.automatic or event.outcome == "cancelled":
                return
            if len(self._local_settled) >= 512:
                self._local_settled.pop(next(iter(self._local_settled)))
            self._local_settled[event.task] = now + WATCH_TTL_SECONDS
            policy = await asyncio.to_thread(self.push.automatic_policy)
            if policy is not False:
                await self._dispatch(Notice(event.task, event.outcome, local_audience=event.local_audience,
                                            temporary=event.temporary), live_only=True, legacy_only=policy is None)
            return

        async with self._settle_lock:
            # Keep back-to-back pause/end events ordered across the storage thread.
            if self.is_current is not None and not await self.is_current(event.task):
                return
            settled = await asyncio.to_thread(self.push.settle_task, event.task)
        if settled is None or event.outcome == "cancelled":
            return
        if settled.conditional and not settled.requested:
            return
        if not settled.requested and (not event.automatic or settled.automatic is False):
            return
        notice = Notice(event.task, event.outcome, settled.title,
                        settled.summary or preview_excerpt(event.answer))
        legacy = not settled.requested and settled.automatic is None
        await self._dispatch(notice, live_only=legacy, legacy_only=legacy)

    async def can_push(self, notice: Notice) -> bool:
        return (notice.local_audience is None
                and (self.is_current is None or await self.is_current(notice.task))
                and not any(client.reads(notice.task.chat_id) for client in self._fresh().values()))

    async def _dispatch(self, notice: Notice, *, live_only: bool, legacy_only: bool = False) -> None:
        if notice.local_audience is None and self.is_current is not None and not await self.is_current(notice.task):
            return
        subs = {} if live_only or notice.local_audience is not None else {
            sub.device_id: sub for sub in await asyncio.to_thread(self.push.subscriptions)
        }
        clients = self._fresh(notice.local_audience)
        if any(client.reads(notice.task.chat_id) for client in clients.values()):
            return
        candidates: dict[str, tuple[object, BrowserPresence]] = {}
        for connection, client in clients.items():
            if not client.browser or (legacy_only and not client.legacy_automatic):
                continue
            previous = candidates.get(client.device)
            if previous is None or (client.visible, client.focused, client.seen_at) > (
                previous[1].visible, previous[1].focused, previous[1].seen_at,
            ):
                candidates[client.device] = (connection, client)
        await asyncio.gather(*(self._device(notice, candidates.get(device), subs.get(device), legacy_only=legacy_only)
                               for device in candidates.keys() | subs.keys()))

    async def _device(self, notice: Notice, candidate: tuple[object, BrowserPresence] | None,
                      subscription: Subscription | None, *, legacy_only: bool) -> None:
        if candidate is not None and await self._offer(notice, *candidate, legacy_only=legacy_only):
            return
        if subscription is not None and not any(client.reads(notice.task.chat_id) for client in self._fresh().values()):
            self.push.enqueue_notice(subscription, notice)

    async def _offer(self, notice: Notice, connection: object, client: BrowserPresence, *, legacy_only: bool) -> bool:
        fresh = self._fresh(notice.local_audience)
        if any(presence.reads(notice.task.chat_id) for presence in fresh.values()):
            return True
        current = fresh.get(connection)
        if (current is None or not current.browser or current.device != client.device
                or (legacy_only and not current.legacy_automatic)):
            return False
        future = asyncio.get_running_loop().create_future()
        key = connection, notice.id
        self._acks[key] = (client.device, future)
        has_preview = current.previews and (notice.title is not None or notice.summary is not None)
        payload = notice.payload(previews=has_preview, locale=current.locale)
        seconds = ACK_TIMEOUT
        try:
            async with asyncio.timeout(seconds):
                await current.send(connection, {
                    "notice_id": notice.id, "chat_id": notice.task.chat_id,
                    "title": payload["title"], "body": payload["body"], "url": payload["url"],
                    "mode": "in_app" if current.visible else "browser", "has_preview": has_preview,
                    "expires_at_ms": int((time.time() + seconds) * 1000), "ttl_ms": int(seconds * 1000),
                })
                return await future != "failed"
        except TimeoutError:
            return False
        except Exception:
            logger.debug("Live notification transport failed")
            return False
        finally:
            self._acks.pop(key, None)
