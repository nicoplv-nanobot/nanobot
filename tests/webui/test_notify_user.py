import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.tools.context import (
    BACKGROUND_CHECK_META,
    RequestContext,
    ToolContext,
    current_request_context,
    request_context,
)
from nanobot.agent.tools.notify_user import NotifyUserTool
from nanobot.bus.delivery import CRON_REPORT_META, DELIVERY_RUN_META
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ToolsConfig
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronSchedule
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.session.manager import SessionManager
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.session.types import SESSION_TYPE_KEY, SessionType
from nanobot.webui.notifications import TaskIdentity, TaskOutcome
from nanobot.webui.webpush import WebPushService


@pytest.fixture
async def room(tmp_path):
    sessions = SessionManager(tmp_path / "workspace")
    key = "websocket:room"
    header = await sessions.state.get_header(key)
    await sessions.state.update_metadata(key, {"webui": True})
    context = RequestContext("websocket", "room", session_key=key, session_generation=header.generation, turn_id="turn")
    tool = NotifyUserTool.create(ToolContext(ToolsConfig(), str(sessions.workspace), sessions=sessions))
    yield sessions, context, tool


@pytest.fixture
async def service(tmp_path, monkeypatch):
    service = WebPushService(tmp_path / "webui", sender=lambda *_: pytest.fail("unexpected push"))
    monkeypatch.setattr(WebPushService, "instance", lambda: service)
    service.start()
    try:
        yield service
    finally:
        await service.stop()


def listen(service):
    offers = asyncio.Queue()
    manager = service.notifications

    async def send(connection, offer):
        manager.acknowledge(connection, {**offer, "device_id": "desktop", "status": "submitted"})
        offers.put_nowait(offer)

    manager.update_client(object(), {"device_id": "desktop", "browser": True, "previews": True}, send=send)
    return offers


async def test_live_only_early_watch_survives_milestones_and_fires_on_failure(room, service):
    _, ctx, tool = room
    offers = listen(service)
    task = TaskIdentity("room", ctx.session_generation, "turn")
    service.automatic_policy(True)
    with request_context(ctx):
        result = await tool.execute("on_stop", message="Task report")
        assert "scheduled for task completion if the WebUI stays connected" in result
        assert service.has_task_watch(task)
        for milestone in ("verified", "uploaded"):
            assert "Notification requested" in await tool.execute("now", "Step done", milestone_id=milestone)
        assert "already requested" in await tool.execute("now", "Changed summary", milestone_id="verified")
        assert service.has_task_watch(task)
    service.notifications.outcome(TaskOutcome(task, "failed"))
    notices = [await asyncio.wait_for(offers.get(), timeout=3) for _ in range(3)]
    assert len({notice["notice_id"] for notice in notices}) == 3
    assert sorted(notice["body"] for notice in notices) == ["Step done", "Step done", "Task report"]
    assert not service.has_task_watch(task)


async def test_unconfirmed_condition_blocks_automatic_alert_even_without_route(room, service):
    _, ctx, tool = room
    task = TaskIdentity("room", ctx.session_generation, "turn")
    service.automatic_policy(True)
    with request_context(ctx):
        assert "no delivery method" in await tool.execute("on_stop")
        assert "condition recorded" in await tool.execute("on_stop", only_if="build fails")
        assert "no delivery method" in await tool.execute("on_stop", only_if="build fails", condition_met=True)
        assert "condition recorded" in await tool.execute("on_stop", only_if="build fails", condition_met=False)
    settled = service.settle_task(task)
    assert settled is not None and settled.automatic and settled.conditional and not settled.requested


async def test_condition_can_be_confirmed_and_settled_task_cannot_be_rearmed(room, service):
    _, ctx, tool = room
    listen(service)
    task = TaskIdentity("room", ctx.session_generation, "turn")
    with request_context(ctx):
        await tool.execute("on_stop", only_if="build fails")
        assert not service.has_task_watch(task)
        assert "No milestone" in await tool.execute("now", "Build failed", milestone_id="build", only_if="build fails")
        assert "scheduled for task completion" in await tool.execute(
            "on_stop", "Build failed", only_if="build fails", condition_met=True,
        )
        assert service.has_task_watch(task)
        settled = service.settle_task(task)
        assert settled is not None and settled.conditional and settled.requested
        assert "already stopped" in await tool.execute("on_stop")


@pytest.mark.parametrize("changes", [
    {"channel": "telegram"},
    {"persist_session": False},
    {"log_content": False},
    {"session_generation": "stale"},
    {"session_generation": None},
    {"chat_id": "wrong"},
    {"chat_id": "not-saved", "session_key": "websocket:not-saved"},
    {"turn_id": None},
    {"metadata": {BACKGROUND_CHECK_META: True}},
    {"metadata": {INTERNAL_CONTINUATION_META: True}},
    {"metadata": {CRON_REPORT_META: True}},  # A cron result was injected into an unrelated turn.
    {"metadata": {"injected_event": "subagent_result", DELIVERY_RUN_META: "run", "subagent_state": "done"}},
])
async def test_noncurrent_or_restricted_context_never_reaches_gateway(room, monkeypatch, changes):
    _, ctx, tool = room
    gateway = MagicMock()
    monkeypatch.setattr(WebPushService, "instance", gateway)
    with request_context(replace(ctx, **changes)):
        assert (await tool.execute("on_stop")).is_error
    gateway.assert_not_called()


async def test_rejects_private_chat_and_ambiguous_requests(room, monkeypatch):
    sessions, ctx, tool = room
    gateway = MagicMock()
    monkeypatch.setattr(WebPushService, "instance", gateway)
    with request_context(ctx):
        assert (await tool.execute("now", "Reached milestone")).is_error
        assert (await tool.execute("now", milestone_id="checkpoint")).is_error
        assert (await tool.execute("on_stop", condition_met=True)).is_error
        assert (await tool.execute("on_stop", milestone_id="checkpoint")).is_error
        sessions.types.register(SessionType("private", needs_handle=False, public_history=False))
        await sessions.state.update_metadata(ctx.session_key, {SESSION_TYPE_KEY: "private"})
        assert (await tool.execute("on_stop")).is_error
    gateway.assert_not_called()


async def test_only_confirmed_cron_reporting_parent_can_notify(room, service):
    _, ctx, tool = room
    listen(service)
    metadata = {"injected_event": "subagent_result", DELIVERY_RUN_META: "check:123", "subagent_state": "done"}
    cron_ctx = replace(ctx, sender_id="subagent", metadata=metadata)
    with request_context(cron_ctx):
        assert (await tool.execute("on_stop", only_if="updates found", condition_met=True)).is_error
        assert (await tool.execute("now", "Routine report", milestone_id="report")).is_error
        assert (await tool.execute("now", "Routine report", milestone_id="report", only_if="found updates")).is_error
        assert "Notification requested" in await tool.execute(
            "now", "Updates found", milestone_id="report", only_if="updates found", condition_met=True,
        )
    with request_context(replace(cron_ctx, turn_id="another-reporting-turn")):
        assert "already requested" in await tool.execute(
            "now", "Updates found", milestone_id="a-new-id", only_if="updates found", condition_met=True,
        )
    assert not service.has_task_watch(TaskIdentity("room", ctx.session_generation, "turn"))


async def test_real_cron_parent_route_uses_run_identity(room, service, tmp_path):
    sessions, ctx, _ = room
    offers = listen(service)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron" / "jobs.json")
    job = cron.add_job(
        "Build check", CronSchedule(kind="every", every_ms=60_000), "Notify me only if the build fails",
        session_key=ctx.session_key, origin_channel=ctx.channel, origin_chat_id=ctx.chat_id,
    )
    provider = MagicMock(aclose=AsyncMock())
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    parent_calls = []

    async def reply(**kwargs):
        current = current_request_context()
        if current.metadata.get(BACKGROUND_CHECK_META):
            return LLMResponse(content="The build failed")
        assert current.sender_id == "subagent"
        parent_calls.append(kwargs["messages"][-1])
        if len(parent_calls) == 1:
            assert "Only the Saved task section can authorize an alert" in parent_calls[0]["content"]
            return LLMResponse(content=None, finish_reason="tool_calls", tool_calls=[ToolCallRequest(
                id="build-alert", name="notify_user", arguments={
                    "when": "now", "message": "The build failed", "milestone_id": "report",
                    "only_if": "the build fails", "condition_met": True,
                },
            )])
        return LLMResponse(content="The build failed")

    provider.chat_stream_with_retry = reply
    agent = make_agent_loop(
        workspace=sessions.workspace, session_manager=sessions, bus=bus, model="test-model",
        provider=provider, cron_service=cron,
    )
    try:
        async with asyncio.timeout(5):
            result = await run_bound_cron_job(job, agent=agent, cron=cron)
            await agent._dispatch_inbound(await bus.consume_inbound())
            offer = await offers.get()
            assert offer["body"] == "The build failed"
            while ctx.session_key in agent._pending_queues:
                await asyncio.sleep(0.01)
        assert len(parent_calls) == 2
        assert not await service.notifications.milestone(
            TaskIdentity("room", ctx.session_generation, f"cron-report:{result.run_id}"),
            milestone_id="report", title="", summary="Duplicate",
        )
    finally:
        await agent.aclose()
