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
    projects_root = tmp_path / "projects"
    scratch = projects_root / "scratch"
    scratch.mkdir(parents=True)
    default_workspace = tmp_path / "default-workspace"
    default_workspace.mkdir()

    def _project_mount(path):
        if path not in (root, scratch):
            raise ValueError("not a mapped project")

    runtime = SimpleNamespace(
        project_mount=Mock(side_effect=_project_mount), serve=AsyncMock(), scratch_root=lambda: scratch,
    )
    monkeypatch.setattr("nanobot.webui.project_terminal.ProjectTerminalRuntime.from_env", lambda: runtime)
    workspaces = SimpleNamespace(existing_scope_for_session_key=Mock(return_value=SimpleNamespace(project_path=root)))
    manager = ProjectTerminal(
        workspaces, protected_paths=(protected,), default_workspace=default_workspace,
    )
    return manager, workspaces, protected, default_workspace, scratch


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


def test_terminal_availability_checks_scope_without_issuing_a_ticket(terminal):
    manager, workspaces, protected, _, _ = terminal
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
    manager, workspaces, protected, _, _ = terminal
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
    manager, workspaces, protected, _, _ = terminal
    owner, endpoint = _connection(), _connection()
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=protected)
    await manager.serve(endpoint)
    endpoint.close.assert_awaited_once()
    manager.runtime.serve.assert_not_awaited()


def test_default_chat_terminal_uses_dedicated_scratch_folder(terminal):
    manager, workspaces, _, default_workspace, scratch = terminal
    owner = _connection()
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=default_workspace)
    assert manager.available(owner, KEY, WS_URL)
    manager.runtime.project_mount.assert_called_with(scratch)
    assert manager.issue(owner, KEY, WS_URL).status_code == 200
    assert manager._tickets and next(iter(manager._tickets.values())).project == scratch


@pytest.mark.asyncio
async def test_default_chat_terminal_serves_scratch_folder(terminal):
    manager, workspaces, _, default_workspace, scratch = terminal
    owner, endpoint = _connection(), _connection()
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=default_workspace)
    ticket = manager.issue(owner, KEY, WS_URL).result["token"]
    assert manager.authorize(endpoint, endpoint.request, {"token": [ticket]}, {owner}) is None
    await manager.serve(endpoint)
    manager.runtime.serve.assert_awaited_once_with(endpoint, scratch)


def test_default_chat_terminal_unavailable_when_scratch_folder_missing(terminal):
    manager, workspaces, _, default_workspace, scratch = terminal
    owner = _connection()
    workspaces.existing_scope_for_session_key.return_value = SimpleNamespace(project_path=default_workspace)
    manager.runtime.scratch_root = lambda: scratch.parent / "missing-scratch"
    assert not manager.available(owner, KEY, WS_URL)
    assert manager.issue(owner, KEY, WS_URL).status_code == 403
