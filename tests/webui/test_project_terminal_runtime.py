from pathlib import Path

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
