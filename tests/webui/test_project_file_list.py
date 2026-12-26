from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request, Response

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
    default_workspace_scope,
)
from nanobot.session.manager import Session
from nanobot.session.types import SESSION_TYPE_KEY
from nanobot.webui import project_file_list
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.project_file_list import project_file_list_payload


def test_list_is_shallow_sorted_and_metadata_only(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / "z-dir" / "nested").mkdir(parents=True)
    empty = tmp_path / "empty"
    empty.mkdir()
    (tmp_path / "b.txt").write_text("not returned")
    (tmp_path / "A.txt").write_text("also not returned")
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    with monkeypatch.context() as mp:
        mp.setattr("builtins.open", lambda *a, **k: pytest.fail("opened file contents"))
        assert project_file_list_payload(None, scope=scope) == {
            "project_path": str(tmp_path.resolve()),
            "path": ".",
            "entries": [
                {"name": "empty", "path": "empty", "kind": "directory"},
                {"name": "z-dir", "path": "z-dir", "kind": "directory"},
                {"name": "A.txt", "path": "A.txt", "kind": "file"},
                {"name": "b.txt", "path": "b.txt", "kind": "file"},
            ],
            "truncated": False,
        }
        assert project_file_list_payload("empty", scope=scope)["entries"] == []
        assert project_file_list_payload("z-dir", scope=scope)["entries"] == [
            {"name": "nested", "path": "z-dir/nested", "kind": "directory"},
        ]
    empty.rmdir()
    for path in ("empty", "b.txt", "b.txt/child"):
        with pytest.raises(WorkspaceScopeError) as error:
            project_file_list_payload(path, scope=scope)
        assert error.value.status == 404


@pytest.mark.parametrize("restricted", [True, False])
def test_links_do_not_expose_outside_names(tmp_path: Path, create_symlink, restricted: bool) -> None:
    project = tmp_path / "project"
    project.mkdir()
    outside = tmp_path / "external"
    outside.mkdir()
    (outside / "external.txt").touch()
    (project / "src").mkdir()
    (project / "src" / "main.py").touch()
    create_symlink(project / "external-link", outside, target_is_directory=True)
    create_symlink(project / "file-link", outside / "external.txt")
    create_symlink(project / "alias", project / "src", target_is_directory=True)
    create_symlink(project / "dangling", project / "missing", target_is_directory=True)
    scope = default_workspace_scope(project, restrict_to_workspace=restricted)

    assert project_file_list_payload(".", scope=scope)["entries"] == [
        {"name": "src", "path": "src", "kind": "directory"},
    ]
    alias = project_file_list_payload("alias", scope=scope)
    assert alias["path"] == "src"
    assert alias["entries"] == [{"name": "main.py", "path": "src/main.py", "kind": "file"}]
    for path in ("external-link", "external-link/missing", "file-link", "../external", str(outside), "C:/external"):
        with pytest.raises(WorkspaceScopeError) as error:
            project_file_list_payload(path, scope=scope)
        assert error.value.status == 403
        assert str(outside) not in str(error.value)


def test_response_entry_cap(tmp_path: Path) -> None:
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    for i in range(project_file_list.MAX_FILE_LIST_ENTRIES):
        (tmp_path / f"file-{i:04d}").touch()
    assert project_file_list_payload(".", scope=scope)["truncated"] is False
    (tmp_path / "one-more").touch()
    listing = project_file_list_payload(".", scope=scope)
    assert listing["truncated"] is True
    assert len(listing["entries"]) == project_file_list.MAX_FILE_LIST_ENTRIES


def test_scan_is_bounded_even_if_entries_are_skipped(tmp_path: Path, monkeypatch) -> None:
    for i in range(10):
        (tmp_path / str(i)).touch()
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    inspected = []

    def skip(item):
        inspected.append(item.name)
        return None

    monkeypatch.setattr(project_file_list, "MAX_FILE_LIST_SCAN", 4)
    monkeypatch.setattr(project_file_list, "_entry_kind", skip)
    listing = project_file_list_payload(".", scope=scope)
    assert listing["entries"] == []
    assert listing["truncated"] is True
    assert len(inspected) == 4


@pytest.fixture
async def file_list_gateway(tmp_path, history, monkeypatch):
    monkeypatch.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui-state")
    default = tmp_path / "default"
    default.mkdir()
    (default / "default.txt").touch()
    gateway = build_gateway_services(
        config=WebSocketConfig(enabled=True, path="/ws"),
        bus=MessageBus(),
        session_manager=history.sessions,
        static_dist_path=None,
        workspace_path=default,
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    token = gateway.tokens.issue_api_token(300)

    async def get(key: str, query: str = "", *, authorized: bool = True) -> Response:
        request = Request(
            f"/api/sessions/{quote(key, safe='')}/file-list{query}",
            Headers({"Authorization": f"Bearer {token}"}) if authorized else Headers(),
        )
        response = await gateway.http.dispatch(SimpleNamespace(remote_address=("127.0.0.1", 1234)), request)
        assert isinstance(response, Response)
        assert response.headers["Cache-Control"] == "no-store"
        return response

    return gateway, get


async def test_route_uses_each_session_scope_and_preserves_literal_path(tmp_path, history, file_list_gateway) -> None:
    _, get = file_list_gateway
    for label, mode in (("first", "restricted"), ("second", "full")):
        project = (tmp_path / label).resolve()
        branch = project / "notes %26 #draft"
        branch.mkdir(parents=True)
        (branch / f"{label}.txt").touch()
        history.sessions.save(Session(key=f"websocket:{label}", metadata={
            WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(project), "access_mode": mode},
        }))
    branch_path = quote("notes %26 #draft", safe="")
    for label, other in (("first", "second"), ("second", "first")):
        query = f"?path={branch_path}&project_path={quote(str(tmp_path / other), safe='')}"
        resp = await get(f"websocket:{label}", query)
        assert resp.status_code == 200
        assert json.loads(resp.body) == {
            "project_path": str((tmp_path / label).resolve()),
            "path": "notes %26 #draft",
            "entries": [{"name": f"{label}.txt", "path": f"notes %26 #draft/{label}.txt", "kind": "file"}],
            "truncated": False,
        }


async def test_route_requires_live_eligible_session(tmp_path, history, file_list_gateway) -> None:
    gateway, get = file_list_gateway
    for key in ("websocket:existing", "telegram:external", "websocket:private"):
        metadata = {SESSION_TYPE_KEY: "internal"} if key.endswith(":private") else {}
        history.sessions.save(Session(key=key, metadata=metadata))

    assert (await get("websocket:existing", authorized=False)).status_code == 401
    assert (await get("invalid/key")).status_code == 400
    for key in ("telegram:external", "websocket:private", "websocket:unknown"):
        assert (await get(key)).status_code == 404

    existing = await get("websocket:existing")
    assert existing.status_code == 200  # A real legacy session uses its default project.
    assert json.loads(existing.body)["entries"][0]["name"] == "default.txt"
    assert (await get("websocket:existing", "?path=%00")).status_code == 400
    assert (await get("websocket:existing", "?path=" + "a" * 4097)).status_code == 400
    assert (await get("websocket:existing", "?path=missing")).status_code == 404

    draft = default_workspace_scope(tmp_path / "default", restrict_to_workspace=True)
    await gateway.workspaces.stage_scope("draft", draft)
    assert (await get("websocket:draft")).status_code == 200
    assert gateway.workspaces.discard_draft_scope("websocket:draft")
    assert (await get("websocket:draft")).status_code == 404

    await history.sessions.state.register_transient("websocket:temporary")
    assert (await get("websocket:temporary")).status_code == 404
    await history.sessions.state.delete("websocket:existing")
    assert (await get("websocket:existing")).status_code == 404


async def test_route_does_not_fall_back_for_lost_project(tmp_path, history, file_list_gateway, create_symlink) -> None:
    _, get = file_list_gateway
    project = (tmp_path / "original").resolve()
    project.mkdir()
    history.sessions.save(Session(key="websocket:original", metadata={
        WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(project), "access_mode": "restricted"},
    }))
    history.sessions.save(Session(key="websocket:malformed", metadata={WORKSPACE_SCOPE_METADATA_KEY: {}}))
    history.sessions.save(Session(key="websocket:legacy"))
    assert (await get("websocket:original")).status_code == 200
    assert (await get("websocket:malformed")).status_code == 404

    project.rmdir()
    assert (await get("websocket:original")).status_code == 404
    create_symlink(project, tmp_path / "default", target_is_directory=True)
    response = await get("websocket:original")
    assert response.status_code == 404
    assert b"default.txt" not in response.body

    assert (await get("websocket:legacy")).status_code == 200
    default = tmp_path / "default"
    default.rename(tmp_path / "relocated-default")
    other = tmp_path / "other"
    other.mkdir()
    create_symlink(default, other, target_is_directory=True)
    assert (await get("websocket:legacy")).status_code == 404
