import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from nanobot.execution.project_terminal import ProjectTerminalRuntime, _size


@pytest.fixture
def runtime(tmp_path):
    projects = tmp_path / "projects"
    (projects / "demo" / "subdir").mkdir(parents=True)
    workspace = tmp_path / ".nanobot" / "workspace"
    workspace.mkdir(parents=True)
    return ProjectTerminalRuntime(
        Path("/usr/bin/docker"), projects, Path("/host/projects"), "image", 1000, 1000,
        workspace, Path("/host/.nanobot/workspace"),
    )


def test_terminal_mounts_only_projects_and_workspace(runtime, tmp_path):
    root = runtime.local_root
    private_tmp = tmp_path / "tmp"
    private_tmp.mkdir()
    for invalid in (tmp_path, root / "demo" / "subdir", private_tmp):
        with pytest.raises(ValueError):
            runtime.create_argv("terminal", invalid)
    argv = runtime.create_argv("terminal", root / "demo")
    assert [argv[i + 1] for i, arg in enumerate(argv) if arg == "--mount"] == [
        "type=bind,src=/host/projects,dst=/terminal/projects,bind-recursive=disabled",
        "type=bind,src=/host/.nanobot/workspace,dst=/terminal/workspace,bind-recursive=disabled",
    ]
    assert argv[argv.index("-w") + 1] == "/terminal/projects/demo"
    projects_argv = runtime.create_argv("terminal", root)
    assert projects_argv[projects_argv.index("-w") + 1] == "/terminal/projects"
    default_argv = runtime.create_argv("terminal", runtime.workspace_local)
    assert default_argv[default_argv.index("-w") + 1] == "/terminal/workspace"
    assert argv[argv.index("--user") + 1] == "1000:1000"
    assert {"--network=none", "--cap-drop=ALL", "--read-only", "--pull=never", "--log-driver=none"} <= set(argv)
    assert "--security-opt=no-new-privileges" in argv


@pytest.mark.parametrize("value", ['{"cols":true,"rows":100}', '{"cols":80,"rows":251}', '[]', 'a', ' ' * 101])
def test_untrusted_resize_is_bounded(value):
    assert _size(value) is None
    assert _size('{"cols":120,"rows":40}') == (120, 40)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux PTY runtime")
@pytest.mark.asyncio
async def test_owner_disconnect_does_not_interrupt_terminal_removal(runtime, monkeypatch):
    project = runtime.local_root / "demo"
    rm_started, finish_rm, removed = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def control(argv):
        if "rm" in argv:
            rm_started.set()
            await finish_rm.wait()
            removed.set()
        return 0

    class ClosedSocket:
        async def __aiter__(self):
            for message in ():
                yield message

    monkeypatch.setattr(ProjectTerminalRuntime, "_control", staticmethod(control))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=SimpleNamespace(
        wait=asyncio.Event().wait, returncode=0,
    )))
    running = asyncio.create_task(runtime.serve(ClosedSocket(), project))
    try:
        await asyncio.wait_for(rm_started.wait(), 2)
        running.cancel()
        await asyncio.sleep(0)
        assert not running.done()
        finish_rm.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(running, 2)
        assert removed.is_set()
    finally:
        finish_rm.set()
        if not running.done():
            await asyncio.gather(running, return_exceptions=True)


def test_terminal_revalidates_both_roots_before_building_docker_args(runtime, tmp_path):
    runtime.workspace_local.rmdir()
    private = tmp_path / "private"
    private.mkdir()
    runtime.workspace_local.symlink_to(private, target_is_directory=True)
    with pytest.raises(ValueError):
        runtime.create_argv("terminal", runtime.local_root / "demo")
