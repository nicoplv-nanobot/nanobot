# WebUI project terminal

Choose **+ Add pane → Terminal** from your workbench, including from Files with no project selected. The shell opens at `/terminal/projects` when there is no supported project or workspace selected, at `/terminal/workspace` for the default chat, or at `/terminal/projects/<project>` for a project chat. Use `cd /terminal` to see both folders. Files shows these same locations when the gateway's shared view is enabled. Closing the pane, leaving its workbench, or disconnecting from the WebUI ends the shell. Refreshing the page restores the Terminal pane in the same browser tab and starts a fresh shell. Running commands, the working directory, and scrollback from the old shell are not restored. The terminal does not share its input/output with the agent or forward to a different instance.

## Enabling it on a development gateway

The terminal is off by default. It requires a Linux gateway with an already authorized local Docker daemon and a trusted Docker CLI (27 or later). Do not grant the gateway new Docker access just to enable a terminal. The shell runs in a disposable, unprivileged container with no Docker socket or network. Both Projects and Workspace are mounted read/write for trusted WebUI operators: edits can affect other projects and the agent's workspace files. Keep secrets and other gateway state outside both roots. The shell's own `/tmp` is disposable; the gateway's `/tmp`, private staging folders, and the former `scratch` directory are not mounted.

Set these variables on the gateway, then restart it:

| Variable | Value |
| --- | --- |
| `NANOBOT_PROJECT_TERMINAL` | `1` |
| `NANOBOT_TERMINAL_DOCKER` | Absolute path to a trusted Docker CLI, default `/usr/bin/docker` |
| `NANOBOT_TERMINAL_PROJECTS` | Dedicated projects directory visible to the gateway |
| `NANOBOT_TERMINAL_HOST_PROJECTS` | The same directory from the Docker daemon's host filesystem |
| `NANOBOT_TERMINAL_IMAGE` | The immutable local `sha256:…` image ID of a trusted Debian-based Python slim image with Bash, `timeout`, and `libseccomp.so.2` |
| `NANOBOT_TERMINAL_UID`, `NANOBOT_TERMINAL_GID` | Nonzero UID and GID for project file access, both default to `1000` |
| `NANOBOT_TERMINAL_WORKSPACE` | Absolute canonical path to the gateway's default workspace |
| `NANOBOT_TERMINAL_HOST_WORKSPACE` | The same workspace from the Docker daemon's host filesystem |

Use a trusted directory layout with matching host and gateway paths. Projects and Workspace must be separate, non-overlapping roots. Only the default workspace and direct project subdirectories can be starting directories. Replace any previous `NANOBOT_TERMINAL_*SCRATCH` settings; the old scratch folder is no longer used. Don't map `/home` or arbitrary system directories. If the Docker launcher or isolation fails, the terminal does not fall back to a gateway shell.
