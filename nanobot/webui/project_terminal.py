"""Authorization and lifecycle for the human-only project terminal WebSocket."""

from __future__ import annotations

import asyncio
import secrets
import time
from dataclasses import dataclass
from http import HTTPStatus
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.server import ServerConnection
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response
from websockets.protocol import State

from nanobot.execution.project_terminal import ProjectTerminalRuntime
from nanobot.security.workspace_access import WorkspaceScopeError
from nanobot.webui.http_utils import query_first
from nanobot.webui.mutation import MutationResult
from nanobot.webui.workspaces import WebUIWorkspaceController

TERMINAL_SOCKET_PATH = "/api/terminal"
_TICKET_SECONDS = 20
_MAX_TICKETS = 32
_MAX_TERMINALS = 4


@dataclass(frozen=True)
class _Grant:
    owner: ServerConnection
    session_key: str
    origin: str
    project: Path
    expires: float


def _origin(request: Request, ws_url: str) -> str | None:
    values = request.headers.get_all("Origin")
    if len(values) != 1:
        return None
    try:
        target = urlsplit(ws_url)
        origin = urlsplit(values[0])
    except ValueError:
        return None
    if origin.scheme != ("https" if target.scheme == "wss" else "http") or not target.netloc:
        return None
    expected = f"{origin.scheme}://{target.netloc}"
    return values[0] if values[0].lower() == expected.lower() else None


class ProjectTerminal:
    def __init__(
        self, workspaces: WebUIWorkspaceController, *, protected_paths: tuple[Path, ...],
        default_workspace: Path,
    ) -> None:
        self.runtime = ProjectTerminalRuntime.from_env()
        self._workspaces = workspaces
        self._default_workspace = default_workspace.resolve(strict=False)
        self._protected = tuple(path.resolve() for path in protected_paths) if self.runtime else ()
        self._tickets: dict[str, _Grant] = {}
        self._active = 0

    def _project(self, session_key: str) -> Path:
        scope = self._workspaces.existing_scope_for_session_key(session_key, require_valid_project=True)
        if scope is None:
            raise WorkspaceScopeError("session not found", status=404)
        if self.runtime is not None and scope.project_path.resolve(strict=False) == self._default_workspace:
            # The default chat has no project: create and mount the dedicated
            # scratch folder beside the projects directory instead of the
            # gateway workspace itself.
            project = self.runtime.ensure_scratch()
            is_scratch = True
        else:
            project = scope.project_path.resolve(strict=True)
            is_scratch = False
        if any(project.is_relative_to(path) or path.is_relative_to(project) for path in self._protected):
            raise WorkspaceScopeError("project not enabled for terminal access", status=403)
        assert self.runtime is not None
        if is_scratch:
            self.runtime.scratch_mount(project)
        else:
            self.runtime.project_mount(project)
        return project

    def available(self, connection: ServerConnection, session_key: str, ws_url: str) -> bool:
        """Check session eligibility without issuing a ticket or starting a shell."""
        request = connection.request
        if self.runtime is None or request is None or _origin(request, ws_url) is None:
            return False
        try:
            self._project(session_key)
        except (OSError, RuntimeError, ValueError):
            return False
        return True

    def issue(
        self, connection: ServerConnection, session_key: str, ws_url: str,
    ) -> MutationResult:
        if self.runtime is None:
            return MutationResult.failure(404, "project terminal is disabled")
        request = connection.request
        origin = _origin(request, ws_url) if request is not None else None
        if origin is None:
            return MutationResult.failure(403, "terminal requires a same-origin WebUI connection")
        now = time.monotonic()
        self._tickets = {
            key: grant for key, grant in self._tickets.items()
            if grant.expires > now and grant.owner.state == State.OPEN
        }
        if len(self._tickets) >= _MAX_TICKETS or self._active >= _MAX_TERMINALS:
            return MutationResult.failure(429, "too many open terminals")
        try:
            project = self._project(session_key)
        except WorkspaceScopeError as exc:
            return MutationResult.failure(exc.status, exc.message)
        except (OSError, RuntimeError, ValueError):
            return MutationResult.failure(403, "project not enabled for terminal access")
        token = secrets.token_urlsafe(32)
        self._tickets[token] = _Grant(connection, session_key, origin, project, now + _TICKET_SECONDS)
        return MutationResult.success({"token": token})

    def authorize(
        self, connection: ServerConnection, request: Request, query: dict[str, list[str]],
        webui_connections: set[ServerConnection],
    ) -> Response | None:
        if self.runtime is None:
            return connection.respond(HTTPStatus.NOT_FOUND, "Project terminal is disabled")
        token = query_first(query, "token") or ""
        grant = self._tickets.get(token)
        if (
            grant is None or grant.expires <= time.monotonic() or grant.owner not in webui_connections
            or grant.owner.state != State.OPEN or request.headers.get_all("Origin") != [grant.origin]
        ):
            return connection.respond(HTTPStatus.FORBIDDEN, "Invalid project terminal ticket")
        if self._active >= _MAX_TERMINALS:
            return connection.respond(HTTPStatus.TOO_MANY_REQUESTS, "Too many open terminals")
        self._tickets.pop(token)
        # Don't allow library-level debug traces to record terminal frames.
        connection.protocol.debug = False
        connection.debug = False
        # Connection-local, including when a peer aborts before the handler runs.
        setattr(request, "_nanobot_project_terminal_grant", grant)
        return None

    async def serve(self, connection: ServerConnection) -> None:
        grant: _Grant | None = getattr(connection.request, "_nanobot_project_terminal_grant", None)
        runtime = self.runtime
        if grant is None or runtime is None or grant.owner.state != State.OPEN:
            await connection.close(1008, "Terminal authorization ended")
            return
        if self._active >= _MAX_TERMINALS:
            await connection.close(1013, "Too many open terminals")
            return
        try:
            if self._project(grant.session_key) != grant.project:
                raise ValueError("Project path changed")
        except (OSError, RuntimeError, ValueError):
            await connection.close(1008, "Project is not enabled for terminal access")
            return

        self._active += 1
        try:
            shell = asyncio.create_task(runtime.serve(connection, grant.project))
            owner = asyncio.create_task(grant.owner.wait_closed())
            try:
                done, _ = await asyncio.wait({shell, owner}, return_when=asyncio.FIRST_COMPLETED)
                if shell in done:
                    await shell
            finally:
                shell.cancel()
                owner.cancel()
                await asyncio.gather(shell, owner, return_exceptions=True)
        except ConnectionClosed:
            pass
        except (OSError, RuntimeError, ValueError):
            await connection.close(1011, "Isolated shell unavailable")
        finally:
            self._active -= 1
