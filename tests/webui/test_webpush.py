from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path

import pytest

from nanobot.webui.webpush import WebPushService, preview_excerpt

ENDPOINT = "https://fcm.googleapis.com/fcm/send/1"
OTHER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/2"
KEYS = {"p256dh": base64.urlsafe_b64encode(b"\x04" + bytes(64)).decode(),
        "auth": base64.urlsafe_b64encode(bytes(16)).decode()}


def make_service(tmp_path: Path, sent: list) -> WebPushService:
    def sender(info, payload, private_pem, claims):
        sent.append((info, json.loads(payload)))
        return 201

    return WebPushService(tmp_path / "webui", sender=sender)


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
        assert svc.arm_watch("chat-1") is False
        svc.subscribe(endpoint=ENDPOINT, keys=KEYS, device_id="phone")
        assert svc.arm_watch("chat-1", turn_id="turn-1") is True
        assert svc.has_watch("chat-1")
        assert await svc.on_turn_end("chat-1", turn_id="turn-1", outcome="completed", answer_text="All done.") is True
        assert not svc.has_watch("chat-1")
        assert await svc.on_turn_end("chat-1", turn_id="turn-2", outcome="completed", answer_text="Again.") is False
        await asyncio.sleep(0.2)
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
        svc.arm_watch("chat-1", turn_id="turn-1")
        assert await svc.on_turn_end("chat-1", turn_id="turn-other", outcome="completed") is False
        assert await svc.on_turn_end("chat-1", outcome="completed") is False
        assert svc.has_watch("chat-1")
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
        assert await svc.notify_now("chat-1", title="Build", body="Failed.", milestone_id="m1") is True
        assert await svc.notify_now("chat-1", title="Build", body="Failed.", milestone_id="m1") is False
        await asyncio.sleep(0.2)
        assert len(sent) == 1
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
        await svc.notify_now("chat-1", title="T", body="B")
        await asyncio.sleep(0.2)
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
        await svc.notify_now("chat-1", title="T", body="B")
        await asyncio.sleep(0.2)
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
        assert await service.notify_now("chat-1", title="Private title", body="Private body")
        assert await service.send_test(ENDPOINT) == 201  # Drain the previous message.
        assert sent[0][1]["title"] == "nanobot"
        assert sent[0][1]["body"] == "New task update"
    finally:
        await service.stop()

