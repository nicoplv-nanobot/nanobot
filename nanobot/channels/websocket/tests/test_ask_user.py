from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from nanobot.bus.user_questions import UserQuestionBroker, validate_ask_user_request
from nanobot.webui.user_questions import WebUIAskUserDelivery

CHAT_ID = "42"
SESSION_KEY = "websocket:42"
GENERATION = "gen-1"
TURN_ID = "turn-1"


class FakeConnection:
    def __init__(self, name):
        self.name = name
        self.sent: list[tuple[str, dict]] = []

    def __repr__(self):
        return f"FakeConnection({self.name})"


class FakeTransport:
    def __init__(self):
        self.subscribers: dict[str, tuple] = {}
        self.connection_chats: dict[FakeConnection, tuple[str, ...]] = {}

    def webui_subscribers(self, chat_id):
        return self.subscribers.get(chat_id, ())

    def webui_connection_chats(self, connection):
        return self.connection_chats.get(connection, ())

    async def webui_send_event(self, connection, event, **fields):
        connection.sent.append((event, fields))


def _questions():
    questions, error = validate_ask_user_request({
        "questions": [
            {"id": "style", "question": "Which style?", "options": [
                {"label": "Dark"}, {"label": "Light", "recommended": True}]},
            {"id": "notes", "question": "Any notes?"},
        ]
    })
    assert error is None
    return questions


@pytest.fixture
def delivery():
    broker = UserQuestionBroker(timeout_s=60.0)
    transport = FakeTransport()
    authed, second = FakeConnection("authed"), FakeConnection("second")
    auth = {authed, second}
    delivery = WebUIAskUserDelivery(
        transport,
        SimpleNamespace(user_questions=broker),
        None,
        is_authenticated_webui=lambda c: c in auth,
    )
    delivery.start()
    yield delivery, broker, transport, auth, authed, second
    delivery.stop()


async def _open(broker, chat_id=CHAT_ID):
    pending, error = await broker.open(
        questions=_questions(), session_key=SESSION_KEY,
        generation=GENERATION, turn_id=TURN_ID, chat_id=chat_id,
    )
    assert error is None and pending is not None
    return pending


async def test_open_pushes_only_to_opted_in_subscribers(delivery):
    delivery_obj, broker, transport, _auth, authed, second = delivery
    unauthed = FakeConnection("anon")
    transport.subscribers[CHAT_ID] = (authed, second, unauthed)
    delivery_obj.note_opt_in(authed, CHAT_ID)
    # second is authenticated but has not opted in for this chat
    pending = await _open(broker)
    assert len(authed.sent) == 1
    event, fields = authed.sent[0]
    assert event == "ask_user_state"
    assert fields["chat_id"] == CHAT_ID
    assert fields["revision"] == 1
    assert fields["pending"]["prompt_id"] == pending.prompt_id
    assert fields["pending"]["questions"][0]["options"][0]["id"] == "o1"
    assert second.sent == []
    assert unauthed.sent == []


async def test_opt_in_requires_authenticated_connection(delivery):
    delivery_obj, broker, transport, _auth, authed, second = delivery
    anon = FakeConnection("anon")
    transport.subscribers[CHAT_ID] = (anon,)
    delivery_obj.note_opt_in(anon, CHAT_ID)
    await _open(broker)
    assert anon.sent == []
    assert delivery_obj.broker.has_delivery(CHAT_ID) is False


async def test_close_pushes_pending_none_with_outcome(delivery):
    delivery_obj, broker, transport, _, authed, _second = delivery
    transport.subscribers[CHAT_ID] = (authed,)
    delivery_obj.note_opt_in(authed, CHAT_ID)
    pending = await _open(broker)
    result = await broker.respond(
        pending.prompt_id, action="submit",
        answers=[{"id": "style", "option_id": "o1"}, {"id": "notes", "text": "x"}],
        chat_id=CHAT_ID, turn_id=TURN_ID, session_key=SESSION_KEY, generation=GENERATION,
    )
    assert result.kind == "accepted"
    assert len(authed.sent) == 2
    event, fields = authed.sent[1]
    assert event == "ask_user_state"
    assert fields["revision"] == 2
    assert fields["pending"] is None
    assert fields["closed_prompt_id"] == pending.prompt_id
    assert fields["outcome"] == "answered"


async def test_has_delivery_requires_opted_in_subscriber(delivery):
    delivery_obj, broker, transport, _, authed, _second = delivery
    assert delivery_obj.broker.has_delivery(CHAT_ID) is False
    transport.subscribers[CHAT_ID] = (authed,)
    assert delivery_obj.broker.has_delivery(CHAT_ID) is False
    delivery_obj.note_opt_in(authed, CHAT_ID)
    assert delivery_obj.broker.has_delivery(CHAT_ID) is True
    delivery_obj.drop_connection(authed)
    assert delivery_obj.broker.has_delivery(CHAT_ID) is False


async def test_snapshot_fields_without_session_manager(delivery):
    delivery_obj, *_ = delivery
    fields = await delivery_obj.snapshot_fields(CHAT_ID, SESSION_KEY)
    assert fields["ask_user_state"] == {
        "chat_id": CHAT_ID, "revision": 0, "pending": None,
    }


async def test_snapshot_fields_reports_live_pending(delivery):
    delivery_obj, broker, transport, _, authed, _second = delivery
    transport.subscribers[CHAT_ID] = (authed,)
    delivery_obj.note_opt_in(authed, CHAT_ID)
    pending = await _open(broker)
    # Without a session manager no generation is known, so the snapshot
    # cannot claim a live prompt; revision still reflects the open.
    fields = await delivery_obj.snapshot_fields(CHAT_ID, SESSION_KEY)
    assert fields["ask_user_state"]["revision"] == 1
    assert fields["ask_user_state"]["pending"] is None
    await broker.cancel(pending.prompt_id)


async def test_stop_unregisters_listeners(delivery):
    delivery_obj, broker, transport, _, authed, _second = delivery
    transport.subscribers[CHAT_ID] = (authed,)
    delivery_obj.note_opt_in(authed, CHAT_ID)
    delivery_obj.stop()
    await _open(broker)
    assert authed.sent == []
    assert delivery_obj.broker.has_delivery(CHAT_ID) is False


# --------------------------------------------------------- respond interception


def _bare_router():
    from nanobot.webui.inbound_commands import WebUICommandRouter

    router = WebUICommandRouter.__new__(WebUICommandRouter)
    router.responses = []

    async def send(connection, request_id, **kwargs):
        router.responses.append((connection, request_id, kwargs))

    router.send_webui_response = send
    router.gateway = SimpleNamespace(session_manager=None)
    router._ask_user = SimpleNamespace(
        is_attached=lambda connection, chat_id: True,
        broker=None,
    )
    return router


async def test_respond_rejects_invalid_payload_before_auth_checks():
    router = _bare_router()
    await router._handle_ask_user_respond(
        FakeConnection("c"), "req-1",
        {"chat_id": CHAT_ID, "turn_id": TURN_ID, "prompt_id": "p", "action": "bogus"},
    )
    assert router.responses[0][2]["status"] == 400

    router.responses.clear()
    await router._handle_ask_user_respond(
        FakeConnection("c"), "req-2",
        {"chat_id": CHAT_ID, "turn_id": TURN_ID, "prompt_id": "p",
         "action": "submit", "answers": "not-a-list"},
    )
    assert router.responses[0][2]["status"] == 400


async def test_respond_rejects_unattached_connection():
    router = _bare_router()
    router._ask_user.is_attached = lambda connection, chat_id: False
    await router._handle_ask_user_respond(
        FakeConnection("c"), "req-1",
        {"chat_id": CHAT_ID, "turn_id": TURN_ID, "prompt_id": "p",
         "action": "submit", "answers": []},
    )
    assert router.responses[0][2]["status"] == 404


async def test_respond_without_session_manager_is_404():
    router = _bare_router()
    await router._handle_ask_user_respond(
        FakeConnection("c"), "req-1",
        {"chat_id": CHAT_ID, "turn_id": TURN_ID, "prompt_id": "p",
         "action": "dismiss"},
    )
    assert router.responses[0][2]["status"] == 404
