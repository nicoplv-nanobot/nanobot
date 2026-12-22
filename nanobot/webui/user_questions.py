"""WebUI delivery adapter for ``ask_user`` prompts.

Owns per-connection opt-in, per-chat state revisions and the chat-scoped
``ask_user_state`` pushes. All decision validation stays in the broker;
this adapter only routes and authorizes transport-level delivery.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any, Protocol

from loguru import logger
from websockets.asyncio.server import ServerConnection

from nanobot.bus.user_questions import PendingAskUser, UserQuestionBroker

if TYPE_CHECKING:
    from nanobot.bus.queue import MessageBus
    from nanobot.session.manager import SessionManager


class _AskUserTransport(Protocol):
    def webui_subscribers(self, chat_id: str) -> tuple[ServerConnection, ...]: ...

    def webui_connection_chats(self, connection: ServerConnection) -> tuple[str, ...]: ...

    async def webui_send_event(
        self, connection: ServerConnection, event: str, **fields: Any,
    ) -> None: ...


class WebUIAskUserDelivery:
    def __init__(
        self,
        transport: _AskUserTransport,
        bus: MessageBus,
        session_manager: SessionManager | None,
        *,
        is_authenticated_webui: Callable[[ServerConnection], bool],
    ) -> None:
        self._transport = transport
        self._bus = bus
        # Tests and older buses may not carry a real broker; stay inert then.
        candidate = getattr(bus, "user_questions", None)
        self._broker = candidate if isinstance(candidate, UserQuestionBroker) else None
        self._sessions = session_manager
        self._is_authenticated_webui = is_authenticated_webui
        self._opted_in: dict[ServerConnection, set[str]] = {}
        self._revisions: dict[str, int] = {}
        self._unregister: list[Callable[[], None]] = []
        self._started = False

    @property
    def broker(self):
        return self._broker

    def start(self) -> None:
        if self._started or self._broker is None:
            return
        self._started = True
        self._unregister = [
            self.broker.register_open_listener(self._on_open),
            self.broker.register_close_listener(self._on_close),
        ]
        self.broker.set_delivery_check(self._has_delivery)

    def stop(self) -> None:
        if not self._started or self._broker is None:
            return
        self._started = False
        for unregister in reversed(self._unregister):
            unregister()
        self._unregister = []
        self.broker.set_delivery_check(None)

    def note_opt_in(self, connection: ServerConnection, chat_id: str) -> None:
        if not self._is_authenticated_webui(connection):
            return
        self._opted_in.setdefault(connection, set()).add(chat_id)

    def drop_connection(self, connection: ServerConnection) -> None:
        self._opted_in.pop(connection, None)

    def _has_delivery(self, chat_id: str) -> bool:
        return bool(self._eligible_connections(chat_id))

    def _eligible_connections(self, chat_id: str) -> tuple[ServerConnection, ...]:
        return tuple(
            connection for connection in self._transport.webui_subscribers(chat_id)
            if chat_id in self._opted_in.get(connection, set())
            and self._is_authenticated_webui(connection)
        )

    def _bump(self, chat_id: str) -> int:
        revision = self._revisions.get(chat_id, 0) + 1
        self._revisions[chat_id] = revision
        return revision

    async def _on_open(self, pending: PendingAskUser) -> None:
        chat_id = pending.chat_id
        revision = self._bump(chat_id)
        for connection in self._eligible_connections(chat_id):
            await self._transport.webui_send_event(
                connection,
                "ask_user_state",
                chat_id=chat_id,
                revision=revision,
                pending=self.broker.public_snapshot(pending),
            )

    async def _on_close(self, pending: PendingAskUser, outcome: str) -> None:
        chat_id = pending.chat_id
        revision = self._bump(chat_id)
        for connection in self._eligible_connections(chat_id):
            await self._transport.webui_send_event(
                connection,
                "ask_user_state",
                chat_id=chat_id,
                revision=revision,
                pending=None,
                closed_prompt_id=pending.prompt_id,
                outcome=outcome,
            )

    async def snapshot_fields(self, chat_id: str, session_key: str) -> dict[str, Any]:
        """Current ``ask_user_state`` snapshot for an authorized attach."""
        if self._broker is None:
            return {}
        generation: str | None = None
        if self._sessions is not None:
            try:
                header = await self._sessions.state.read_header(session_key)
            except Exception:
                logger.debug("ask_user snapshot: header lookup failed", exc_info=True)
                header = None
            if header is not None and header.policy.persist:
                generation = header.generation
        return {
            "ask_user_state": {
                "chat_id": chat_id,
                "revision": self._revisions.get(chat_id, 0),
                "pending": self.broker.snapshot_for(session_key, generation),
            }
        }

    def is_attached(self, connection: ServerConnection, chat_id: str) -> bool:
        return chat_id in self._transport.webui_connection_chats(connection)
