from __future__ import annotations

import os
import stat
from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path, PureWindowsPath
from typing import Literal, TypedDict

from nanobot.security.workspace_access import WorkspaceScope, WorkspaceScopeError
from nanobot.security.workspace_policy import WorkspaceBoundaryError, resolve_allowed_path

MAX_FILE_LIST_ENTRIES = 200
MAX_FILE_LIST_SCAN = 2_000
_MAX_PATH_LENGTH = 4096


class ProjectFileEntry(TypedDict):
    name: str
    path: str
    kind: Literal["file", "directory"]


class ProjectFileList(TypedDict):
    project_path: str
    path: str
    entries: list[ProjectFileEntry]
    truncated: bool


def project_file_list_payload(raw_path: str | None, *, scope: WorkspaceScope) -> ProjectFileList:
    # This is a project tree, not the general-purpose file preview. Neither full
    # access nor the preview's extra media root changes its browsing boundary.
    project = scope.project_path
    path = raw_path or "."
    if len(path) > _MAX_PATH_LENGTH or "\0" in path:
        raise WorkspaceScopeError("invalid directory path")
    relative = Path(path)
    if relative.anchor or PureWindowsPath(path).anchor or "\\" in path or ".." in relative.parts:
        raise WorkspaceScopeError("path must stay inside the current project", status=403)

    try:
        root_info = _directory_stat(project)
        directory = resolve_allowed_path(project / relative, allowed_root=project)
        canonical = directory.relative_to(project)
        canonical_path = canonical.as_posix()
        # A symlink can resolve to a path longer than the request or containing a
        # filesystem name that cannot be sent back as a project-relative path.
        if not _is_wire_path(canonical_path):
            raise WorkspaceScopeError("invalid directory path")
        entries: list[ProjectFileEntry] = []
        truncated = False
        with _scan_directory(project, canonical, root_info) as items:
            for i, item in enumerate(items):
                if i == MAX_FILE_LIST_SCAN:
                    truncated = True
                    break
                child_path = (canonical / item.name).as_posix()
                if not _is_wire_path(child_path):
                    continue
                kind = _entry_kind(item)
                if kind is None:
                    continue
                if len(entries) == MAX_FILE_LIST_ENTRIES:
                    truncated = True
                    break
                entries.append({"name": item.name, "path": child_path, "kind": kind})
    except WorkspaceBoundaryError as exc:
        raise WorkspaceScopeError("directory is outside the current project", status=403) from exc
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise WorkspaceScopeError("directory not found", status=404) from exc
    except PermissionError as exc:
        raise WorkspaceScopeError("directory is not accessible", status=403) from exc
    except WorkspaceScopeError:
        raise
    except (OSError, RuntimeError, ValueError) as exc:
        raise WorkspaceScopeError("directory could not be listed") from exc

    entries.sort(key=lambda item: (item["kind"] != "directory", item["name"].casefold(), item["name"]))
    return {
        "project_path": str(project),
        "path": canonical_path,
        "entries": entries,
        "truncated": truncated,
    }


def _is_wire_path(path: str) -> bool:
    return (
        len(path) <= _MAX_PATH_LENGTH
        and "\\" not in path
        and not PureWindowsPath(path).anchor
        and not any("\ud800" <= char <= "\udfff" for char in path)
    )


def _is_reparse_point(info: os.stat_result) -> bool:
    return os.name == "nt" and bool(info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _entry_kind(item: os.DirEntry[str]) -> Literal["file", "directory"] | None:
    try:
        # Do not expose links (even dangling ones), junctions or special files.
        # Explicit directory paths may resolve through an in-project link.
        if os.name == "nt" and _is_reparse_point(item.stat(follow_symlinks=False)):
            return None
        if item.is_dir(follow_symlinks=False):
            return "directory"
        if item.is_file(follow_symlinks=False):
            return "file"
    except OSError:
        pass  # An entry can disappear or become unreadable during the scan.
    return None


def _directory_stat(path: Path) -> os.stat_result:
    if Path(os.path.realpath(path, strict=True)) != path:
        raise PermissionError("directory changed")
    info = path.stat(follow_symlinks=False)
    if stat.S_ISLNK(info.st_mode) or _is_reparse_point(info):
        raise PermissionError("directory changed")
    if not stat.S_ISDIR(info.st_mode):
        raise NotADirectoryError
    return info


@contextmanager
def _scan_directory(
    project: Path, relative: Path, root_info: os.stat_result,
) -> Generator[Iterator[os.DirEntry[str]]]:
    directory = project / relative
    if os.open in os.supports_dir_fd and os.scandir in os.supports_fd:
        # Walk the *canonical* components without following links introduced
        # after resolution. Scan the same directory descriptor we authorized.
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(project, flags)
        try:
            if not os.path.samestat(root_info, os.fstat(fd)):
                raise PermissionError("project changed")
            for part in relative.parts:
                child_fd = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child_fd
            with os.scandir(fd) as items:
                yield items
            if not os.path.samestat(os.fstat(fd), _directory_stat(directory)):
                raise PermissionError("directory changed")
        finally:
            os.close(fd)
    else:
        # Windows has no descriptor-relative scandir. Validate the canonical
        # directory immediately before and again before publishing any names.
        before = _directory_stat(directory)
        with os.scandir(directory) as items:
            yield items
        if not os.path.samestat(before, _directory_stat(directory)):
            raise PermissionError("directory changed")
    if not os.path.samestat(root_info, _directory_stat(project)):
        raise PermissionError("project changed")
