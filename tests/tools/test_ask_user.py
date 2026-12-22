from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.tools.ask_user import AskUserTool
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import (
    RequestContext,
    ToolContext,
    request_context,
)
from nanobot.agent.tools.execution import execute_tool_calls
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.user_questions import (
    UserQuestionBroker,
    validate_ask_user_request,
)
from nanobot.config.schema import ToolsConfig
from nanobot.providers.base import ToolCallRequest

GOOD_REQUEST = {
    "questions": [
        {"id": "style", "question": "Which style?", "options": [
            {"label": "Dark", "description": "Dark theme"},
            {"label": "Light", "recommended": True},
        ]},
        {"id": "notes", "question": "Any extra notes?"},
    ]
}

GOOD_ANSWERS = [
    {"id": "style", "option_id": "o2"},
    {"id": "notes", "text": "done"},
]

SESSION_KEY = "websocket:42"
GENERATION = "gen-1"
TURN_ID = "turn-1"
CHAT_ID = "42"


def _questions():
    questions, error = validate_ask_user_request(GOOD_REQUEST)
    assert error is None and questions is not None
    return questions


async def _open(broker, **overrides):
    kwargs = dict(
        questions=_questions(),
        session_key=SESSION_KEY,
        generation=GENERATION,
        turn_id=TURN_ID,
        chat_id=CHAT_ID,
    )
    kwargs.update(overrides)
    return await broker.open(**kwargs)


async def _respond(broker, prompt_id, **overrides):
    kwargs = dict(
        action="submit",
        answers=[dict(a) for a in GOOD_ANSWERS],
        chat_id=CHAT_ID,
        turn_id=TURN_ID,
        session_key=SESSION_KEY,
        generation=GENERATION,
    )
    kwargs.update(overrides)
    return await broker.respond(prompt_id, **kwargs)


@pytest.fixture
def broker():
    return UserQuestionBroker()


# ---------------------------------------------------------------- validation


def test_validation_assigns_server_option_ids():
    questions = _questions()
    assert [o.id for o in questions[0].options] == ["o1", "o2"]
    assert questions[0].options[1].recommended is True
    assert questions[1].options == ()


@pytest.mark.parametrize("raw", [
    {},
    {"questions": []},
    {"questions": [{"id": "a", "question": "x"}] * 4},
    {"questions": [{"id": "Bad ID!", "question": "x"}]},
    {"questions": [{"id": "a", "question": "x", "options": [{"label": "one"}]}]},
    {"questions": [{"id": "a", "question": "x", "options": [
        {"label": "1", "recommended": True}, {"label": "2", "recommended": True}]}]},
    {"questions": [{"id": "a", "question": "  "}]},
    {"questions": [{"id": "a", "question": "x", "unknown": 1}]},
    {"questions": [{"id": "a", "question": "x", "options": [
        {"label": "1", "id": "evil"}, {"label": "2"}]}]},
    {"questions": [{"id": "a", "question": "x", "options": [
        {"label": "Same"}, {"label": "same"}]}]},
    {"questions": [{"id": "a", "question": "x"}, {"id": "a", "question": "y"}]},
    {"questions": [{"id": "a", "question": "x", "options": [
        {"label": "1"}, {"label": "2"}, {"label": "3"}, {"label": "4"}, {"label": "5"}]}]},
])
def test_validation_rejects_bad_shapes(raw):
    questions, error = validate_ask_user_request(raw)
    assert questions is None and error


# ------------------------------------------------------------------- broker


async def test_broker_round_trip_and_snapshot(broker):
    pending, error = await _open(broker)
    assert error is None and pending is not None
    snapshot = broker.snapshot_for(SESSION_KEY, GENERATION)
    assert snapshot["prompt_id"] == pending.prompt_id
    assert snapshot["turn_id"] == TURN_ID
    assert snapshot["questions"][0]["options"][0]["id"] == "o1"
    assert snapshot["questions"][0]["options"][1]["recommended"] is True

    result = await _respond(broker, pending.prompt_id)
    assert result.kind == "accepted" and result.outcome == "answered"
    outcome = await asyncio.wait_for(asyncio.shield(pending.future), 2)
    assert outcome["status"] == "answered"
    assert outcome["answers"][0] == {"id": "style", "kind": "option", "label": "Light"}
    assert outcome["answers"][1] == {"id": "notes", "kind": "text", "text": "done"}
    assert broker.snapshot_for(SESSION_KEY, GENERATION) is None
    assert broker.pending_for(pending.prompt_id) is None


async def test_broker_rejects_second_pending_same_generation(broker):
    pending, error = await _open(broker)
    assert error is None
    second, error = await _open(broker)
    assert second is None and "already waiting" in error
    assert await broker.cancel(pending.prompt_id) is True
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(asyncio.shield(pending.future), 2)


async def test_broker_mismatched_identity_is_not_found(broker):
    pending, _ = await _open(broker)
    assert (await _respond(broker, pending.prompt_id, chat_id="other")).kind == "not_found"
    assert (await _respond(broker, pending.prompt_id, turn_id="other")).kind == "not_found"
    assert (await _respond(broker, pending.prompt_id, generation="gen-2")).kind == "not_found"
    assert (await _respond(broker, pending.prompt_id, session_key="websocket:99")).kind == "not_found"
    assert (await _respond(broker, "no-such-prompt")).kind == "not_found"
    assert broker.pending_for(pending.prompt_id) is not None
    await broker.cancel(pending.prompt_id)


async def test_broker_duplicate_after_close_is_conflict(broker):
    pending, _ = await _open(broker)
    assert (await _respond(broker, pending.prompt_id)).kind == "accepted"
    await asyncio.wait_for(asyncio.shield(pending.future), 2)
    assert (await _respond(broker, pending.prompt_id)).kind == "conflict"


async def test_broker_dismiss(broker):
    pending, _ = await _open(broker)
    result = await _respond(broker, pending.prompt_id, action="dismiss", answers=None)
    assert result.kind == "accepted" and result.outcome == "dismissed"
    outcome = await asyncio.wait_for(asyncio.shield(pending.future), 2)
    assert outcome == {"status": "dismissed"}
    assert (await _respond(broker, pending.prompt_id, action="dismiss", answers=None)).kind == "conflict"


async def test_broker_dismiss_with_answers_is_invalid(broker):
    pending, _ = await _open(broker)
    result = await _respond(broker, pending.prompt_id, action="dismiss", answers=GOOD_ANSWERS)
    assert result.kind == "invalid"
    assert broker.pending_for(pending.prompt_id) is not None
    await broker.cancel(pending.prompt_id)


async def test_broker_invalid_answers_keep_pending(broker):
    pending, _ = await _open(broker)
    bad = [
        [{"id": "style", "option_id": "o9"}, {"id": "notes", "text": "x"}],
        [{"id": "style", "option_id": "o1"}],
        [{"id": "style", "option_id": "o1", "text": "x"}, {"id": "notes", "text": "y"}],
        [{"id": "style", "text": "x" * 2001}, {"id": "notes", "text": "y"}],
        [{"id": "unknown", "option_id": "o1"}, {"id": "notes", "text": "y"}],
        [{"id": "style", "option_id": "o1"}, {"id": "style", "text": "y"}],
    ]
    for answers in bad:
        result = await _respond(broker, pending.prompt_id, answers=answers)
        assert result.kind == "invalid", answers
    assert broker.pending_for(pending.prompt_id) is not None
    await broker.cancel(pending.prompt_id)


async def test_broker_prompt_has_no_timeout():
    broker = UserQuestionBroker()
    pending, _ = await _open(broker)
    await asyncio.sleep(0.05)
    # No deadline: the prompt stays open until answered or dismissed.
    assert broker.pending_for(pending.prompt_id) is not None
    assert broker.snapshot_for(SESSION_KEY, GENERATION) is not None
    assert (await _respond(broker, pending.prompt_id)).kind == "accepted"
    outcome = await asyncio.wait_for(asyncio.shield(pending.future), 2)
    assert outcome["status"] == "answered"


async def test_broker_open_and_close_listeners(broker):
    opened, closed = [], []
    broker.register_open_listener(lambda p: opened.append(p.prompt_id) or asyncio.sleep(0))
    broker.register_close_listener(lambda p, outcome: closed.append((p.prompt_id, outcome)) or asyncio.sleep(0))
    pending, _ = await _open(broker)
    await _respond(broker, pending.prompt_id)
    await asyncio.sleep(0)
    assert opened == [pending.prompt_id]
    assert closed == [(pending.prompt_id, "answered")]


async def test_broker_delivery_check():
    broker = UserQuestionBroker()
    assert broker.has_delivery(CHAT_ID) is False
    broker.set_delivery_check(lambda chat_id: chat_id == CHAT_ID)
    assert broker.has_delivery(CHAT_ID) is True
    assert broker.has_delivery("other") is False


# --------------------------------------------------------------------- tool


def _make_tool(broker, *, delivery=True):
    bus = SimpleNamespace(user_questions=broker)
    broker.set_delivery_check(lambda chat_id: delivery)
    return AskUserTool.create(ToolContext(config=ToolsConfig(), workspace="/tmp", bus=bus))


def _request_context(**overrides):
    kwargs = dict(
        channel="websocket",
        chat_id=CHAT_ID,
        session_key=SESSION_KEY,
        session_generation=GENERATION,
        turn_id=TURN_ID,
        metadata={"ask_user_v1": True},
    )
    kwargs.update(overrides)
    return RequestContext(**kwargs)


async def test_tool_returns_normalized_answers():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    with request_context(_request_context()):
        task = asyncio.create_task(tool.execute(questions=GOOD_REQUEST["questions"]))
        await asyncio.sleep(0.03)
        snapshot = broker.snapshot_for(SESSION_KEY, GENERATION)
        assert snapshot is not None
        result = await _respond(broker, snapshot["prompt_id"])
        assert result.kind == "accepted"
        payload = await asyncio.wait_for(task, 2)
    assert isinstance(payload, str)
    data = json.loads(payload)
    assert data["status"] == "answered"
    assert data["answers"][0]["label"] == "Light"


async def test_tool_rejects_without_opt_in():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    with request_context(_request_context(metadata={})):
        result = await tool.execute(questions=GOOD_REQUEST["questions"])
    assert isinstance(result, ToolResult) and result.is_error
    assert broker.snapshot_for(SESSION_KEY, GENERATION) is None


async def test_tool_rejects_without_context_or_broker():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    result = await tool.execute(questions=GOOD_REQUEST["questions"])
    assert isinstance(result, ToolResult) and result.is_error

    no_broker = AskUserTool()
    with request_context(_request_context()):
        result = await no_broker.execute(questions=GOOD_REQUEST["questions"])
    assert isinstance(result, ToolResult) and result.is_error


async def test_tool_rejects_without_delivery():
    broker = UserQuestionBroker()
    tool = _make_tool(broker, delivery=False)
    with request_context(_request_context()):
        result = await tool.execute(questions=GOOD_REQUEST["questions"])
    assert isinstance(result, ToolResult) and result.is_error
    assert "attached" in str(result)


async def test_tool_invalid_request_returns_error():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    with request_context(_request_context()):
        result = await tool.execute(questions=[])
    assert isinstance(result, ToolResult) and result.is_error
    assert broker.snapshot_for(SESSION_KEY, GENERATION) is None


async def test_tool_cancellation_cancels_broker_prompt():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    with request_context(_request_context()):
        task = asyncio.create_task(tool.execute(questions=GOOD_REQUEST["questions"]))
        await asyncio.sleep(0.03)
        assert broker.snapshot_for(SESSION_KEY, GENERATION) is not None
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert broker.snapshot_for(SESSION_KEY, GENERATION) is None


async def test_tool_waits_until_answered_without_timeout():
    broker = UserQuestionBroker()
    tool = _make_tool(broker)
    with request_context(_request_context()):
        task = asyncio.create_task(tool.execute(questions=GOOD_REQUEST["questions"]))
        await asyncio.sleep(0.03)
        assert not task.done()
        snapshot = broker.snapshot_for(SESSION_KEY, GENERATION)
        assert snapshot is not None
        assert "expires_at_ms" not in snapshot
        result = await _respond(broker, snapshot["prompt_id"])
        assert result.kind == "accepted"
        payload = await asyncio.wait_for(task, 2)
    assert json.loads(payload)["status"] == "answered"


def test_tool_metadata_exclusive():
    tool = AskUserTool()
    assert tool.name == "ask_user"
    assert tool.exclusive is True
    assert tool.concurrency_safe is False


# ------------------------------------------------------------- execution guard


class _SiblingTool(Tool):
    def __init__(self):
        self.calls = 0

    @property
    def name(self):
        return "sibling"

    @property
    def description(self):
        return "sibling"

    @property
    def parameters(self):
        return {"type": "object", "properties": {}}

    async def execute(self, **kwargs):
        self.calls += 1
        return "sibling-result"


def _registry():
    registry = ToolRegistry()
    registry.register(AskUserTool())
    sibling = _SiblingTool()
    registry.register(sibling)
    return registry, sibling


async def _run(registry, calls, **kwargs):
    settled = []
    await execute_tool_calls(
        registry, calls, concurrent=kwargs.pop("concurrent", False),
        external_lookup_counts={}, workspace_violation_counts={}, hook=AgentHook(),
        context=AgentHookContext(iteration=0, messages=[]),
        on_settled=AsyncMock(side_effect=settled.extend),
    )
    return settled


async def test_execution_guard_rejects_ask_user_with_siblings():
    registry, sibling = _registry()
    settled = await _run(registry, [
        ToolCallRequest(id="1", name="ask_user", arguments={"questions": GOOD_REQUEST["questions"]}),
        ToolCallRequest(id="2", name="sibling", arguments={}),
    ])
    assert all("must be called alone" in c.result for c in settled)
    assert sibling.calls == 0


async def test_execution_guard_rejects_double_ask_user():
    registry, sibling = _registry()
    settled = await _run(registry, [
        ToolCallRequest(id="1", name="ask_user", arguments={}),
        ToolCallRequest(id="2", name="ask_user", arguments={}),
    ])
    assert all("must be called alone" in c.result for c in settled)
    assert all(c.event["status"] == "error" for c in settled)
