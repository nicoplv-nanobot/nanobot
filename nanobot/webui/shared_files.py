"""Read-only Files roots, independent of chat and agent workspace authority."""
from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import Any

from nanobot.security.workspace_access import WorkspaceScopeError
from nanobot.webui.file_preview import WebUIFilePreviewError, read_file_preview
from nanobot.webui.project_file_list import (
    ProjectFileList,
    directory_stat,
    is_reparse_point,
    open_rooted_directory,
    relative_file_path,
    rooted_file_list_payload,
)


class SharedFiles:
    def __init__(self, workspace: Path, *, protected: tuple[Path, ...]) -> None:
        self._roots: dict[str, Path] = {}
        self._protected = tuple(path.resolve(strict=False) for path in protected)
        projects = os.environ.get("NANOBOT_TERMINAL_PROJECTS")
        self.shared_mode = bool(projects)
        candidates = {"workspace": workspace}
        if projects and Path(projects).is_absolute():
            candidates["projects"] = Path(projects)
        for name, path in candidates.items():
            try:
                root = path.resolve(strict=False)
                if root != Path(root.anchor) and not any(root.is_relative_to(p) for p in self._protected):
                    self._roots[name] = root
            except (OSError, RuntimeError, ValueError):
                continue

    def roots(self) -> dict[str, str | bool]:
        roots: dict[str, str | bool] = {"shared_mode": self.shared_mode}
        for name, path in self._roots.items():
            try:
                directory_stat(path)
            except OSError:
                continue
            roots[name] = str(path)
        return roots

    def list_project(self, project: Path, path: str | None) -> ProjectFileList:
        if self.shared_mode and not any(project.is_relative_to(Path(root)) for root in self.roots().values() if isinstance(root, str)):
            raise WorkspaceScopeError("project is outside the Files roots", status=403)
        return rooted_file_list_payload(path, root=project, excluded=self._protected)

    def browse(self, name: str, action: str, path: str | None) -> dict[str, Any]:
        root = self._roots.get(name)
        if root is None:
            raise WorkspaceScopeError("Files root unavailable", status=404)
        if action == "list":
            return dict(rooted_file_list_payload(path, root=root, excluded=self._protected))
        return self._preview(root, path)

    def _preview(self, root: Path, raw_path: str | None) -> dict[str, Any]:
        relative = relative_file_path(raw_path)
        path = root / relative
        if not relative.parts:
            raise WorkspaceScopeError("file not found", status=404)
        if any(path.is_relative_to(protected) for protected in self._protected):
            raise WorkspaceScopeError("file is not accessible", status=403)
        try:
            with open_rooted_directory(root, relative.parent, directory_stat(root)) as fd:
                target = path if fd is None else relative.name
                before = os.stat(target, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(before.st_mode) or is_reparse_point(before):
                    raise PermissionError
                flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
                flags |= getattr(os, "O_NOFOLLOW", 0)
                with os.fdopen(os.open(target, flags, dir_fd=fd), "rb") as stream:
                    opened = os.fstat(stream.fileno())
                    if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(before, opened):
                        raise PermissionError
                    payload = read_file_preview(stream, resolved=path, root=root)
                after = path.lstat()
                if not os.path.samestat(before, after) or is_reparse_point(after):
                    raise PermissionError
            return payload
        except (FileNotFoundError, NotADirectoryError) as exc:
            raise WorkspaceScopeError("file not found", status=404) from exc
        except PermissionError as exc:
            raise WorkspaceScopeError("file is not accessible", status=403) from exc
        except WebUIFilePreviewError:
            raise
        except (OSError, RuntimeError, ValueError) as exc:
            raise WorkspaceScopeError("file could not be read") from exc
