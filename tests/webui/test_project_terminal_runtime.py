import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from nanobot.execution.project_terminal import ProjectTerminalRuntime, _size


def test_terminal_only_mounts_the_configured_project(tmp_path):
    root = tmp_path / "projects"
    project = root / "demo"
    nested = project / "subdir"
    nested.mkdir(parents=True)
    runtime = ProjectTerminalRuntime(Path("/usr/bin/docker"), root, Path("/host/projects"), "image", 1000, 1000)
    with pytest.raises(ValueError):
        runtime.create_argv("terminal", root)
    with pytest.raises(ValueError):
        runtime.create_argv("terminal", tmp_path)
    with pytest.raises(ValueError):
        runtime.create_argv("terminal", nested)
    argv = runtime.create_argv("terminal", project)
    assert argv.count("--mount") == 1
    assert argv[argv.index("--mount") + 1] == "type=bind,src=/host/projects/demo,dst=/workspace,bind-recursive=disabled"
    assert argv[argv.index("--user") + 1] == "1000:1000"
    assert {"--network=none", "--cap-drop=ALL", "--read-only", "--pull=never", "--log-driver=none"} <= set(argv)
    assert "--security-opt=no-new-privileges" in argv


@pytest.mark.parametrize("value", ['{"cols":true,"rows":100}', '{"cols":80,"rows":251}', '[]', 'a', ' ' * 101])
def test_untrusted_resize_is_bounded(value):
    assert _size(value) is None
    assert _size('{"cols":120,"rows":40}') == (120, 40)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux PTY runtime")
@pytest.mark.asyncio
async def test_owner_disconnect_does_not_interrupt_terminal_removal(tmp_path, monkeypatch):
    project = tmp_path / "demo"
    project.mkdir()
    runtime = ProjectTerminalRuntime(Path("/usr/bin/docker"), tmp_path, Path("/host/projects"), "image", 1000, 1000)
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


def test_terminal_scratch_root_is_a_direct_child_of_the_projects_root(tmp_path):
    root = tmp_path / "projects"
    scratch = root / "scratch"
    nested = scratch / "nested"
    nested.mkdir(parents=True)
    runtime = ProjectTerminalRuntime(Path("/usr/bin/docker"), root, Path("/host/projects"), "image", 1000, 1000)
    assert runtime.scratch_root() == scratch
    argv = runtime.create_argv("terminal", runtime.scratch_root())
    assert argv.count("--mount") == 1
    assert argv[argv.index("--mount") + 1] == "type=bind,src=/host/projects/scratch,dst=/workspace,bind-recursive=disabled"
    with pytest.raises(ValueError):
        runtime.create_argv("terminal", nested)
