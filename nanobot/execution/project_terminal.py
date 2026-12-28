"""Run an interactive PTY in a disposable, unprivileged project container."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import re
import stat
import sys
import uuid
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from nanobot.utils.cancellation import shield_and_drain

if TYPE_CHECKING:
    from websockets.asyncio.server import ServerConnection

_ENV = {"PATH": os.defpath, "HOME": "/nonexistent", "DOCKER_CONFIG": "/nonexistent", "TERM": "xterm-256color"}
_DAEMON = "/var/run/docker.sock"
_MAX_INPUT_BYTES = 64 * 1024
_LABEL = "com.nanobot.project-terminal"
# A filesystem Unix socket in the project could otherwise cross the network namespace.
# This additional filter stacks on top of Docker's default security profile.
_SHELL = """\
import ctypes as c, errno, os
lib = c.CDLL('libseccomp.so.2')
lib.seccomp_init.argtypes = [c.c_uint32]
lib.seccomp_init.restype = c.c_void_p
lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
lib.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
lib.seccomp_load.argtypes = [c.c_void_p]
ctx = lib.seccomp_init(0x7fff0000)
if not ctx:
    raise SystemExit(125)
for name in (b'socket', b'socketcall', b'io_uring_setup'):
    call = lib.seccomp_syscall_resolve_name(name)
    if call != -1 and lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, call, 0) != 0:
        raise SystemExit(125)
if lib.seccomp_load(ctx) != 0:
    raise SystemExit(125)
os.execv('/bin/bash', ['/bin/bash', '--noprofile', '--norc', '-i'])
"""


@dataclass(frozen=True)
class ProjectTerminalRuntime:
    docker: Path
    local_root: Path
    host_root: Path
    image: str
    uid: int
    gid: int
    scratch_local: Path | None = None
    scratch_host: Path | None = None

    @classmethod
    def from_env(cls) -> ProjectTerminalRuntime | None:
        if sys.platform != "linux" or os.environ.get("NANOBOT_PROJECT_TERMINAL") != "1":
            return None
        docker = Path(os.environ.get("NANOBOT_TERMINAL_DOCKER", "/usr/bin/docker"))
        local = Path(os.environ.get("NANOBOT_TERMINAL_PROJECTS", ""))
        host = Path(os.environ.get("NANOBOT_TERMINAL_HOST_PROJECTS", ""))
        image = os.environ.get("NANOBOT_TERMINAL_IMAGE", "")
        try:
            if not all(path.is_absolute() and path != Path("/") for path in (docker, local, host)):
                return None
            if ".." in host.parts or not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
                return None
            uid = int(os.environ.get("NANOBOT_TERMINAL_UID", "1000"))
            gid = int(os.environ.get("NANOBOT_TERMINAL_GID", "1000"))
            if not 0 < uid < 2**31 or not 0 < gid < 2**31:
                return None
            local = local.resolve(strict=True)
            if not local.is_dir() or not docker.is_file() or not os.access(docker, os.X_OK):
                return None
            if not stat.S_ISSOCK(Path(_DAEMON).stat().st_mode):
                return None
            scratch_local_raw = os.environ.get("NANOBOT_TERMINAL_SCRATCH", "")
            scratch_host_raw = os.environ.get("NANOBOT_TERMINAL_HOST_SCRATCH", "")
            if bool(scratch_local_raw) != bool(scratch_host_raw):
                return None
            if scratch_local_raw:
                scratch_local = Path(scratch_local_raw)
                scratch_host = Path(scratch_host_raw)
                if not all(path.is_absolute() and path != Path("/") for path in (scratch_local, scratch_host)):
                    return None
                if ".." in scratch_host.parts:
                    return None
                if scratch_local == local or scratch_local.is_relative_to(local) or local.is_relative_to(scratch_local):
                    return None
                if scratch_host == host or scratch_host.is_relative_to(host) or host.is_relative_to(scratch_host):
                    return None
            else:
                if local.parent == Path("/") or host.parent == Path("/"):
                    return None
                scratch_local = local.parent / "scratch"
                scratch_host = host.parent / "scratch"
        except (OSError, RuntimeError, ValueError):
            return None
        return cls(docker, local, host, image, uid, gid, scratch_local, scratch_host)

    def scratch_root(self) -> Path:
        """Dedicated folder mounted for chats that have no project of their own.

        Beside the projects directory, at the root of its parent folder, so
        the projects directory itself stays free of non-project folders.
        """
        return self.scratch_local or self.local_root.parent / "scratch"

    def scratch_host_path(self) -> Path:
        return self.scratch_host or self.host_root.parent / "scratch"

    def ensure_scratch(self) -> Path:
        """Create the scratch folder on first use and return its canonical path."""
        configured = self.scratch_root()
        if configured.is_symlink():
            raise ValueError("Scratch folder must not be a symlink")
        created = not configured.is_dir()
        configured.mkdir(parents=False, exist_ok=True)
        if configured.is_symlink() or not configured.is_dir():
            raise ValueError("Scratch folder is not a directory")
        if created:
            # The gateway may run as a different uid than the shell worker.
            os.chmod(configured, 0o777)
        scratch = configured.resolve(strict=True)
        local = self.local_root.resolve(strict=True)
        if scratch == local or scratch.is_relative_to(local) or local.is_relative_to(scratch):
            raise ValueError("Scratch folder must sit beside the projects directory")
        return scratch

    def scratch_mount(self, root: Path) -> Path:
        scratch = root.resolve(strict=True)
        if scratch != root or not scratch.is_dir():
            raise ValueError("Scratch path changed")
        if scratch != self.scratch_root().resolve(strict=True):
            raise ValueError("Scratch folder is not the configured scratch folder")
        local = self.local_root.resolve(strict=True)
        if scratch == local or scratch.is_relative_to(local) or local.is_relative_to(scratch):
            raise ValueError("Scratch folder must sit beside the projects directory")
        path = self.scratch_host_path()
        if path == Path("/") or any(c in str(path) for c in ',"\r\n'):
            raise ValueError("Scratch folder is not mapped to the Docker host")
        return path

    def project_mount(self, root: Path) -> Path:
        project = root.resolve(strict=True)
        if project != root or not project.is_dir():
            raise ValueError("Project path changed")
        relative = project.relative_to(self.local_root)
        path = self.host_root / relative
        if len(relative.parts) != 1 or any(c in str(path) for c in ',"\r\n'):
            raise ValueError("Terminal needs an explicitly mapped project directory")
        return path

    def _argv(self, *args: str) -> list[str]:
        return [str(self.docker), "--host", f"unix://{_DAEMON}", *args]

    def create_argv(self, name: str, root: Path) -> list[str]:
        if root.resolve(strict=False) == self.scratch_root().resolve(strict=False):
            source = self.scratch_mount(root)
        else:
            source = self.project_mount(root)
        return self._argv(
            "create", "--name", name, "--label", f"{_LABEL}=1", "--rm", "--pull=never", "-it",
            "--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--read-only", "--user", f"{self.uid}:{self.gid}", "--init", "--log-driver=none",
            "--pids-limit=64", "--memory=256m", "--memory-swap=256m", "--cpus=1",
            "--ulimit", "nofile=256:256", "--tmpfs", "/tmp:rw,nosuid,nodev,size=32m,mode=1777",
            "--mount", f"type=bind,src={source},dst=/workspace,bind-recursive=disabled", "-w", "/workspace",
            "--entrypoint", "/usr/bin/timeout", self.image, "--foreground", "-s", "KILL", "1h",
            "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "TERM=xterm-256color", "HOME=/tmp",
            "PS1=project $ ", "/usr/local/bin/python3", "-I", "-c", _SHELL,
        )

    @staticmethod
    async def _control(argv: list[str]) -> int:
        child = await asyncio.create_subprocess_exec(
            *argv, env=_ENV, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            return await asyncio.wait_for(child.wait(), 10)
        finally:
            if child.returncode is None:
                with suppress(ProcessLookupError):
                    child.kill()
                await child.wait()

    async def serve(self, connection: ServerConnection, root: Path) -> None:
        import termios

        name = f"nanobot-terminal-{uuid.uuid4().hex}"
        create = self.create_argv(name, root)
        primary, secondary = os.openpty()
        os.set_blocking(primary, False)
        loop = asyncio.get_running_loop()
        active: list[asyncio.Task] = []
        driver = None

        async def receive() -> None:
            last_size = None
            async for message in connection:
                if isinstance(message, str):
                    dims = _size(message)
                    if dims and dims != last_size:
                        cols, rows = dims
                        termios.tcsetwinsize(primary, (rows, cols))
                        if await _resize_container(name, cols, rows):
                            last_size = dims
                    continue
                if len(message) > _MAX_INPUT_BYTES:
                    await connection.close(1009, "Terminal input frame is too large")
                    return
                pending = memoryview(message)
                while pending:
                    try:
                        pending = pending[os.write(primary, pending):]
                    except BlockingIOError:
                        await _ready(loop, primary, write=True)

        async def output() -> None:
            while True:
                try:
                    data = os.read(primary, 16384)
                except BlockingIOError:
                    await _ready(loop, primary)
                    continue
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        return
                    raise
                if not data:
                    return
                await connection.send(data)

        try:
            # Finish or time out creation before removing the named container.
            created = await shield_and_drain(self._control(create))
            if created != 0:
                raise OSError("Could not create the isolated terminal")
            termios.tcsetwinsize(secondary, (24, 80))
            # Avoid local PTY echo before Docker switches the device to raw mode.
            attrs = termios.tcgetattr(secondary)
            attrs[3] &= ~termios.ECHO
            termios.tcsetattr(secondary, termios.TCSANOW, attrs)
            attach = asyncio.create_task(asyncio.create_subprocess_exec(
                *self._argv("start", "--attach", "--interactive", name),
                stdin=secondary, stdout=secondary, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True, env=_ENV,
            ))
            try:
                driver = await asyncio.shield(attach)
            except asyncio.CancelledError:
                driver = (await asyncio.gather(attach, return_exceptions=False))[0]
                raise
            input_task = asyncio.create_task(receive())
            output_task = asyncio.create_task(output())
            exit_task = asyncio.create_task(driver.wait())
            active = [input_task, output_task, exit_task]
            done, _ = await asyncio.wait(active, timeout=3600, return_when=asyncio.FIRST_COMPLETED)
            if exit_task in done:
                if exit_task.result() != 0:
                    await connection.close(1011, "Isolated shell stopped")
                else:
                    # Flush any bytes left in the PTY after the attached driver exits.
                    os.close(secondary)
                    secondary = -1
                    with suppress(TimeoutError):
                        await asyncio.wait_for(output_task, 1)
            for task in done:
                task.result()
        finally:
            async def cleanup() -> None:
                try:
                    for task in active:
                        task.cancel()
                    await asyncio.gather(*active, return_exceptions=True)
                    if driver is not None and driver.returncode is None:
                        with suppress(ProcessLookupError):
                            driver.kill()
                        await driver.wait()
                finally:
                    os.close(primary)
                    if secondary >= 0:
                        os.close(secondary)
                    with suppress(OSError):
                        await self._control(self._argv("rm", "--force", name))

            # The authenticated WebUI owner can disconnect while the PTY socket
            # is already closing. A second cancellation must not orphan Docker.
            await shield_and_drain(cleanup())


async def _resize_container(name: str, cols: int, rows: int) -> bool:
    # Docker's attached start does not reliably forward SIGWINCH from a gateway PTY.
    for _ in range(5):
        try:
            async with asyncio.timeout(1):
                reader, writer = await asyncio.open_unix_connection(_DAEMON)
                try:
                    writer.write(
                        f"POST /v1.41/containers/{name}/resize?h={rows}&w={cols} HTTP/1.1\r\n"
                        "Host: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii")
                    )
                    await writer.drain()
                    status = (await reader.readline()).split()[1:2]
                    if status == [b"200"] or status == [b"204"]:
                        return True
                    if status not in ([b"404"], [b"409"]):
                        return False
                finally:
                    writer.close()
        except (OSError, ValueError):
            return False
        await asyncio.sleep(0.1)
    return False


def _size(message: str) -> tuple[int, int] | None:
    if len(message) > 100:
        return None
    try:
        data = json.loads(message)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    cols, rows = data.get("cols"), data.get("rows")
    if type(cols) is int and type(rows) is int and 2 <= cols <= 500 and 2 <= rows <= 250:
        return cols, rows
    return None


async def _ready(loop: asyncio.AbstractEventLoop, fd: int, *, write: bool = False) -> None:
    flag = loop.create_future()

    def ready() -> None:
        if not flag.done():
            flag.set_result(None)

    add = loop.add_writer if write else loop.add_reader
    remove = loop.remove_writer if write else loop.remove_reader
    add(fd, ready)
    try:
        await flag
    finally:
        remove(fd)
