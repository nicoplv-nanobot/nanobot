from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request
from websockets.protocol import State

from nanobot.execution.project_terminal import ProjectTerminalRuntime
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
    projects_root = tmp_path / "projects"
    root = projects_root / "demo"
    root.mkdir(parents=True)
    default_workspace = protected / "workspace"
    default_workspace.mkdir()
    runtime = ProjectTerminalRuntime(
        Path("/usr/bin/docker"), projects_root, Path("/host/projects"), "image", 1000, 1000,
        default_workspace, Path("/host/.nanobot/workspace"),
    )
    monkeypatch.setattr(ProjectTerminalRuntime, "serve", AsyncMock())
    monkeypatch.setattr("nanobot.webui.project_terminal.ProjectTerminalRuntime.from_env", lambda: runtime)
    workspaces = SimpleNamespace(existing_scope_for_session_key=Mock(return_value=SimpleNamespace(project_path=root)))
    manager = ProjectTerminal(
        workspaces, protected_paths=(protected,), default_workspace=default_workspace,
    )
    return manager, workspaces, protected, default_workspace, projects_root


def _connection(origin=ORIGIN):
    return Mock(request=_request(origin), state=State.OPEN, close=AsyncMock(), wait_closed=AsyncMock())


def test_terminal_ticket_is_same_origin_single_use_and_webui_bound(terminal):
    manager, _, _, _, _ = terminal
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


def test_terminal_availability_does_not_issue_a_ticket(terminal):
    manager, _, _, _, _ = terminal
    owner = _connection()
    runtime = manager.runtime
    assert manager.available(owner, KEY, WS_URL)
    assert not manager._tickets

    assert not manager.available(_connection("https://other.test"), KEY, WS_URL)
    runtime.serve.assert_not_awaited()


@pytest.mark.parametrize("scope_path", ("protected", "parent", None))
@pytest.mark.asyncio
async def test_terminal_uses_projects_when_session_has_no_supported_directory(terminal, scope_path):
    manager, workspaces, protected, _, projects = terminal
    owner, endpoint = _connection(), _connection()
    path = {"protected": protected, "parent": protected.parent}.get(scope_path)
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=path) if path else None
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    await manager.serve(endpoint)
    manager.runtime.serve.assert_awaited_once_with(endpoint, projects)


@pytest.mark.asyncio
async def test_terminal_scope_is_revalidated_before_start(terminal):
    manager, workspaces, protected, _, _ = terminal
    owner, endpoint = _connection(), _connection()
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected)
    await manager.serve(endpoint)
    endpoint.close.assert_awaited_once()
    manager.runtime.serve.assert_not_awaited()


@pytest.mark.asyncio
async def test_default_chat_terminal_serves_workspace(terminal):
    manager, workspaces, protected, default_workspace, _ = terminal
    owner, endpoint = _connection(), _connection()
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=default_workspace)
    assert manager.available(owner, KEY, WS_URL)
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    await manager.serve(endpoint)
    manager.runtime.serve.assert_awaited_once_with(endpoint, default_workspace)
    assert not (protected.parent / "scratch").exists()


def test_project_terminal_fails_closed_when_either_root_overlaps_protected_state(terminal):
    manager, _, protected, workspace, projects = terminal
    owner = _connection()
    for private in (workspace / "gateway.json", projects / "gateway-state", protected.parent):
        manager._protected = (protected, private)
        for session in (KEY, None):
            assert not manager.available(owner, session, WS_URL)
            assert manager.issue(owner, session, WS_URL).status_code == 403


@pytest.mark.asyncio
async def test_terminal_without_session_starts_in_projects(terminal):
    manager, workspaces, _, _, projects = terminal
    owner, endpoint = _connection(), _connection()
    assert manager.available(owner, None, WS_URL)
    assert not manager.available(_connection("https://other.test"), None, WS_URL)
    ticket = manager.issue(owner, None, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    await manager.serve(endpoint)
    manager.runtime.serve.assert_awaited_once_with(endpoint, projects)
    workspaces.existing_scope_for_session_key.assert_not_called()
