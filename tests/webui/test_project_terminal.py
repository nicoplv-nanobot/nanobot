from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request
from websockets.protocol import State

from nanobot.webui.project_terminal import ProjectTerminal

ORIGIN = "https://example.test"
WS_URL = "wss://example.test/ws"
KEY = "websocket:chat"


def _request(origin=ORIGIN):
    return Request("/api/terminal", Headers({"Origin": origin}))


@pytest.fixture
def terminal(tmp_path, monkeypatch):
    protected = tmp_path / "gateway-state"
    protected.mkdir()
    root = tmp_path / "project"
    root.mkdir()
    runtime = SimpleNamespace(project_mount=Mock(), serve=AsyncMock())
    monkeypatch.setattr("nanobot.webui.project_terminal.ProjectTerminalRuntime.from_env", lambda: runtime)
    workspaces = SimpleNamespace(existing_scope_for_session_key=Mock(return_value=SimpleNamespace(project_path=root)))
    manager = ProjectTerminal(workspaces, protected_paths=(protected,))
    return manager, workspaces, protected


def _connection(origin=ORIGIN):
    return Mock(request=_request(origin), state=State.OPEN, close=AsyncMock(), wait_closed=AsyncMock())


def test_terminal_ticket_is_same_origin_single_use_and_webui_bound(terminal):
    manager, _, _ = terminal
    owner = _connection()
    endpoint = _connection()
    endpoint.respond.side_effect = lambda status, message: status
    assert manager.issue(_connection("https://other.test"), KEY, WS_URL).status_code == 403
    grant = manager.issue(owner, KEY, WS_URL)
    assert grant.status_code == 200
    query = {"token": [grant.result["token"]]}
    assert manager.authorize(endpoint, _request(), query, set()) == 403
    assert manager.authorize(endpoint, _request("https://other.test"), query, {owner}) == 403
    assert manager.authorize(endpoint, _request(), query, {owner}) is None
    assert manager.authorize(endpoint, _request(), query, {owner}) == 403


def test_terminal_availability_checks_scope_without_issuing_a_ticket(terminal):
    manager, workspaces, protected = terminal
    owner = _connection()
    runtime = manager.runtime
    assert manager.available(owner, KEY, WS_URL)
    runtime.project_mount.assert_called_once()
    assert not manager._tickets

    assert not manager.available(_connection("https://other.test"), KEY, WS_URL)
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected)
    assert not manager.available(owner, KEY, WS_URL)
    workspaces.existing_scope_for_session_key.return_value = None
    assert not manager.available(owner, KEY, WS_URL)
    runtime.project_mount.assert_called_once()
    runtime.serve.assert_not_awaited()


def test_terminal_does_not_mount_gateway_state_or_unknown_sessions(terminal):
    manager, workspaces, protected = terminal
    owner = _connection()
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected.parent)
    assert manager.issue(owner, KEY, WS_URL).status_code == 403
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected)
    assert manager.issue(owner, KEY, WS_URL).status_code == 403
    workspaces.existing_scope_for_session_key.return_value = None
    assert manager.issue(owner, KEY, WS_URL).status_code == 404
    manager.runtime.project_mount.assert_not_called()


@pytest.mark.asyncio
async def test_terminal_scope_is_revalidated_before_start(terminal):
    manager, workspaces, protected = terminal
    owner, endpoint = _connection(), _connection()
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected)
    await manager.serve(endpoint)
    endpoint.close.assert_awaited_once()
    manager.runtime.serve.assert_not_awaited()
