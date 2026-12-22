from __future__ import annotations

import asyncio
import base64
import json
import sqlite3
from pathlib import Path

import pytest

from nanobot.webui import notifications
from nanobot.webui.notifications import TaskIdentity, TaskOutcome
from nanobot.webui.webpush import (
    WATCH_TTL_SECONDS,
    WebPushService,
    notification_copy,
    preview_excerpt,
)

ENDPOINT = "https://fcm.googleapis.com/fcm/send/1"
OTHER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/2"
KEYS = {"p256dh": base64.urlsafe_b64encode(b"\x04" + bytes(64)).decode(),
        "auth": base64.urlsafe_b64encode(bytes(16)).decode()}


def make_service(tmp_path: Path, sent: list) -> WebPushService:
    def sender(info, payload, private_pem, claims):
        sent.append((info, json.loads(payload)))
        return 201

    return WebPushService(tmp_path / "webui", sender=sender)


TASK = TaskIdentity("chat-1", "generation", "turn-1")


async def drain(service: WebPushService) -> None:
    await asyncio.gather(*tuple(service.notifications._pending))
    assert service._queue is not None
    await asyncio.wait_for(service._queue.join(), timeout=3)


def test_keys_persist_and_public_key_exposed(tmp_path):
    sent: list = []
    first = make_service(tmp_path, sent)
    second = make_service(tmp_path, sent)
    assert first.public_key == second.public_key
    assert len(first.public_key) > 40
    raw = base64.urlsafe_b64decode(first.public_key + "==")
    assert len(raw) == 65 and raw[0] == 0x04  # uncompressed P-256 point
    assert (tmp_path / "webui" / "vapid.json").stat().st_mode & 0o777 == 0o600


def test_preview_excerpt_limits():
    assert preview_excerpt("short") == "short"
    long = "word " * 40
    excerpt = preview_excerpt(long)
    assert excerpt is not None and len(excerpt) <= 121 and excerpt.endswith("…")
    assert preview_excerpt("line1\nline2\nline3") == "line1 line2…"


async def _run_watch_flow():
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        sent: list = []
        svc = make_service(Path(tmp), sent)
        svc.start()
        manager = svc.notifications
        assert await manager.arm(TASK) == "none"
        svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone", previews=True)
        assert await manager.arm(TASK) == "background"
        assert svc.has_task_watch(TASK)
        manager.outcome(TaskOutcome(TASK, "completed", "All done."))
        manager.outcome(TaskOutcome(TaskIdentity("chat-1", "generation", "turn-2"), "completed", "Again."))
        await drain(svc)
        assert not svc.has_task_watch(TASK)
        assert len(sent) == 1
        assert sent[0][1]["body"] == "All done."
        assert sent[0][1]["url"] == "/#/chat/websocket%3Achat-1"
        await svc.stop()


def test_arm_watch_requires_device_and_consumes_once():
    asyncio.run(_run_watch_flow())


async def _run_other_turn_flow():
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        sent: list = []
        svc = make_service(Path(tmp), sent)
        svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
        svc.start()
        assert await svc.notifications.arm(TASK) == "background"
        svc.notifications.outcome(TaskOutcome(TaskIdentity(TASK.chat_id, TASK.generation, "turn-other"), "completed"))
        svc.notifications.outcome(TaskOutcome(TaskIdentity(TASK.chat_id, "old-generation", TASK.turn_id), "completed"))
        await drain(svc)
        assert svc.has_task_watch(TASK)
        assert not sent
        await svc.stop()


def test_watch_ignores_other_turn():
    asyncio.run(_run_other_turn_flow())


async def _run_dedup_flow():
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        sent: list = []
        svc = make_service(Path(tmp), sent)
        svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
        svc.start()
        manager = svc.notifications
        assert await manager.arm(TASK) == "background"
        assert await manager.milestone(TASK, title="Build", summary="Failed.", milestone_id="m1")
        assert not await manager.milestone(TASK, title="Build", summary="Failed.", milestone_id="m1")
        assert await manager.milestone(TASK, title="Build", summary="Finished.", milestone_id="m2")
        await drain(svc)
        assert svc.has_task_watch(TASK)
        assert len(sent) == 2
        assert sent[0][1]["key"] != sent[1][1]["key"]
        await svc.stop()


def test_notify_now_dedupes_by_milestone():
    asyncio.run(_run_dedup_flow())


async def _run_410_flow():
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        calls: list = []

        def sender(info, payload, private_pem, claims):
            calls.append(info)
            return 410

        svc = WebPushService(Path(tmp) / "webui", sender=sender)
        svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
        svc.start()
        await svc.notifications.milestone(TASK, title="T", summary="B", milestone_id="m")
        await drain(svc)
        await svc.stop()
        assert len(calls) == 1
        assert svc.status()["device_count"] == 0


def test_expired_subscription_removed_on_410():
    asyncio.run(_run_410_flow())


def test_default_sender_loads_pem_key(tmp_path, monkeypatch):
    """Regression: _default_sender must accept the stored PEM key.

    Vapid01.from_string() takes a base64url DER/raw key and has no utf8
    parameter; passing the PEM raised TypeError on every send, so no push
    ever left the gateway. from_pem() is the matching constructor.
    """
    import pywebpush

    captured = {}

    class FakeResponse:
        status_code = 201

    def fake_webpush(**kwargs):
        captured.update(kwargs)
        return FakeResponse()

    monkeypatch.setattr(pywebpush, "webpush", fake_webpush)
    svc = WebPushService(tmp_path / "webui", vapid_contact="mailto:nanobot@localhost")
    svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")

    async def _run():
        svc.start()
        await svc.notifications.milestone(TASK, title="T", summary="B", milestone_id="m")
        await drain(svc)
        await svc.stop()

    asyncio.run(_run())
    assert "vapid" not in captured  # pywebpush 1.14 uses vapid_private_key
    assert captured["vapid_private_key"].subject == "mailto:nanobot@localhost"
    assert captured["vapid_claims"]["sub"] == "mailto:nanobot@localhost"
    assert isinstance(captured["vapid_claims"]["exp"], int)
    assert captured["requests_session"].max_redirects == 0


@pytest.mark.asyncio
async def test_test_push_reports_provider_status_for_only_the_selected_device(tmp_path):
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone", previews=False)
    service.subscribe(endpoint=OTHER_ENDPOINT, keys=KEYS, device_id="desktop")
    assert service.status(ENDPOINT)["device"] == {"previews": False}
    assert await service.send_test(ENDPOINT) is None
    service.start()
    try:
        assert await service.send_test(ENDPOINT) == 201
        assert [(info["endpoint"], item["url"]) for info, item in sent] == [
            (ENDPOINT, "/#/settings?section=notifications"),
        ]
        service.unsubscribe(ENDPOINT)
        assert await service.send_test(ENDPOINT) == 410
        assert len(sent) == 1
    finally:
        await service.stop()


@pytest.mark.parametrize("endpoint", ["https://unsupported.example/fcm/send/abc", "https://fcm.googleapis.com/other"])
def test_only_supported_push_provider_destinations_are_saved(tmp_path, endpoint):
    service = make_service(tmp_path, [])
    with pytest.raises(ValueError, match="invalid or unsupported"):
        service.subscribe(endpoint=endpoint, keys=KEYS, device_id="phone")
    assert service.status()["device_count"] == 0


@pytest.mark.asyncio
async def test_test_push_returns_provider_rejection_and_expires_subscription(tmp_path):
    service = WebPushService(tmp_path / "webui", sender=lambda *_: 410)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
    service.start()
    try:
        assert await service.send_test(ENDPOINT) == 410
        assert service.status(ENDPOINT)["device"] is None
    finally:
        await service.stop()


@pytest.mark.asyncio
async def test_previews_off_hides_both_title_and_body(tmp_path):
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone", previews=False)
    service.start()
    try:
        assert await service.notifications.milestone(TASK, title="Private title", summary="Private body", milestone_id="m")
        await drain(service)
        assert sent[0][1]["title"] == "nanobot"
        assert sent[0][1]["body"] == notification_copy("en", "milestone")
    finally:
        await service.stop()



@pytest.mark.asyncio
async def test_notify_user_arms_for_a_live_browser_without_push(tmp_path, monkeypatch):
    from nanobot.agent.tools.context import RequestContext, request_context
    from nanobot.agent.tools.notify_user import NotifyUserTool
    from nanobot.session.manager import SessionManager

    sessions = SessionManager(tmp_path / "workspace")
    header = await sessions.state.get_header("websocket:chat-1")
    await sessions.state.update_metadata("websocket:chat-1", {"webui": True})
    service = make_service(tmp_path, [])
    monkeypatch.setattr(WebPushService, "instance", lambda: service)
    manager = getattr(service, "notifications", None)
    if manager is not None:
        async def send(_connection, _offer):
            pass
        manager.update_client(object(), {
            "device_id": "desktop", "browser": True, "visible": False, "focused": False,
        }, send=send)
    service.start()
    try:
        with request_context(RequestContext(
            "websocket", "chat-1", session_key="websocket:chat-1", session_generation=header.generation, turn_id="turn",
        )):
            result = await NotifyUserTool(sessions).execute("on_stop")
        assert "scheduled for task completion" in result
        assert service.has_task_watch(TaskIdentity("chat-1", header.generation, "turn"))
    finally:
        await service.stop()


@pytest.mark.parametrize("outcome", ["completed", "failed", "input_required", "cancelled"])
async def test_matching_outcomes_requested_and_automatic_merge_and_settle_once(tmp_path, outcome):
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone", previews=True)
    manager = service.notifications
    service.start()
    try:
        service.automatic_policy(False)
        manager.outcome(TaskOutcome(TaskIdentity(TASK.chat_id, TASK.generation, "ordinary"), outcome))
        await drain(service)
        assert sent == []

        service.automatic_policy(True)
        assert await manager.arm(TASK, summary="Requested summary") == "background"
        manager.outcome(TaskOutcome(TASK, outcome, "Different answer"))
        manager.outcome(TaskOutcome(TASK, "completed", "Duplicate completion"))
        await drain(service)
        assert [payload["body"] for _, payload in sent] == ([] if outcome == "cancelled" else ["Requested summary"])
        assert not service.has_task_watch(TASK)

        sent.clear()
        manager.outcome(TaskOutcome(TaskIdentity(TASK.chat_id, TASK.generation, "auto"), outcome))
        await drain(service)
        assert [payload["body"] for _, payload in sent] == (
            [] if outcome == "cancelled" else [notification_copy("en", outcome)]
        )
    finally:
        await service.stop()


async def test_one_live_offer_per_installation_only_failed_device_falls_back(tmp_path, monkeypatch):
    monkeypatch.setattr(notifications, "ACK_TIMEOUT", 0.04)
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="desktop")
    service.subscribe(endpoint=OTHER_ENDPOINT, keys=KEYS, device_id="phone")
    manager = service.notifications
    service.start()
    other_tab, desktop, phone = object(), object(), object()
    offers = []

    async def send(connection, offer):
        offers.append((connection, offer))
        if connection is desktop:
            ack = {"notice_id": offer["notice_id"], "device_id": "desktop", "status": "in_app"}
            assert not manager.acknowledge(other_tab, ack)
            assert not manager.acknowledge(connection, {**ack, "device_id": "phone"})
            assert not manager.acknowledge(connection, {**ack, "status": "skipped"})
            assert manager.acknowledge(connection, ack)
            assert not manager.acknowledge(connection, ack)

    try:
        manager.update_client(other_tab, {"device_id": "desktop", "browser": True}, send=send)
        manager.update_client(desktop, {"device_id": "desktop", "browser": True, "visible": True,
                                        "focused": True, "chat_id": "another-chat"}, send=send)
        manager.update_client(phone, {"device_id": "phone", "browser": True}, send=send)
        assert await manager.arm(TASK) == "background"
        manager.outcome(TaskOutcome(TASK, "completed"))
        await drain(service)
        assert {connection: offer["mode"] for connection, offer in offers} == {desktop: "in_app", phone: "browser"}
        [fallback] = sent
        assert fallback[0]["endpoint"] == OTHER_ENDPOINT
        assert all(offer["notice_id"] == fallback[1]["key"] for _, offer in offers)
        assert not manager.acknowledge(phone, {"notice_id": fallback[1]["key"], "device_id": "phone", "status": "submitted"})
    finally:
        await service.stop()


@pytest.mark.parametrize("presence", ["fresh", "stale", "disconnected"])
async def test_global_reader_does_not_need_browser_opt_in(tmp_path, presence):
    now = [100.0]
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
    manager = service.notifications
    manager._monotonic = lambda: now[0]
    service.automatic_policy(True)
    service.start()
    reader = object()
    offers = []

    async def send(connection, offer):
        offers.append(offer)
        manager.acknowledge(connection, {**offer, "device_id": "desktop", "status": "submitted"})

    try:
        manager.update_client(reader, {"device_id": "reader", "browser": False, "visible": True,
                                       "focused": True, "chat_id": TASK.chat_id}, send=send)
        if presence == "stale":
            now[0] += notifications.PRESENCE_TTL + 1
        if presence == "disconnected":
            manager.disconnect(reader)
        manager.update_client(object(), {"device_id": "desktop", "browser": True}, send=send)
        manager.outcome(TaskOutcome(TASK, "completed"))
        await drain(service)
        assert len(sent) == len(offers) == (0 if presence == "fresh" else 1)
    finally:
        await service.stop()


async def test_legacy_is_live_only_and_local_notices_stay_in_audience(tmp_path):
    sent: list = []
    service = make_service(tmp_path, sent)
    service.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
    manager = service.notifications
    service.start()
    legacy, new = object(), object()
    offers = []

    async def send(connection, offer):
        offers.append((connection, offer))
        manager.acknowledge(connection, {**offer, "device_id": "legacy" if connection is legacy else "new",
                                         "status": "submitted"})

    try:
        manager.update_client(legacy, {"device_id": "legacy", "browser": True, "legacy_automatic": True}, send=send)
        manager.update_client(new, {"device_id": "new", "browser": True, "previews": True}, send=send)
        manager.outcome(TaskOutcome(TASK, "completed"))
        await drain(service)
        assert [connection for connection, _ in offers] == [legacy]
        assert not sent
        offers.clear()
        service.automatic_policy(True)
        temp = TaskIdentity("temp-chat", "transient", "turn-a")
        event = TaskOutcome(temp, "completed", local_audience={new}, temporary=True)
        manager.outcome(event)
        manager.outcome(event)
        await drain(service)
        [(connection, offer)] = offers
        assert connection is new and offer["url"] == "/#/temporary/temp-chat" and offer["has_preview"] is False
        assert not sent and service.settle_task(temp) is not None
    finally:
        await service.stop()


async def test_watch_and_policy_persist_watch_expiry_keeps_explicit_restriction(tmp_path):
    clock = [100.0]
    path = tmp_path / "webui"
    service = WebPushService(path, clock=lambda: clock[0])
    service.automatic_policy(True)
    assert service.arm_task(TASK, title=None, summary="Requested", conditional=False, confirmed=False)
    conditional = TaskIdentity(TASK.chat_id, TASK.generation, "conditional")
    expiring = TaskIdentity(TASK.chat_id, TASK.generation, "expiring")
    assert service.arm_task(conditional, title=None, summary="Private", conditional=True, confirmed=True)
    assert service.arm_task(expiring, title=None, summary=None, conditional=False, confirmed=False)

    restarted = WebPushService(path, clock=lambda: clock[0])
    assert restarted.automatic_policy() is True
    assert restarted.has_task_watch(TASK)
    settled = restarted.settle_task(TASK)
    assert settled and settled.requested and settled.summary == "Requested"
    assert restarted.settle_task(TASK) is None
    clock[0] += WATCH_TTL_SECONDS + 1
    assert not restarted.has_task_watch(expiring)
    assert not restarted.has_task_watch(conditional)
    settled = restarted.settle_task(conditional)
    assert settled and settled.conditional and not settled.requested and settled.summary is None


async def test_legacy_push_previews_stay_generic_until_device_reconciles(tmp_path):
    state = tmp_path / "webui"
    state.mkdir()
    with sqlite3.connect(state / "webpush.db") as conn:
        conn.execute("CREATE TABLE subscriptions (endpoint TEXT PRIMARY KEY, keys_json TEXT NOT NULL,"
                     " device_id TEXT, locale TEXT, previews INTEGER, enabled INTEGER, updated_at REAL)")
        conn.execute("INSERT INTO subscriptions VALUES (?, ?, 'phone', 'fr', 1, 1, 0)", (ENDPOINT, json.dumps(KEYS)))
    sent: list = []
    service = make_service(tmp_path, sent)
    service.start()
    try:
        assert service.status(ENDPOINT)["device"] == {"previews": True, "preview_synced": False}
        manager = service.notifications
        assert await manager.milestone(TASK, title="Secret", summary="Secret", milestone_id="old")
        await drain(service)
        assert sent[0][1]["body"] == notification_copy("fr", "milestone") and sent[0][1]["title"] == "nanobot"
        service.set_device_previews("phone", True)
        assert await manager.milestone(TASK, title="Secret", summary="Safe <think>private", milestone_id="after")
        await drain(service)
        assert sent[1][1]["body"] == "Safe" and sent[1][1]["title"] == "Secret"
    finally:
        await service.stop()
